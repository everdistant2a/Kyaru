//! Cancellable multi-step background task manager for runner downloads,
//! prefix creation, codec packs, and winetricks execution.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RuntimeTaskEvent {
    Started {
        #[serde(rename = "taskId")]
        task_id: String,
        title: String,
        steps: Vec<String>,
    },
    Progress {
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(rename = "stepIndex")]
        step_index: usize,
        #[serde(rename = "stepLabel")]
        step_label: String,
        percent: u8,
        detail: String,
    },
    Log {
        #[serde(rename = "taskId")]
        task_id: String,
        level: String,
        line: String,
    },
    Finished {
        #[serde(rename = "taskId")]
        task_id: String,
        success: bool,
        error: Option<String>,
    },
}

pub type RuntimeEventSink = Arc<dyn Fn(RuntimeTaskEvent) + Send + Sync>;

#[derive(Clone, Default)]
pub struct RuntimeTaskManager {
    tokens: Arc<Mutex<HashMap<String, CancellationToken>>>,
}

impl RuntimeTaskManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self) -> (String, CancellationToken) {
        let task_id = Uuid::new_v4().to_string();
        let token = CancellationToken::new();
        if let Ok(mut guard) = self.tokens.lock() {
            guard.insert(task_id.clone(), token.clone());
        }
        (task_id, token)
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        if let Ok(guard) = self.tokens.lock() {
            if let Some(token) = guard.get(task_id) {
                token.cancel();
                return true;
            }
        }
        false
    }

    pub fn unregister(&self, task_id: &str) {
        if let Ok(mut guard) = self.tokens.lock() {
            guard.remove(task_id);
        }
    }
}

pub struct TaskEmitter {
    pub task_id: String,
    sink: Option<RuntimeEventSink>,
}

impl TaskEmitter {
    pub fn new(task_id: String, sink: Option<RuntimeEventSink>) -> Self {
        Self { task_id, sink }
    }

    fn emit(&self, event: RuntimeTaskEvent) {
        if let Some(sink) = &self.sink {
            sink(event);
        }
    }

    pub fn started(&self, title: impl Into<String>, steps: Vec<String>) {
        self.emit(RuntimeTaskEvent::Started {
            task_id: self.task_id.clone(),
            title: title.into(),
            steps,
        });
    }

    pub fn progress(
        &self,
        step_index: usize,
        step_label: impl Into<String>,
        percent: u8,
        detail: impl Into<String>,
    ) {
        self.emit(RuntimeTaskEvent::Progress {
            task_id: self.task_id.clone(),
            step_index,
            step_label: step_label.into(),
            percent: percent.min(100),
            detail: detail.into(),
        });
    }

    pub fn log(&self, level: impl Into<String>, line: impl Into<String>) {
        self.emit(RuntimeTaskEvent::Log {
            task_id: self.task_id.clone(),
            level: level.into(),
            line: line.into(),
        });
    }

    pub fn finished(&self, success: bool, error: Option<String>) {
        self.emit(RuntimeTaskEvent::Finished {
            task_id: self.task_id.clone(),
            success,
            error,
        });
    }
}

pub async fn run_cancellable_command(
    program: &Path,
    args: &[&str],
    env: &HashMap<String, String>,
    cancel: &CancellationToken,
    emitter: &TaskEmitter,
) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("Task cancelled".to_string());
    }

    let mut cmd = Command::new(program);
    cmd.args(args)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn '{}': {e}", program.display()))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let stdout_task = stdout.map(|out| {
        let task_id = emitter.task_id.clone();
        let sink = emitter.sink.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(s) = &sink {
                    s(RuntimeTaskEvent::Log {
                        task_id: task_id.clone(),
                        level: "info".into(),
                        line,
                    });
                }
            }
        })
    });

    let stderr_task = stderr.map(|err| {
        let task_id = emitter.task_id.clone();
        let sink = emitter.sink.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(s) = &sink {
                    s(RuntimeTaskEvent::Log {
                        task_id: task_id.clone(),
                        level: "warn".into(),
                        line,
                    });
                }
            }
        })
    });

    let status = tokio::select! {
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            return Err("Task cancelled".to_string());
        }
        res = child.wait() => {
            res.map_err(|e| format!("Failed waiting for '{}': {e}", program.display()))?
        }
    };

    if let Some(t) = stdout_task {
        let _ = t.await;
    }
    if let Some(t) = stderr_task {
        let _ = t.await;
    }

    if !status.success() {
        return Err(format!(
            "Command '{}' exited with status {}",
            program.display(),
            status
        ));
    }
    Ok(())
}
