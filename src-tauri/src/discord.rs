//! Non-blocking Discord Rich Presence manager with NSFW suppression and
//! configurable presence modes (`None`, `InGame`, `All`).

use std::sync::{Arc, Mutex};

use discord_rich_presence::{activity, DiscordIpc, DiscordIpcClient};
use serde::{Deserialize, Serialize};

/// Default Discord Application ID (overridable via settings if desired).
pub const DEFAULT_DISCORD_CLIENT_ID: &str = "1363120840219234465";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscordPresenceMode {
    #[default]
    None,
    InGame,
    All,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscordPresenceSettings {
    pub mode: DiscordPresenceMode,
    pub disable_on_nsfw: bool,
    pub show_chars: bool,
}

impl Default for DiscordPresenceSettings {
    fn default() -> Self {
        Self {
            mode: DiscordPresenceMode::None,
            disable_on_nsfw: true,
            show_chars: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordActivityPayload {
    pub title: String,
    #[serde(default)]
    pub is_nsfw: bool,
    #[serde(default)]
    pub chars_read: Option<u64>,
    #[serde(default)]
    pub started_at_secs: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPresence {
    pub details: String,
    pub state: Option<String>,
    pub started_at_secs: Option<i64>,
}

/// Pure policy resolver for Discord Rich Presence so mode and NSFW suppression
/// rules are deterministically testable without a running Discord client.
pub fn resolve_presence(
    settings: &DiscordPresenceSettings,
    current_activity: Option<&DiscordActivityPayload>,
) -> Option<ResolvedPresence> {
    match settings.mode {
        DiscordPresenceMode::None => None,
        DiscordPresenceMode::InGame => {
            let act = current_activity?;
            if act.is_nsfw && settings.disable_on_nsfw {
                return None;
            }
            let state = if settings.show_chars {
                act.chars_read.map(|c| format!("{c} chars read"))
            } else {
                None
            };
            Some(ResolvedPresence {
                details: format!("Immersing in {}", act.title),
                state,
                started_at_secs: act.started_at_secs,
            })
        }
        DiscordPresenceMode::All => {
            if let Some(act) = current_activity {
                if act.is_nsfw && settings.disable_on_nsfw {
                    return Some(ResolvedPresence {
                        details: "Browsing Kyaru".into(),
                        state: None,
                        started_at_secs: None,
                    });
                }
                let state = if settings.show_chars {
                    act.chars_read.map(|c| format!("{c} chars read"))
                } else {
                    None
                };
                Some(ResolvedPresence {
                    details: format!("Immersing in {}", act.title),
                    state,
                    started_at_secs: act.started_at_secs,
                })
            } else {
                Some(ResolvedPresence {
                    details: "Browsing Kyaru".into(),
                    state: None,
                    started_at_secs: None,
                })
            }
        }
    }
}

struct DiscordInner {
    settings: DiscordPresenceSettings,
    current_activity: Option<DiscordActivityPayload>,
    client: Option<DiscordIpcClient>,
}

#[derive(Clone)]
pub struct DiscordRpcManager {
    inner: Arc<Mutex<DiscordInner>>,
}

impl Default for DiscordRpcManager {
    fn default() -> Self {
        Self::new(DiscordPresenceSettings::default())
    }
}

impl DiscordRpcManager {
    pub fn new(settings: DiscordPresenceSettings) -> Self {
        Self {
            inner: Arc::new(Mutex::new(DiscordInner {
                settings,
                current_activity: None,
                client: None,
            })),
        }
    }

    pub fn update_settings(&self, settings: DiscordPresenceSettings) {
        let resolved = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.settings = settings;
            resolve_presence(&guard.settings, guard.current_activity.as_ref())
        };
        self.apply_async(resolved);
    }

    pub fn set_activity(&self, act: Option<DiscordActivityPayload>) {
        let resolved = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.current_activity = act;
            resolve_presence(&guard.settings, guard.current_activity.as_ref())
        };
        self.apply_async(resolved);
    }

    pub fn clear(&self) {
        self.set_activity(None);
    }

    fn apply_async(&self, resolved: Option<ResolvedPresence>) {
        let inner = self.inner.clone();
        std::thread::spawn(move || {
            let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
            match resolved {
                None => {
                    if let Some(mut client) = guard.client.take() {
                        let _ = client.clear_activity();
                        let _ = client.close();
                    }
                }
                Some(pres) => {
                    if guard.client.is_none() {
                        let mut client = DiscordIpcClient::new(DEFAULT_DISCORD_CLIENT_ID);
                        if client.connect().is_ok() {
                            guard.client = Some(client);
                        } else {
                            return;
                        }
                    }
                    if let Some(client) = guard.client.as_mut() {
                        let mut act = activity::Activity::new().details(&pres.details);
                        if let Some(ref st) = pres.state {
                            act = act.state(st);
                        }
                        if let Some(ts) = pres.started_at_secs {
                            act = act.timestamps(activity::Timestamps::new().start(ts));
                        }
                        if client.set_activity(act).is_err() {
                            let _ = client.close();
                            guard.client = None;
                        }
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_discord_presence_across_modes_and_nsfw_rules() {
        let sfw = DiscordActivityPayload {
            title: "Clannad".into(),
            is_nsfw: false,
            chars_read: Some(12_345),
            started_at_secs: Some(1_700_000_000),
        };
        let nsfw = DiscordActivityPayload {
            title: "R18 Novel".into(),
            is_nsfw: true,
            chars_read: Some(500),
            started_at_secs: None,
        };

        // Mode None suppresses everything
        assert!(resolve_presence(&DiscordPresenceSettings::default(), Some(&sfw)).is_none());

        // Mode InGame shows SFW with chars, hides NSFW when disable_on_nsfw=true
        let in_game = DiscordPresenceSettings {
            mode: DiscordPresenceMode::InGame,
            disable_on_nsfw: true,
            show_chars: true,
        };
        let p = resolve_presence(&in_game, Some(&sfw)).unwrap();
        assert_eq!(p.details, "Immersing in Clannad");
        assert_eq!(p.state.as_deref(), Some("12345 chars read"));
        assert!(resolve_presence(&in_game, Some(&nsfw)).is_none());
        assert!(resolve_presence(&in_game, None).is_none());

        // Mode All falls back to idle browsing for NSFW when suppressed
        let all = DiscordPresenceSettings {
            mode: DiscordPresenceMode::All,
            disable_on_nsfw: true,
            show_chars: false,
        };
        let p_nsfw = resolve_presence(&all, Some(&nsfw)).unwrap();
        assert_eq!(p_nsfw.details, "Browsing Kyaru");
        let p_sfw = resolve_presence(&all, Some(&sfw)).unwrap();
        assert_eq!(p_sfw.details, "Immersing in Clannad");
        assert!(p_sfw.state.is_none());
    }
}
