//! Windows Snipping Tool OneOCR engine driver spawning `kimochi-oneocr-worker`.
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/platform/windows/oneocr.rs`).

use serde_json::Value;

use super::ocr_result::OcrImage;
use super::OcrContext;

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::{
        io::{BufRead, BufReader, BufWriter, Write},
        os::windows::process::CommandExt,
        path::{Path, PathBuf},
        process::{Child, ChildStdin, Command, Stdio},
        sync::{mpsc, LazyLock, Mutex, OnceLock},
        time::Duration,
    };

    const FILES: [&str; 3] = ["oneocr.dll", "oneocr.onemodel", "onnxruntime.dll"];
    const NO_WINDOW: u32 = 0x0800_0000;
    const WIRE_MAGIC: &[u8; 4] = b"1OCR";
    const WIRE_VERSION: u32 = 2;
    const FORMAT_RGBA: u32 = 0;
    const FORMAT_RGB: u32 = 1;

    static SNIPPING: OnceLock<Option<PathBuf>> = OnceLock::new();
    static WORKER: LazyLock<Mutex<Option<Worker>>> = LazyLock::new(|| Mutex::new(None));

    struct Assets {
        root: PathBuf,
        worker: PathBuf,
    }

    fn custom_root() -> PathBuf {
        PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default()).join(".config/oneocr")
    }

    fn snipping_root() -> Option<PathBuf> {
        SNIPPING
            .get_or_init(|| {
                let powershell = PathBuf::from(std::env::var_os("SystemRoot")?)
                    .join("System32/WindowsPowerShell/v1.0/powershell.exe");
                let output = Command::new(powershell)
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-AppxPackage Microsoft.ScreenSketch | Select-Object -First 1 -ExpandProperty InstallLocation",
                    ])
                    .creation_flags(NO_WINDOW)
                    .output()
                    .ok()?;
                if !output.status.success() {
                    return None;
                }
                let path = String::from_utf8(output.stdout).ok()?;
                let path = path.trim().trim_start_matches('\u{feff}');
                (!path.is_empty()).then(|| PathBuf::from(path).join("SnippingTool"))
            })
            .clone()
    }

    fn architecture(file: &Path) -> Result<&'static str, String> {
        use std::io::{Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(file).map_err(|e| e.to_string())?;
        let mut header = [0u8; 64];
        file.read_exact(&mut header).map_err(|e| e.to_string())?;
        if &header[..2] != b"MZ" {
            return Err("OneOCR DLL is not a PE file".into());
        }
        let offset = u32::from_le_bytes(header[60..64].try_into().unwrap());
        file.seek(SeekFrom::Start(u64::from(offset)))
            .map_err(|e| e.to_string())?;
        let mut pe = [0u8; 6];
        file.read_exact(&mut pe).map_err(|e| e.to_string())?;
        if &pe[..4] != b"PE\0\0" {
            return Err("OneOCR DLL has no PE signature".into());
        }
        match u16::from_le_bytes([pe[4], pe[5]]) {
            0x8664 => Ok("x64"),
            0xaa64 => Ok("arm64"),
            machine => Err(format!(
                "OneOCR DLL architecture 0x{machine:04X} is unsupported; use x64 or ARM64 files"
            )),
        }
    }

    fn assets(ctx: &OcrContext) -> Result<Assets, String> {
        let custom = custom_root();
        let root = if FILES.iter().all(|name| custom.join(name).is_file()) {
            custom.clone()
        } else {
            snipping_root()
                .filter(|root| FILES.iter().all(|name| root.join(name).is_file()))
                .ok_or_else(|| {
                    format!(
                        "OneOCR needs oneocr.dll, oneocr.onemodel and onnxruntime.dll from Snipping Tool. Put all three matching files in {}.",
                        custom.display()
                    )
                })?
        };
        let arch = architecture(&root.join("oneocr.dll"))?;
        if architecture(&root.join("onnxruntime.dll"))? != arch {
            return Err("OneOCR DLLs have different architectures".into());
        }
        let name = format!("kimochi-oneocr-{arch}.exe");
        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join(&name));
                candidates.push(dir.join("kimochi-oneocr-worker.exe"));
            }
        }
        for res in &ctx.resource_dirs {
            candidates.push(res.join("oneocr").join(&name));
            candidates.push(res.join(&name));
        }
        candidates.push(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("resources")
                .join("oneocr")
                .join(&name),
        );
        let worker = candidates
            .into_iter()
            .find(|p| p.is_file())
            .ok_or_else(|| format!("OneOCR {arch} helper ({name}) is missing."))?;
        Ok(Assets { root, worker })
    }

    pub fn is_available(ctx: &OcrContext) -> bool {
        assets(ctx).is_ok()
    }

    struct Worker {
        child: Child,
        stdin: BufWriter<ChildStdin>,
        replies: mpsc::Receiver<Result<Value, String>>,
    }

    impl Drop for Worker {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    impl Worker {
        fn start(assets: &Assets, runtime: &Path) -> Result<Self, String> {
            let mut child = Command::new(&assets.worker)
                .arg(runtime)
                .creation_flags(NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .map_err(|e| format!("OneOCR worker: {e}"))?;
            let stdin = BufWriter::with_capacity(
                1 << 16,
                child.stdin.take().ok_or("OneOCR worker has no stdin")?,
            );
            let stdout = child.stdout.take().ok_or("OneOCR worker has no stdout")?;
            let (send, replies) = mpsc::channel();
            let mut worker = Self {
                child,
                stdin,
                replies,
            };
            std::thread::Builder::new()
                .name("oneocr-output".into())
                .spawn(move || {
                    for line in BufReader::new(stdout).lines() {
                        let value = line.map_err(|e| e.to_string()).and_then(|line| {
                            serde_json::from_str(&line)
                                .map_err(|e| format!("OneOCR worker protocol: {e}: {line}"))
                        });
                        if send.send(value).is_err() {
                            break;
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
            let reply = worker.receive(Duration::from_secs(60))?;
            if reply["ready"] != true {
                return Err("OneOCR worker did not become ready".into());
            }
            if reply["protocol"].as_u64() != Some(u64::from(WIRE_VERSION)) {
                return Err("OneOCR helper speaks an older protocol.".into());
            }
            Ok(worker)
        }

        fn receive(&mut self, timeout: Duration) -> Result<Value, String> {
            let value = self
                .replies
                .recv_timeout(timeout)
                .map_err(|e| format!("OneOCR worker did not respond: {e}"))??;
            if let Some(error) = value["error"].as_str() {
                return Err(error.into());
            }
            Ok(value)
        }

        fn recognize_raw(
            &mut self,
            width: u32,
            height: u32,
            format: u32,
            stride: usize,
            pixels: &[u8],
        ) -> Result<Value, String> {
            if !(1..=10_000).contains(&width) || !(1..=10_000).contains(&height) {
                return Err("OneOCR capture must be between 1 and 10000 pixels on each side".into());
            }
            let channels = if format == FORMAT_RGB { 3usize } else { 4usize };
            let row_bytes = width as usize * channels;
            let byte_len = row_bytes
                .checked_mul(height as usize)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or("OneOCR image dimensions overflow")?;
            if stride < row_bytes
                || pixels.len()
                    < stride
                        .saturating_mul(height as usize - 1)
                        .saturating_add(row_bytes)
            {
                return Err("OneOCR pixel buffer is shorter than its geometry".into());
            }
            let mut header = [0u8; 24];
            header[0..4].copy_from_slice(WIRE_MAGIC);
            header[4..8].copy_from_slice(&WIRE_VERSION.to_le_bytes());
            header[8..12].copy_from_slice(&width.to_le_bytes());
            header[12..16].copy_from_slice(&height.to_le_bytes());
            header[16..20].copy_from_slice(&format.to_le_bytes());
            header[20..24].copy_from_slice(&byte_len.to_le_bytes());
            let write = (|| -> std::io::Result<()> {
                self.stdin.write_all(&header)?;
                if stride == row_bytes {
                    self.stdin.write_all(&pixels[..byte_len as usize])?;
                } else {
                    for y in 0..height as usize {
                        let row = &pixels[y * stride..y * stride + row_bytes];
                        self.stdin.write_all(row)?;
                    }
                }
                self.stdin.flush()
            })();
            write.map_err(|e| format!("OneOCR worker input: {e}"))?;
            let reply = self.receive(Duration::from_secs(45))?;
            reply
                .get("ocr")
                .cloned()
                .ok_or_else(|| "OneOCR worker returned no OCR result".into())
        }
    }

    fn recognize_raw(
        ctx: &OcrContext,
        width: u32,
        height: u32,
        format: u32,
        stride: usize,
        pixels: &[u8],
    ) -> Result<Value, String> {
        let mut slot = WORKER.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            let assets = assets(ctx)?;
            let runtime = if assets.root == custom_root() {
                assets.root.clone()
            } else {
                let package = assets
                    .root
                    .parent()
                    .and_then(Path::file_name)
                    .ok_or("OneOCR Snipping Tool package has no name")?;
                let cache = ctx.app_data_dir.join("oneocr").join(package);
                std::fs::create_dir_all(&cache).map_err(|e| format!("OneOCR cache: {e}"))?;
                for name in FILES {
                    let source = assets.root.join(name);
                    let target = cache.join(name);
                    let size = std::fs::metadata(&source).map_err(|e| e.to_string())?.len();
                    if std::fs::metadata(&target).is_ok_and(|m| m.len() == size) {
                        continue;
                    }
                    let staged = cache.join(format!("{name}.tmp"));
                    std::fs::copy(&source, &staged)
                        .map_err(|e| format!("OneOCR copy {}: {e}", source.display()))?;
                    if target.exists() {
                        std::fs::remove_file(&target).map_err(|e| e.to_string())?;
                    }
                    std::fs::rename(staged, target).map_err(|e| e.to_string())?;
                }
                cache
            };
            *slot = Some(Worker::start(&assets, &runtime)?);
        }
        let result = slot
            .as_mut()
            .unwrap()
            .recognize_raw(width, height, format, stride, pixels);
        if result.is_err() {
            *slot = None;
        }
        result
    }

    pub fn recognize(ctx: &OcrContext, image: &OcrImage) -> Result<Value, String> {
        let frame = image.frame();
        let stride = frame.info.stride.max(frame.info.width as usize * 4);
        recognize_raw(
            ctx,
            frame.info.width,
            frame.info.height,
            FORMAT_RGBA,
            stride,
            &frame.pixels,
        )
    }

    pub fn recognize_rgb(ctx: &OcrContext, image: &image::RgbImage) -> Result<Value, String> {
        recognize_raw(
            ctx,
            image.width(),
            image.height(),
            FORMAT_RGB,
            image.width() as usize * 3,
            image.as_raw(),
        )
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;

    pub fn is_available(_ctx: &OcrContext) -> bool {
        false
    }

    pub fn recognize(_ctx: &OcrContext, _image: &OcrImage) -> Result<Value, String> {
        Err("OneOCR is only available on Windows.".into())
    }

    #[allow(dead_code)]
    pub fn recognize_rgb(_ctx: &OcrContext, _image: &image::RgbImage) -> Result<Value, String> {
        Err("OneOCR is only available on Windows.".into())
    }
}

pub use imp::{is_available, recognize};

#[cfg(target_os = "windows")]
pub(crate) use imp::recognize_rgb;
