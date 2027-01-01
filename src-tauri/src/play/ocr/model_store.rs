//! On-demand OCR model & ONNX Runtime store ported from `KimochiApp/kimochi`.
//!
//! Layout under `<app_data_dir>/models/`:
//! ```text
//! models/
//!   onnxruntime/  libonnxruntime.so (+ .1, .1.22.0) | libonnxruntime.dylib | onnxruntime.dll + DirectML.dll  verified.json
//!   meikiocr/     meiki.text.detect.v0.1.960x544.onnx ... verified.json
//!   mangaocr/     config.json vocab.txt preprocessor_config.json comic-text-detector.onnx pytorch_model.bin verified.json
//!   ppocr/        PP-OCRv6_small_det.onnx PP-OCRv6_small_rec.onnx PP-OCRv6_small_rec.yml verified.json
//!   vocr/         textspot8_exact.onnx VOCR6.2_L_fast.onnx vocr_lm6_o3_1000k.vlm verified.json
//!   screenai/     screen-ai-153.07-<platform>/ verified.json
//! ```
//!
//! Unlike Kimochi's bundled `libonnxruntime`, Kyaru fetches Microsoft's official NuGet `.nupkg`
//! archives on demand into `<app_data_dir>/models/onnxruntime/`, verifies their exact SHA-256
//! hashes, extracts the platform native libraries, and initializes `ort` lazily once via
//! `ort::init_from(library_path).commit()`.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

const MANIFEST_JSON: &str = include_str!("../../../ocr-models.json");
const MARKER: &str = "verified.json";
pub(crate) const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// Maximum total uncompressed size when extracting a `.zip` / `.nupkg` archive (512 MiB).
const MAX_UNPACK_BYTES: u64 = 512 * 1024 * 1024;
/// Maximum number of entries in a `.zip` / `.nupkg` archive.
const MAX_UNPACK_ENTRIES: usize = 4096;

// ---------------------------------------------------------------------------- manifest

/// One pinned model or runtime archive file.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct ModelFile {
    pub name: String,
    #[allow(dead_code)]
    pub repository: String,
    #[allow(dead_code)]
    pub revision: String,
    pub url: String,
    pub sha256: String,
    /// Exact byte size (required > 0 for `ocr-models.json` files; 0 allowed for NuGet `.nupkg`
    /// runtime packages whose content length is checked from the server and verified by SHA-256).
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub platforms: Vec<String>,
    #[serde(default)]
    pub unpack: bool,
}

impl ModelFile {
    /// Final on-disk path: `<dir>/<name>`, or `<dir>/<name without .zip>` when `unpack` is true.
    pub fn installed(&self, dir: &Path) -> PathBuf {
        match self.name.strip_suffix(".zip").filter(|_| self.unpack) {
            Some(stem) => dir.join(stem),
            None => dir.join(&self.name),
        }
    }

    fn present(&self, dir: &Path) -> bool {
        let path = self.installed(dir);
        if self.unpack {
            path.is_dir()
        } else {
            path.is_file()
        }
    }
}

/// Platform key matching `ocr-models.json`:
/// `mac-arm64`, `mac-amd64`, `windows-amd64`, `windows-arm64`, `linux-amd64`, `linux-arm64`.
pub fn platform() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "mac-arm64",
        ("macos", "x86_64") => "mac-amd64",
        ("windows", "x86_64") => "windows-amd64",
        ("windows", "aarch64") => "windows-arm64",
        ("linux", "x86_64") => "linux-amd64",
        ("linux", "aarch64") => "linux-arm64",
        _ => "other",
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct EngineModels {
    pub name: String,
    pub files: Vec<ModelFile>,
}

impl EngineModels {
    pub fn total_size(&self) -> u64 {
        self.files.iter().map(|f| f.size).sum()
    }

    pub fn offered(&self) -> bool {
        !self.files.is_empty()
    }
}

pub const NOT_OFFERED: &str = "Not available for this computer";

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    engines: BTreeMap<String, EngineModels>,
}

/// Pinned NuGet `.nupkg` descriptor for on-demand `libonnxruntime` installation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnnxRuntimePackage {
    pub archive_name: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    /// Directory inside the `.nupkg` ZIP to extract binaries from (POSIX path).
    pub extract_dir: &'static str,
    /// Whether this archive supplies `DirectML.dll` (`Microsoft.AI.DirectML`).
    pub is_directml_dep: bool,
}

/// Exact Microsoft NuGet `.nupkg` packages and SHA-256 hashes for `target_platform`
/// (from Kimochi `scripts/prepare-meikiocr.mjs`).
pub fn onnxruntime_packages_for(target_platform: &str) -> Vec<OnnxRuntimePackage> {
    match target_platform {
        "linux-amd64" => vec![OnnxRuntimePackage {
            archive_name: "Microsoft.ML.OnnxRuntime.1.22.0.nupkg",
            url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.22.0/microsoft.ml.onnxruntime.1.22.0.nupkg",
            sha256: "d571e63a2329baacb713f441e65ad75284de354db6e1ac435fe4bebbb417986a",
            extract_dir: "runtimes/linux-x64/native",
            is_directml_dep: false,
        }],
        "linux-arm64" => vec![OnnxRuntimePackage {
            archive_name: "Microsoft.ML.OnnxRuntime.1.22.0.nupkg",
            url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.22.0/microsoft.ml.onnxruntime.1.22.0.nupkg",
            sha256: "d571e63a2329baacb713f441e65ad75284de354db6e1ac435fe4bebbb417986a",
            extract_dir: "runtimes/linux-arm64/native",
            is_directml_dep: false,
        }],
        "mac-amd64" => vec![OnnxRuntimePackage {
            archive_name: "Microsoft.ML.OnnxRuntime.1.22.0.nupkg",
            url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.22.0/microsoft.ml.onnxruntime.1.22.0.nupkg",
            sha256: "d571e63a2329baacb713f441e65ad75284de354db6e1ac435fe4bebbb417986a",
            extract_dir: "runtimes/osx-x64/native",
            is_directml_dep: false,
        }],
        "mac-arm64" => vec![OnnxRuntimePackage {
            archive_name: "Microsoft.ML.OnnxRuntime.1.30.0.nupkg",
            url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.30.0/microsoft.ml.onnxruntime.1.30.0.nupkg",
            sha256: "30df119bd9164eaa187666d93147448fdd4a9a1a3caf83f1505daf7af2d1c5d2",
            extract_dir: "runtimes/osx-arm64/native",
            is_directml_dep: false,
        }],
        "windows-amd64" => vec![
            OnnxRuntimePackage {
                archive_name: "Microsoft.ML.OnnxRuntime.DirectML.1.22.0.nupkg",
                url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.22.0/microsoft.ml.onnxruntime.directml.1.22.0.nupkg",
                sha256: "29f9872d786236b79aa83f94482f3a17c14297e4833768d6d0ed4883ee732e60",
                extract_dir: "runtimes/win-x64/native",
                is_directml_dep: false,
            },
            OnnxRuntimePackage {
                archive_name: "Microsoft.AI.DirectML.1.15.4.nupkg",
                url: "https://api.nuget.org/v3-flatcontainer/microsoft.ai.directml/1.15.4/microsoft.ai.directml.1.15.4.nupkg",
                sha256: "4e7cb7ddce8cf837a7a75dc029209b520ca0101470fcdf275c1f49736a3615b9",
                extract_dir: "bin/x64-win",
                is_directml_dep: true,
            },
        ],
        "windows-arm64" => vec![
            OnnxRuntimePackage {
                archive_name: "Microsoft.ML.OnnxRuntime.DirectML.1.22.0.nupkg",
                url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime.directml/1.22.0/microsoft.ml.onnxruntime.directml.1.22.0.nupkg",
                sha256: "29f9872d786236b79aa83f94482f3a17c14297e4833768d6d0ed4883ee732e60",
                extract_dir: "runtimes/win-arm64/native",
                is_directml_dep: false,
            },
            OnnxRuntimePackage {
                archive_name: "Microsoft.AI.DirectML.1.15.4.nupkg",
                url: "https://api.nuget.org/v3-flatcontainer/microsoft.ai.directml/1.15.4/microsoft.ai.directml.1.15.4.nupkg",
                sha256: "4e7cb7ddce8cf837a7a75dc029209b520ca0101470fcdf275c1f49736a3615b9",
                extract_dir: "bin/arm64-win",
                is_directml_dep: true,
            },
        ],
        _ => Vec::new(),
    }
}

/// Primary ONNX Runtime dynamic library filename for `target_platform`.
pub fn onnxruntime_library_name_for(target_platform: &str) -> &'static str {
    if target_platform.starts_with("mac-") {
        "libonnxruntime.dylib"
    } else if target_platform.starts_with("windows-") {
        "onnxruntime.dll"
    } else {
        "libonnxruntime.so"
    }
}

/// Required extracted files in `<models>/onnxruntime/` for `target_platform`.
pub fn onnxruntime_required_files_for(target_platform: &str) -> Vec<&'static str> {
    if target_platform.starts_with("windows-") {
        vec!["onnxruntime.dll", "DirectML.dll"]
    } else if target_platform.starts_with("mac-") {
        vec!["libonnxruntime.dylib"]
    } else if target_platform.starts_with("linux-") {
        vec![
            "libonnxruntime.so",
            "libonnxruntime.so.1",
            "libonnxruntime.so.1.22.0",
        ]
    } else {
        Vec::new()
    }
}

fn onnxruntime_engine_models(target_platform: &str) -> EngineModels {
    let files = onnxruntime_packages_for(target_platform)
        .into_iter()
        .map(|pkg| ModelFile {
            name: pkg.archive_name.to_string(),
            repository: "microsoft/onnxruntime-nuget".to_string(),
            revision: pkg.archive_name.to_string(),
            url: pkg.url.to_string(),
            sha256: pkg.sha256.to_string(),
            size: 0,
            platforms: vec![target_platform.to_string()],
            unpack: false,
        })
        .collect();
    EngineModels {
        name: "ONNX Runtime".to_string(),
        files,
    }
}

impl Manifest {
    pub fn parse(json: &str) -> Result<Self, String> {
        Self::parse_for(json, platform())
    }

    pub fn parse_for(json: &str, target_platform: &str) -> Result<Self, String> {
        let mut manifest: Manifest = serde_json::from_str(json).map_err(|e| e.to_string())?;
        for engine in Engine::MANIFEST_ENGINES {
            let models = manifest
                .engines
                .get_mut(engine.key())
                .ok_or_else(|| format!("no models listed for {}", engine.key()))?;
            if models.files.is_empty() {
                return Err(format!("no files listed for {}", engine.key()));
            }
            for file in &models.files {
                if file.unpack && !file.name.ends_with(".zip") {
                    return Err(format!("{} is unpacked but is not a .zip", file.name));
                }
            }
            models
                .files
                .retain(|f| f.platforms.is_empty() || f.platforms.iter().any(|p| p == target_platform));
            for file in &models.files {
                validate_model_file(file, true)?;
            }
        }
        // Inject the platform-appropriate on-demand ONNX Runtime NuGet package list.
        let ort_models = onnxruntime_engine_models(target_platform);
        for file in &ort_models.files {
            validate_model_file(file, false)?;
        }
        manifest
            .engines
            .insert(Engine::OnnxRuntime.key().to_string(), ort_models);
        Ok(manifest)
    }

    pub fn engine(&self, engine: Engine) -> &EngineModels {
        &self.engines[engine.key()]
    }
}

fn validate_model_file(file: &ModelFile, require_nonzero_size: bool) -> Result<(), String> {
    let plain = !file.name.is_empty()
        && !file.name.contains(['/', '\\'])
        && file.name != "."
        && file.name != ".."
        && file.name != MARKER;
    if !plain {
        return Err(format!("{:?} is not a plain file name", file.name));
    }
    let hex = file.sha256.len() == 64
        && file
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !hex {
        return Err(format!("{} has no valid SHA-256", file.name));
    }
    if require_nonzero_size && file.size == 0 {
        return Err(format!("{} has no size", file.name));
    }
    if !file.url.starts_with("https://") {
        return Err(format!("{} is not served over HTTPS", file.name));
    }
    Ok(())
}

/// The compiled-in manifest (`src-tauri/ocr-models.json` + on-demand `onnxruntime`).
pub fn manifest() -> &'static Manifest {
    static MANIFEST: OnceLock<Manifest> = OnceLock::new();
    MANIFEST.get_or_init(|| {
        Manifest::parse(MANIFEST_JSON).expect("src-tauri/ocr-models.json is valid")
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Engine {
    Meiki,
    Manga,
    PpOcr,
    Vocr,
    ScreenAi,
    /// Shared on-demand `libonnxruntime` NuGet runtime extracted into `<app_data_dir>/models/onnxruntime/`.
    OnnxRuntime,
}

impl Engine {
    pub const MANIFEST_ENGINES: [Engine; 5] = [
        Engine::Meiki,
        Engine::Manga,
        Engine::PpOcr,
        Engine::Vocr,
        Engine::ScreenAi,
    ];
    pub const ALL: [Engine; 6] = [
        Engine::Meiki,
        Engine::Manga,
        Engine::PpOcr,
        Engine::Vocr,
        Engine::ScreenAi,
        Engine::OnnxRuntime,
    ];
    pub const OCR: [Engine; 4] = [Engine::Meiki, Engine::Manga, Engine::PpOcr, Engine::Vocr];

    pub fn key(self) -> &'static str {
        match self {
            Engine::Meiki => "meikiocr",
            Engine::Manga => "mangaocr",
            Engine::PpOcr => "ppocr",
            Engine::Vocr => "vocr",
            Engine::ScreenAi => "screenai",
            Engine::OnnxRuntime => "onnxruntime",
        }
    }

    pub fn from_key(key: &str) -> Option<Self> {
        match key {
            "meikiocr" | "local" | "meiki_ocr" => Some(Engine::Meiki),
            "mangaocr" | "manga_ocr" => Some(Engine::Manga),
            "ppocr" | "paddle_ocr" => Some(Engine::PpOcr),
            "vocr" | "vocr6" => Some(Engine::Vocr),
            "screenai" | "screen_ai" => Some(Engine::ScreenAi),
            "onnxruntime" => Some(Engine::OnnxRuntime),
            _ => None,
        }
    }

    pub fn requires_onnx_runtime(self) -> bool {
        matches!(self, Engine::Meiki | Engine::PpOcr | Engine::Vocr | Engine::Manga)
    }
}

// ---------------------------------------------------------------------------- state

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    Absent,
    Downloading {
        file: String,
        received: u64,
        total: u64,
        overall_received: u64,
    },
    Paused {
        overall_received: u64,
    },
    Failed {
        message: String,
        overall_received: u64,
    },
    Verifying {
        file: String,
        overall_received: u64,
    },
    Ready,
}

impl Phase {
    pub fn name(&self) -> &'static str {
        match self {
            Phase::Absent => "absent",
            Phase::Downloading { .. } => "downloading",
            Phase::Paused { .. } => "paused",
            Phase::Failed { .. } => "failed",
            Phase::Verifying { .. } => "verifying",
            Phase::Ready => "ready",
        }
    }

    pub(crate) fn overall_received(&self, overall_total: u64) -> u64 {
        match self {
            Phase::Absent => 0,
            Phase::Ready => overall_total,
            Phase::Downloading {
                overall_received, ..
            }
            | Phase::Paused { overall_received }
            | Phase::Failed {
                overall_received, ..
            }
            | Phase::Verifying {
                overall_received, ..
            } => *overall_received,
        }
    }
}

pub fn percent(received: u64, total: u64) -> u64 {
    if total == 0 {
        return 0;
    }
    (u128::from(received.min(total)) * 100 / u128::from(total)) as u64
}

pub fn reason(phase: &Phase, overall_total: u64) -> Option<String> {
    Some(match phase {
        Phase::Ready => return None,
        Phase::Absent => "Model not downloaded".into(),
        Phase::Downloading {
            overall_received, ..
        } => {
            format!(
                "Downloading model… {}%",
                percent(*overall_received, overall_total)
            )
        }
        Phase::Verifying { .. } => "Verifying model…".into(),
        Phase::Paused { .. } => "Model download paused".into(),
        Phase::Failed { message, .. } => format!("Model download failed: {message}"),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Downloaded,
    Bundled,
    Development,
    Browser,
}

impl Source {
    fn key(self) -> &'static str {
        match self {
            Source::Downloaded => "downloaded",
            Source::Bundled => "bundled",
            Source::Development => "development",
            Source::Browser => "browser",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub engine: &'static str,
    pub name: String,
    pub state: &'static str,
    pub source: Option<&'static str>,
    pub file: Option<String>,
    pub received_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub overall_received: u64,
    pub overall_total: u64,
    pub message: Option<String>,
}

impl ModelStatus {
    pub fn new(
        engine: Engine,
        models: &EngineModels,
        phase: &Phase,
        fallback: Option<Source>,
    ) -> Self {
        let overall_total = models.total_size();
        let (phase, source) = match (phase, fallback) {
            (Phase::Ready, _) => (&Phase::Ready, Some(Source::Downloaded)),
            (Phase::Absent, Some(source)) => (&Phase::Ready, Some(source)),
            (phase, _) => (phase, None),
        };
        let mut status = ModelStatus {
            engine: engine.key(),
            name: models.name.clone(),
            state: phase.name(),
            source: source.map(Source::key),
            file: None,
            received_bytes: None,
            total_bytes: None,
            overall_received: phase.overall_received(overall_total),
            overall_total,
            message: None,
        };
        match phase {
            Phase::Downloading {
                file,
                received,
                total,
                ..
            } => {
                status.file = Some(file.clone());
                status.received_bytes = Some(*received);
                status.total_bytes = Some(*total);
            }
            Phase::Verifying { file, .. } => status.file = Some(file.clone()),
            Phase::Failed { message, .. } => status.message = Some(message.clone()),
            _ => {}
        }
        status
    }
}

// ---------------------------------------------------------------------------- disk & zip

pub(crate) fn part_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.part"))
}

pub fn complete(dir: &Path, files: &[ModelFile]) -> bool {
    !files.is_empty() && files.iter().all(|f| f.present(dir))
}

pub fn resolve(
    store: Option<PathBuf>,
    fallbacks: &[(Source, PathBuf)],
    files: &[ModelFile],
) -> Option<(PathBuf, Source)> {
    store
        .map(|dir| (dir, Source::Downloaded))
        .into_iter()
        .chain(fallbacks.iter().map(|(source, dir)| (dir.clone(), *source)))
        .find(|(dir, _)| complete(dir, files))
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Marker {
    files: BTreeMap<String, String>,
}

fn read_marker(dir: &Path) -> Marker {
    fs::read(dir.join(MARKER))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_marker(dir: &Path, marker: &Marker) -> io::Result<()> {
    let target = dir.join(MARKER);
    let staged = dir.join(format!("{MARKER}.tmp"));
    fs::write(
        &staged,
        serde_json::to_vec_pretty(marker).map_err(io::Error::other)?,
    )?;
    fs::rename(staged, target)
}

fn verified_regular(dir: &Path, file: &ModelFile, marker: &Marker) -> bool {
    marker.files.get(&file.name) == Some(&file.sha256)
        && if file.unpack {
            file.present(dir)
        } else {
            fs::metadata(dir.join(&file.name))
                .is_ok_and(|m| m.is_file() && (file.size == 0 || m.len() == file.size))
        }
}

fn verified_onnxruntime(dir: &Path, files: &[ModelFile], marker: &Marker, target_platform: &str) -> bool {
    if files.is_empty() {
        return false;
    }
    let all_recorded = files
        .iter()
        .all(|f| marker.files.get(&f.name) == Some(&f.sha256));
    let required = onnxruntime_required_files_for(target_platform);
    all_recorded && !required.is_empty() && required.iter().all(|name| dir.join(name).is_file())
}

fn safe_relative_zip_path(name: &str) -> Result<PathBuf, String> {
    if name.is_empty() || name.contains('\\') || name.starts_with('/') {
        return Err(format!("unsafe zip entry path: {name:?}"));
    }
    let mut out = PathBuf::new();
    for comp in Path::new(name).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => return Err(format!("path traversal in zip entry: {name:?}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err(format!("empty zip entry path: {name:?}"));
    }
    Ok(out)
}

/// Safely unpack a verified `.zip` archive (e.g., Chrome Screen AI) into `<dir>/<stem>/`
/// via a staging directory, then delete the `.zip`.
pub(crate) fn unpack_zip(dir: &Path, file: &ModelFile) -> Result<(), Stop> {
    let failed = |e: String| Stop::Failed(format!("could not unpack {}: {e}", file.name));
    let zip_path = dir.join(&file.name);
    let target = file.installed(dir);
    let staging = dir.join(format!(
        ".staging-{}",
        target.file_name().unwrap_or_default().to_string_lossy()
    ));
    remove_dir(&staging).map_err(|e| failed(e.to_string()))?;
    fs::create_dir_all(&staging).map_err(|e| failed(e.to_string()))?;

    let reader = File::open(&zip_path).map_err(|e| failed(e.to_string()))?;
    let mut archive = zip::ZipArchive::new(reader).map_err(|e| failed(e.to_string()))?;
    if archive.len() > MAX_UNPACK_ENTRIES {
        return Err(failed(format!("archive has too many entries ({})", archive.len())));
    }
    let mut total_written = 0u64;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| failed(e.to_string()))?;
        let entry_name = entry
            .name()
            .map_err(|e| failed(e.to_string()))?
            .into_owned();
        if entry.is_symlink() {
            return Err(failed(format!("refusing symlink entry {entry_name}")));
        }
        let rel = safe_relative_zip_path(&entry_name).map_err(failed)?;
        let out_path = staging.join(&rel);
        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| failed(e.to_string()))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| failed(e.to_string()))?;
        }
        let mut out_file = File::create(&out_path).map_err(|e| failed(e.to_string()))?;
        let mut limited = entry.by_ref().take(MAX_UNPACK_BYTES - total_written + 1);
        let copied = io::copy(&mut limited, &mut out_file).map_err(|e| failed(e.to_string()))?;
        total_written = total_written.saturating_add(copied);
        if total_written > MAX_UNPACK_BYTES {
            let _ = remove_dir(&staging);
            return Err(failed("archive exceeds maximum unpacked size".into()));
        }
    }
    drop(archive);
    remove_dir(&target).map_err(|e| failed(e.to_string()))?;
    fs::rename(&staging, &target).map_err(|e| failed(e.to_string()))?;
    let _ = fs::remove_file(&zip_path);
    Ok(())
}

/// Extract platform native libraries from a verified Microsoft NuGet `.nupkg` archive
/// into `dest_dir` (e.g., `<app_data_dir>/models/onnxruntime/`).
pub fn extract_nupkg_runtime(
    nupkg_path: &Path,
    dest_dir: &Path,
    extract_dir: &str,
    target_platform: &str,
    is_directml_dep: bool,
) -> Result<Vec<PathBuf>, String> {
    let reader = File::open(nupkg_path)
        .map_err(|e| format!("could not open {}: {e}", nupkg_path.display()))?;
    let mut archive = zip::ZipArchive::new(reader)
        .map_err(|e| format!("invalid .nupkg archive {}: {e}", nupkg_path.display()))?;
    if archive.len() > MAX_UNPACK_ENTRIES {
        return Err(format!(
            "nupkg archive has too many entries ({})",
            archive.len()
        ));
    }
    fs::create_dir_all(dest_dir)
        .map_err(|e| format!("could not create {}: {e}", dest_dir.display()))?;

    let prefix = format!("{}/", extract_dir.trim_matches('/'));
    let lib_name = onnxruntime_library_name_for(target_platform);
    let mut extracted = Vec::new();
    let mut total_written = 0u64;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("could not read nupkg entry: {e}"))?;
        if entry.is_dir() || entry.is_symlink() {
            continue;
        }
        let entry_name = entry
            .name()
            .map_err(|e| format!("invalid nupkg entry name: {e}"))?
            .into_owned();
        let normalized = entry_name.replace('\\', "/");
        let normalized = normalized.trim_start_matches("./");
        let Some(rest) = normalized.strip_prefix(&prefix) else {
            continue;
        };
        if rest.is_empty() || rest.contains('/') {
            continue;
        }
        let keep = if is_directml_dep {
            rest.eq_ignore_ascii_case("DirectML.dll")
        } else if target_platform.starts_with("windows-") {
            rest.eq_ignore_ascii_case("onnxruntime.dll")
                || rest.eq_ignore_ascii_case("onnxruntime_providers_shared.dll")
        } else {
            rest == lib_name
                || (rest.starts_with("lib")
                    && rest.contains("providers")
                    && (rest.ends_with(".so") || rest.ends_with(".dylib")))
        };
        if !keep {
            continue;
        }
        let staged = dest_dir.join(format!(".{rest}.tmp"));
        let final_path = dest_dir.join(rest);
        let mut out_file = File::create(&staged)
            .map_err(|e| format!("could not write {}: {e}", staged.display()))?;
        let mut limited = entry.by_ref().take(MAX_UNPACK_BYTES - total_written + 1);
        let copied = io::copy(&mut limited, &mut out_file)
            .map_err(|e| format!("could not extract {rest}: {e}"))?;
        total_written = total_written.saturating_add(copied);
        if total_written > MAX_UNPACK_BYTES {
            let _ = fs::remove_file(&staged);
            return Err("nupkg extraction exceeded safety size cap".into());
        }
        out_file
            .sync_all()
            .map_err(|e| format!("could not flush {rest}: {e}"))?;
        drop(out_file);
        fs::rename(&staged, &final_path)
            .map_err(|e| format!("could not install {rest}: {e}"))?;
        extracted.push(final_path);
    }

    if extracted.is_empty() {
        return Err(format!(
            "no native runtime binaries found under {extract_dir} in {}",
            nupkg_path.display()
        ));
    }

    // On Linux, mirror Kimochi's prepare-meikiocr.mjs: copy libonnxruntime.so to its SONAME
    // and versioned names (libonnxruntime.so.1 and libonnxruntime.so.1.22.0).
    if target_platform.starts_with("linux-") && !is_directml_dep {
        let base = dest_dir.join(lib_name);
        if base.is_file() {
            for alias in ["libonnxruntime.so.1", "libonnxruntime.so.1.22.0"] {
                let target = dest_dir.join(alias);
                fs::copy(&base, &target)
                    .map_err(|e| format!("could not stage {alias}: {e}"))?;
                extracted.push(target);
            }
        }
    }

    Ok(extracted)
}

pub fn scan_disk(dir: &Path, files: &[ModelFile]) -> Phase {
    scan_disk_for_engine(dir, files, None, platform())
}

fn scan_disk_for_engine(
    dir: &Path,
    files: &[ModelFile],
    engine: Option<Engine>,
    target_platform: &str,
) -> Phase {
    if files.is_empty() {
        return Phase::Absent;
    }
    let marker = read_marker(dir);
    if engine == Some(Engine::OnnxRuntime) {
        if verified_onnxruntime(dir, files, &marker, target_platform) {
            return Phase::Ready;
        }
        let mut received = 0u64;
        let mut any = false;
        for file in files {
            if let Ok(meta) = fs::metadata(part_path(dir, &file.name)) {
                any = true;
                received = received.saturating_add(meta.len());
            }
        }
        return if any {
            Phase::Paused {
                overall_received: received,
            }
        } else {
            Phase::Absent
        };
    }

    let (mut all, mut any, mut received) = (true, false, 0u64);
    for file in files {
        if verified_regular(dir, file, &marker) {
            any = true;
            received += file.size;
        } else {
            all = false;
            if let Ok(meta) = fs::metadata(part_path(dir, &file.name)) {
                any = true;
                received += meta.len().min(file.size);
            }
        }
    }
    match (all, any) {
        (true, _) => Phase::Ready,
        (false, true) => Phase::Paused {
            overall_received: received,
        },
        (false, false) => Phase::Absent,
    }
}

pub(crate) fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) fn remove_dir(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

// ---------------------------------------------------------------------------- transfer

pub struct Body {
    pub partial: bool,
    pub length: Option<u64>,
    pub reader: Box<dyn Read + Send>,
}

pub enum Opened {
    Body(Body),
    RangeNotSatisfiable,
}

pub trait Fetch: Send + Sync {
    fn open(&self, url: &str, offset: u64) -> Result<Opened, String>;
}

#[derive(Default)]
pub struct HttpFetch {
    client: OnceLock<Result<reqwest::blocking::Client, String>>,
}

impl Fetch for HttpFetch {
    fn open(&self, url: &str, offset: u64) -> Result<Opened, String> {
        let client = self
            .client
            .get_or_init(|| {
                reqwest::blocking::Client::builder()
                    .user_agent(concat!("Kyaru/", env!("CARGO_PKG_VERSION"), " (model download)"))
                    .connect_timeout(Duration::from_secs(15))
                    .timeout(Duration::from_secs(30))
                    .build()
                    .map_err(|e| format!("could not start the HTTP client: {e}"))
            })
            .as_ref()
            .map_err(Clone::clone)?;
        let mut request = client.get(url);
        if offset > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
        }
        let response = request
            .send()
            .map_err(|e| format!("network error: {}", e.without_url()))?;
        let status = response.status();
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            return Ok(Opened::RangeNotSatisfiable);
        }
        if !status.is_success() {
            let host = response
                .url()
                .host_str()
                .unwrap_or("the server")
                .to_string();
            return Err(format!("{host} answered HTTP {}", status.as_u16()));
        }
        Ok(Opened::Body(Body {
            partial: status == reqwest::StatusCode::PARTIAL_CONTENT,
            length: response.content_length(),
            reader: Box::new(response),
        }))
    }
}

pub(crate) const RUN: u8 = 0;
pub(crate) const PAUSE: u8 = 1;
pub(crate) const CANCEL: u8 = 2;

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    Paused,
    Cancelled,
    Failed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Progress {
    Bytes(u64, u64),
    Verifying,
}

pub fn resume_offset(part_len: Option<u64>, expected: u64) -> u64 {
    match part_len {
        Some(len) if expected == 0 || len <= expected => len,
        _ => 0,
    }
}

fn open_body(fetch: &dyn Fetch, file: &ModelFile, offset: &mut u64) -> Result<Body, Stop> {
    let failed = |e: String| Stop::Failed(format!("could not download {}: {e}", file.name));
    let body = match fetch.open(&file.url, *offset).map_err(failed)? {
        Opened::Body(body) => body,
        Opened::RangeNotSatisfiable => {
            *offset = 0;
            match fetch.open(&file.url, 0).map_err(failed)? {
                Opened::Body(body) => body,
                Opened::RangeNotSatisfiable => {
                    return Err(Stop::Failed(format!(
                        "the server refused to send {}",
                        file.name
                    )))
                }
            }
        }
    };
    if *offset > 0 && !body.partial {
        *offset = 0;
    }
    Ok(body)
}

/// Download one file into `<dir>/<name>.part`, resuming what is there, then verify exact
/// size (when `file.size > 0`) and SHA-256 and atomically rename into `<dir>/<name>`.
pub fn download_file(
    fetch: &dyn Fetch,
    dir: &Path,
    file: &ModelFile,
    control: &AtomicU8,
    progress: &mut dyn FnMut(Progress),
) -> Result<(), Stop> {
    let part = part_path(dir, &file.name);
    let io_failed = |action: &str, e: io::Error| {
        Stop::Failed(format!("could not {action} {}: {e}", file.name))
    };
    let mut offset = resume_offset(fs::metadata(&part).ok().map(|m| m.len()), file.size);
    let need_fetch = file.size == 0 || offset < file.size;
    if need_fetch {
        let mut body = open_body(fetch, file, &mut offset)?;
        let expected_total = if file.size > 0 {
            if let Some(length) = body.length {
                if offset + length != file.size {
                    return Err(Stop::Failed(format!(
                        "the server offered {} bytes of {}, expected {}",
                        offset + length,
                        file.name,
                        file.size
                    )));
                }
            }
            file.size
        } else {
            body.length.map(|l| offset + l).unwrap_or(0)
        };
        let mut out = if offset == 0 {
            File::create(&part)
        } else {
            OpenOptions::new().append(true).open(&part)
        }
        .map_err(|e| io_failed("write", e))?;
        progress(Progress::Bytes(offset, expected_total));
        let mut buffer = vec![0u8; 256 * 1024];
        loop {
            match control.load(Ordering::SeqCst) {
                PAUSE => return Err(Stop::Paused),
                CANCEL => return Err(Stop::Cancelled),
                _ => {}
            }
            let n = match body.reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    return Err(Stop::Failed(format!(
                        "the connection was interrupted while downloading {} ({e})",
                        file.name
                    )))
                }
            };
            if file.size > 0 && offset + n as u64 > file.size {
                drop(out);
                let _ = fs::remove_file(&part);
                return Err(Stop::Failed(format!(
                    "{} is larger than expected; the download was discarded",
                    file.name
                )));
            }
            out.write_all(&buffer[..n])
                .map_err(|e| io_failed("write", e))?;
            offset += n as u64;
            progress(Progress::Bytes(offset, expected_total));
        }
        out.sync_all().map_err(|e| io_failed("write", e))?;
        if file.size > 0 && offset < file.size {
            return Err(Stop::Failed(format!(
                "the connection closed after {offset} of {} bytes of {}",
                file.size, file.name
            )));
        }
    }
    progress(Progress::Verifying);
    let size = fs::metadata(&part).map_err(|e| io_failed("read", e))?.len();
    if file.size > 0 && size != file.size {
        let _ = fs::remove_file(&part);
        return Err(Stop::Failed(format!(
            "{} is {size} bytes, expected {}; the download was discarded",
            file.name, file.size
        )));
    }
    let digest = sha256_file(&part).map_err(|e| io_failed("verify", e))?;
    if digest != file.sha256 {
        let _ = fs::remove_file(&part);
        return Err(Stop::Failed(format!(
            "{} did not match its checksum; the download was discarded",
            file.name
        )));
    }
    fs::rename(&part, dir.join(&file.name)).map_err(|e| io_failed("install", e))
}

// ---------------------------------------------------------------------------- store

type Notify = Arc<dyn Fn(Engine, bool) + Send + Sync>;

struct Slot {
    phase: Phase,
    control: Option<Arc<AtomicU8>>,
}

/// Per-engine download state machines over `<app_data_dir>/models/`.
pub struct ModelStore {
    root: PathBuf,
    manifest: Manifest,
    target_platform: String,
    fetch: Arc<dyn Fetch>,
    slots: Mutex<HashMap<Engine, Slot>>,
    notify: OnceLock<Notify>,
    closing: AtomicBool,
}

impl ModelStore {
    pub fn new(root: PathBuf, manifest: Manifest, fetch: Arc<dyn Fetch>) -> Arc<Self> {
        Self::new_for_platform(root, manifest, platform().to_string(), fetch)
    }

    pub fn new_for_platform(
        root: PathBuf,
        manifest: Manifest,
        target_platform: String,
        fetch: Arc<dyn Fetch>,
    ) -> Arc<Self> {
        Arc::new(Self {
            root,
            manifest,
            target_platform,
            fetch,
            slots: Mutex::new(HashMap::new()),
            notify: OnceLock::new(),
            closing: AtomicBool::new(false),
        })
    }

    pub fn on_change(&self, notify: impl Fn(Engine, bool) + Send + Sync + 'static) {
        let _ = self.notify.set(Arc::new(notify));
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn dir(&self, engine: Engine) -> PathBuf {
        self.root.join(engine.key())
    }

    pub fn models(&self, engine: Engine) -> &EngineModels {
        self.manifest.engine(engine)
    }

    fn with_slot<R>(&self, engine: Engine, f: impl FnOnce(&mut Slot) -> R) -> R {
        let mut slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        let slot = slots.entry(engine).or_insert_with(|| Slot {
            phase: scan_disk_for_engine(
                &self.dir(engine),
                &self.models(engine).files,
                Some(engine),
                &self.target_platform,
            ),
            control: None,
        });
        f(slot)
    }

    fn emit(&self, engine: Engine, transition: bool) {
        if let Some(notify) = self.notify.get() {
            notify(engine, transition);
        }
    }

    pub fn phase(&self, engine: Engine) -> Phase {
        self.with_slot(engine, |slot| slot.phase.clone())
    }

    /// Store directory when all files are ready and present on disk.
    pub fn ready_dir(&self, engine: Engine) -> Option<PathBuf> {
        let dir = self.dir(engine);
        if self.phase(engine) != Phase::Ready {
            return None;
        }
        if engine == Engine::OnnxRuntime {
            let required = onnxruntime_required_files_for(&self.target_platform);
            return (!required.is_empty() && required.iter().all(|n| dir.join(n).is_file()))
                .then_some(dir);
        }
        complete(&dir, &self.models(engine).files).then_some(dir)
    }

    /// Start (or resume, or retry) a download. When an ONNX-backed engine is started and no
    /// local ONNX Runtime override is set, automatically ensures `Engine::OnnxRuntime` too.
    pub fn start(self: &Arc<Self>, engine: Engine) {
        if self.closing.load(Ordering::SeqCst) {
            return;
        }
        if engine.requires_onnx_runtime() && env_onnx_runtime_override().is_none() {
            let ort_phase = self.phase(Engine::OnnxRuntime);
            if matches!(ort_phase, Phase::Absent | Phase::Paused { .. } | Phase::Failed { .. }) {
                self.start(Engine::OnnxRuntime);
            }
        }
        let control = self.with_slot(engine, |slot| {
            if let Some(control) = &slot.control {
                control.store(RUN, Ordering::SeqCst);
                return None;
            }
            if slot.phase == Phase::Ready {
                return None;
            }
            if !self.models(engine).offered() {
                slot.phase = Phase::Failed {
                    message: NOT_OFFERED.into(),
                    overall_received: 0,
                };
                return None;
            }
            let total = self.models(engine).total_size();
            let control = Arc::new(AtomicU8::new(RUN));
            slot.control = Some(control.clone());
            slot.phase = Phase::Downloading {
                file: self.models(engine).files[0].name.clone(),
                received: 0,
                total: 0,
                overall_received: slot.phase.overall_received(total),
            };
            Some(control)
        });
        let Some(control) = control else { return };
        self.emit(engine, true);
        let store = self.clone();
        let worker = control.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("kyaru-{}-download", engine.key()))
            .spawn(move || {
                let outcome = store.download(engine, &worker);
                store.finish(engine, &worker, outcome);
            });
        if let Err(e) = spawned {
            self.finish(
                engine,
                &control,
                Err(Stop::Failed(format!("could not start the download: {e}"))),
            );
        }
    }

    pub fn pause(&self, engine: Engine) {
        self.with_slot(engine, |slot| {
            if let Some(control) = &slot.control {
                control.store(PAUSE, Ordering::SeqCst);
            }
        });
    }

    pub fn cancel(&self, engine: Engine) -> Result<(), String> {
        if self.phase(engine) == Phase::Ready {
            return Ok(());
        }
        self.discard(engine)
    }

    pub fn delete(&self, engine: Engine) -> Result<(), String> {
        self.discard(engine)
    }

    fn discard(&self, engine: Engine) -> Result<(), String> {
        let dir = self.dir(engine);
        let result = self.with_slot(engine, |slot| {
            if let Some(control) = &slot.control {
                control.store(CANCEL, Ordering::SeqCst);
                return Ok(());
            }
            let removed = remove_dir(&dir);
            slot.phase = scan_disk_for_engine(
                &dir,
                &self.models(engine).files,
                Some(engine),
                &self.target_platform,
            );
            removed.map_err(|e| format!("could not remove {}: {e}", dir.display()))
        });
        self.emit(engine, true);
        result
    }

    pub fn shutdown(&self, wait: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        let running = || {
            let slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
            let mut any = false;
            for control in slots.values().filter_map(|s| s.control.as_ref()) {
                control.store(PAUSE, Ordering::SeqCst);
                any = true;
            }
            any
        };
        let deadline = Instant::now() + wait;
        while running() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn set_phase(&self, engine: Engine, phase: Phase, transition: bool) {
        self.with_slot(engine, |slot| slot.phase = phase);
        self.emit(engine, transition);
    }

    fn download(&self, engine: Engine, control: &AtomicU8) -> Result<(), Stop> {
        let dir = self.dir(engine);
        fs::create_dir_all(&dir)
            .map_err(|e| Stop::Failed(format!("could not create {}: {e}", dir.display())))?;
        let mut marker = read_marker(&dir);
        let mut done = 0u64;
        let mut last: Option<Instant> = None;

        if engine == Engine::OnnxRuntime {
            let packages = onnxruntime_packages_for(&self.target_platform);
            for (file, pkg) in self.models(engine).files.iter().zip(packages.iter()) {
                if marker.files.get(&file.name) == Some(&file.sha256)
                    && onnxruntime_required_files_for(&self.target_platform)
                        .iter()
                        .all(|n| dir.join(n).is_file())
                {
                    continue;
                }
                let mut progress = |event: Progress| {
                    let (phase, transition) = match event {
                        Progress::Bytes(received, total) => (
                            Phase::Downloading {
                                file: file.name.clone(),
                                received,
                                total,
                                overall_received: done + received,
                            },
                            false,
                        ),
                        Progress::Verifying => (
                            Phase::Verifying {
                                file: file.name.clone(),
                                overall_received: done,
                            },
                            true,
                        ),
                    };
                    let due = last.is_none_or(|at| at.elapsed() >= PROGRESS_INTERVAL);
                    if transition || due {
                        last = Some(Instant::now());
                        self.set_phase(engine, phase, transition);
                    }
                };
                download_file(self.fetch.as_ref(), &dir, file, control, &mut progress)?;
                let archive_path = dir.join(&file.name);
                extract_nupkg_runtime(
                    &archive_path,
                    &dir,
                    pkg.extract_dir,
                    &self.target_platform,
                    pkg.is_directml_dep,
                )
                .map_err(Stop::Failed)?;
                let _ = fs::remove_file(&archive_path);
                marker.files.insert(file.name.clone(), file.sha256.clone());
                write_marker(&dir, &marker)
                    .map_err(|e| Stop::Failed(format!("could not record {}: {e}", file.name)))?;
            }
            return Ok(());
        }

        for file in &self.models(engine).files {
            if verified_regular(&dir, file, &marker) {
                done += file.size;
                continue;
            }
            if marker.files.remove(&file.name).is_some() {
                let _ = write_marker(&dir, &marker);
            }
            let _ = fs::remove_file(dir.join(&file.name));
            if file.unpack {
                let _ = remove_dir(&file.installed(&dir));
            }
            let mut progress = |event: Progress| {
                let (phase, transition) = match event {
                    Progress::Bytes(received, total) => (
                        Phase::Downloading {
                            file: file.name.clone(),
                            received,
                            total: if file.size > 0 { file.size } else { total },
                            overall_received: done + received,
                        },
                        false,
                    ),
                    Progress::Verifying => (
                        Phase::Verifying {
                            file: file.name.clone(),
                            overall_received: done + file.size,
                        },
                        true,
                    ),
                };
                let due = last.is_none_or(|at| at.elapsed() >= PROGRESS_INTERVAL);
                if transition || due {
                    last = Some(Instant::now());
                    self.set_phase(engine, phase, transition);
                }
            };
            download_file(self.fetch.as_ref(), &dir, file, control, &mut progress)?;
            if file.unpack {
                unpack_zip(&dir, file)?;
            }
            marker.files.insert(file.name.clone(), file.sha256.clone());
            write_marker(&dir, &marker)
                .map_err(|e| Stop::Failed(format!("could not record {}: {e}", file.name)))?;
            done += file.size;
        }
        Ok(())
    }

    fn finish(self: &Arc<Self>, engine: Engine, control: &AtomicU8, outcome: Result<(), Stop>) {
        let dir = self.dir(engine);
        let files = &self.models(engine).files;
        let restart = self.with_slot(engine, |slot| {
            slot.control = None;
            let stopped = matches!(outcome, Err(Stop::Paused | Stop::Cancelled));
            slot.phase = match outcome {
                Ok(()) => Phase::Ready,
                Err(Stop::Cancelled) => match remove_dir(&dir) {
                    Ok(()) => Phase::Absent,
                    Err(e) => Phase::Failed {
                        message: format!("could not remove {}: {e}", dir.display()),
                        overall_received: 0,
                    },
                },
                Err(Stop::Paused) => {
                    match scan_disk_for_engine(&dir, files, Some(engine), &self.target_platform) {
                        Phase::Paused { overall_received } => Phase::Paused { overall_received },
                        _ => Phase::Paused {
                            overall_received: 0,
                        },
                    }
                }
                Err(Stop::Failed(message)) => Phase::Failed {
                    message,
                    overall_received: scan_disk_for_engine(
                        &dir,
                        files,
                        Some(engine),
                        &self.target_platform,
                    )
                    .overall_received(self.models(engine).total_size()),
                },
            };
            stopped && control.load(Ordering::SeqCst) == RUN
        });
        self.emit(engine, true);
        if restart {
            self.start(engine);
        }
    }

    /// Resolve the usable directory for `engine` (downloaded store first, then optional fallbacks).
    pub fn models_dir(
        &self,
        engine: Engine,
        resource_dirs: &[PathBuf],
    ) -> Result<PathBuf, String> {
        let models = self.models(engine);
        if !models.offered() {
            return Err(NOT_OFFERED.into());
        }
        let ready = self.ready_dir(engine);
        let fallbacks = model_fallbacks(engine, resource_dirs);
        if let Some((dir, _)) = resolve(ready, &fallbacks, &models.files) {
            return Ok(dir);
        }
        let phase = self.phase(engine);
        let phase = if phase == Phase::Ready {
            Phase::Absent
        } else {
            phase
        };
        Err(reason(&phase, models.total_size()).unwrap_or_default())
    }

    pub fn status(&self, engine: Engine, resource_dirs: &[PathBuf]) -> ModelStatus {
        let models = self.models(engine);
        let phase = self.phase(engine);
        let fallback = match phase {
            Phase::Absent if engine == Engine::ScreenAi => {
                super::screen_ai::browser_copy().map(|_| Source::Browser)
            }
            Phase::Absent => resolve(None, &model_fallbacks(engine, resource_dirs), &models.files)
                .map(|(_, s)| s),
            _ => None,
        };
        let phase = if phase == Phase::Ready && self.ready_dir(engine).is_none() {
            Phase::Absent
        } else {
            phase
        };
        ModelStatus::new(engine, models, &phase, fallback)
    }

    /// Synchronously download & extract `onnxruntime` if not already present (blocking).
    /// Used when an ONNX engine is invoked and the runtime hasn't been fetched yet.
    pub fn ensure_onnx_runtime_blocking(&self, resource_dirs: &[PathBuf]) -> Result<PathBuf, String> {
        if let Some(path) = resolve_onnx_runtime_library(self.root(), resource_dirs) {
            return Ok(path);
        }
        let control = AtomicU8::new(RUN);
        self.download(Engine::OnnxRuntime, &control).map_err(|stop| match stop {
            Stop::Paused => "ONNX Runtime download paused".to_string(),
            Stop::Cancelled => "ONNX Runtime download cancelled".to_string(),
            Stop::Failed(msg) => format!("ONNX Runtime download failed: {msg}"),
        })?;
        self.with_slot(Engine::OnnxRuntime, |slot| {
            slot.phase = Phase::Ready;
        });
        resolve_onnx_runtime_library(self.root(), resource_dirs)
            .ok_or_else(|| "ONNX Runtime library missing after extraction".to_string())
    }
}

fn model_fallbacks(engine: Engine, resource_dirs: &[PathBuf]) -> Vec<(Source, PathBuf)> {
    if engine == Engine::ScreenAi || engine == Engine::OnnxRuntime {
        return Vec::new();
    }
    let mut dirs = Vec::new();
    for res in resource_dirs {
        dirs.push((Source::Bundled, res.join(engine.key()).join("models")));
        dirs.push((Source::Bundled, res.join("models").join(engine.key())));
    }
    dirs.push((
        Source::Development,
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join(engine.key())
            .join("models"),
    ));
    dirs
}

// ---------------------------------------------------------------------------- ONNX Runtime resolution & lazy init

/// Checks developer/user override environment variables (`ORT_DYLIB_PATH`, `KYARU_ORT_DYLIB_PATH`,
/// `MEIKIOCR_RUNTIME_DIR`).
pub fn env_onnx_runtime_override() -> Option<PathBuf> {
    let lib_name = onnxruntime_library_name_for(platform());
    for var in ["ORT_DYLIB_PATH", "KYARU_ORT_DYLIB_PATH"] {
        if let Some(val) = std::env::var_os(var) {
            let path = PathBuf::from(val);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    if let Some(dir) = std::env::var_os("MEIKIOCR_RUNTIME_DIR") {
        let candidate = PathBuf::from(dir).join(lib_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Resolves the dynamic library path for `libonnxruntime` without downloading anything:
/// 1. `ORT_DYLIB_PATH` / `KYARU_ORT_DYLIB_PATH` / `MEIKIOCR_RUNTIME_DIR` env override
/// 2. On-demand downloaded runtime under `<models_root>/onnxruntime/<lib_name>`
/// 3. Optional bundled/development `resource_dirs` fallback
pub fn resolve_onnx_runtime_library(
    models_root: &Path,
    resource_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(env_path) = env_onnx_runtime_override() {
        return Some(env_path);
    }
    let lib_name = onnxruntime_library_name_for(platform());
    let downloaded = models_root.join(Engine::OnnxRuntime.key()).join(lib_name);
    if downloaded.is_file() {
        return Some(downloaded);
    }
    for res in resource_dirs {
        for candidate in [
            res.join("onnxruntime").join(lib_name),
            res.join("meikiocr").join("runtime").join(lib_name),
        ] {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("meikiocr")
        .join("runtime")
        .join(lib_name);
    if dev.is_file() {
        return Some(dev);
    }
    None
}

/// Lazily initializes `ort` once for the process from `library_path`.
#[cfg(not(target_os = "android"))]
pub fn initialize_onnx_runtime_from(library_path: &Path) -> Result<(), String> {
    static INITIALIZED: OnceLock<Result<(), String>> = OnceLock::new();
    INITIALIZED
        .get_or_init(|| {
            if !library_path.is_file() {
                return Err(format!(
                    "ONNX Runtime library not found at {}",
                    library_path.display()
                ));
            }
            #[cfg(target_os = "windows")]
            {
                let runtime_dir = library_path.parent().unwrap_or(library_path);
                windows_dll::prepare(runtime_dir, library_path)?;
            }
            std::panic::catch_unwind(|| ort::init_from(library_path.to_string_lossy()).commit())
                .map_err(|_| {
                    format!(
                        "Could not load ONNX Runtime or its native dependencies from {}",
                        library_path.display()
                    )
                })?
                .map_err(|e| format!("ONNX Runtime initialization failed: {e}"))?;
            if std::env::var_os("ORT_LOG").is_none() {
                if let Ok(env) = ort::environment::get_environment() {
                    env.set_log_level(ort::logging::LogLevel::Fatal);
                }
            }
            Ok(())
        })
        .clone()
}

#[cfg(target_os = "android")]
pub fn initialize_onnx_runtime_from(_library_path: &Path) -> Result<(), String> {
    Err("ONNX Runtime is not supported on Android".to_string())
}

#[cfg(target_os = "windows")]
mod windows_dll {
    use std::path::Path;
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{ERROR_BAD_EXE_FORMAT, ERROR_MOD_NOT_FOUND};
    use windows::Win32::System::LibraryLoader::{
        AddDllDirectory, LoadLibraryExW, SetDefaultDllDirectories,
        LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_USER_DIRS,
    };

    const VC_REDIST_URL: &str = if cfg!(target_arch = "aarch64") {
        "https://aka.ms/vs/17/release/vc_redist.arm64.exe"
    } else {
        "https://aka.ms/vs/17/release/vc_redist.x64.exe"
    };

    const VC_RUNTIME: &[&str] = if cfg!(target_arch = "x86_64") {
        &[
            "vcruntime140.dll",
            "vcruntime140_1.dll",
            "msvcp140.dll",
            "msvcp140_1.dll",
        ]
    } else {
        &["vcruntime140.dll", "msvcp140.dll", "msvcp140_1.dll"]
    };

    fn load(path: &HSTRING) -> windows::core::Result<()> {
        unsafe { LoadLibraryExW(path, None, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) }.map(|_| ())
    }

    pub fn prepare(runtime_dir: &Path, library: &Path) -> Result<(), String> {
        unsafe {
            SetDefaultDllDirectories(
                LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_USER_DIRS,
            )
        }
        .map_err(|e| format!("Could not enable safe DLL search: {e}"))?;
        let cookie = unsafe { AddDllDirectory(&HSTRING::from(runtime_dir)) };
        if cookie.is_null() {
            return Err(format!(
                "Could not add {} to the DLL search path: {}",
                runtime_dir.display(),
                windows::core::Error::from_thread()
            ));
        }
        let directml = runtime_dir.join("DirectML.dll");
        if directml.is_file() {
            let _ = load(&HSTRING::from(directml.as_path()));
        }
        match load(&HSTRING::from(library)) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ERROR_MOD_NOT_FOUND.to_hresult() => {
                let missing: Vec<_> = VC_RUNTIME
                    .iter()
                    .filter(|name| load(&HSTRING::from(**name)).is_err())
                    .copied()
                    .collect();
                if missing.is_empty() {
                    Err(format!(
                        "Could not load onnxruntime.dll: one of its DLL dependencies is missing ({e})."
                    ))
                } else {
                    Err(format!(
                        "Microsoft Visual C++ Redistributable is missing ({}). Install it from {VC_REDIST_URL} and restart Kyaru.",
                        missing.join(", ")
                    ))
                }
            }
            Err(e) if e.code() == ERROR_BAD_EXE_FORMAT.to_hresult() => {
                Err("onnxruntime.dll was built for a different CPU architecture.".into())
            }
            Err(e) => Err(format!("Could not load onnxruntime.dll: {e}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::Cursor;

    fn sha256_bytes(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        h.finalize().iter().map(|b| format!("{b:02x}")).collect()
    }

    struct FakeFetch {
        blobs: HashMap<String, Vec<u8>>,
        chunk_limit: Option<usize>,
        support_range: bool,
    }

    struct ChunkedReader {
        data: Vec<u8>,
        pos: usize,
        limit: Option<usize>,
    }

    impl Read for ChunkedReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let max_take = self
                .limit
                .map(|l| l.min(buf.len()))
                .unwrap_or(buf.len())
                .min(self.data.len() - self.pos);
            buf[..max_take].copy_from_slice(&self.data[self.pos..self.pos + max_take]);
            self.pos += max_take;
            Ok(max_take)
        }
    }

    impl Fetch for FakeFetch {
        fn open(&self, url: &str, offset: u64) -> Result<Opened, String> {
            let Some(blob) = self.blobs.get(url) else {
                return Err(format!("404 for {url}"));
            };
            let len = blob.len() as u64;
            if offset > 0 && offset >= len {
                return Ok(Opened::RangeNotSatisfiable);
            }
            if offset > 0 && self.support_range {
                let slice = blob[offset as usize..].to_vec();
                Ok(Opened::Body(Body {
                    partial: true,
                    length: Some(slice.len() as u64),
                    reader: Box::new(ChunkedReader {
                        data: slice,
                        pos: 0,
                        limit: self.chunk_limit,
                    }),
                }))
            } else {
                Ok(Opened::Body(Body {
                    partial: false,
                    length: Some(len),
                    reader: Box::new(ChunkedReader {
                        data: blob.clone(),
                        pos: 0,
                        limit: self.chunk_limit,
                    }),
                }))
            }
        }
    }

    #[test]
    fn compiled_manifest_parses_all_engines_and_rejects_bad_manifests() {
        for plat in [
            "linux-amd64",
            "linux-arm64",
            "mac-arm64",
            "mac-amd64",
            "windows-amd64",
            "windows-arm64",
        ] {
            let parsed = Manifest::parse_for(MANIFEST_JSON, plat).expect("manifest parses");
            assert!(parsed.engine(Engine::Meiki).offered());
            assert!(parsed.engine(Engine::PpOcr).offered());
            assert!(parsed.engine(Engine::Manga).offered());
            assert!(parsed.engine(Engine::Vocr).offered());
            assert!(parsed.engine(Engine::OnnxRuntime).offered());
            if plat == "linux-arm64" {
                assert!(!parsed.engine(Engine::ScreenAi).offered());
            } else {
                assert!(parsed.engine(Engine::ScreenAi).offered());
            }
        }

        // Reject path traversal & non-HTTPS URLs & invalid SHA-256
        let bad = MANIFEST_JSON.replace(
            "meiki.text.detect.v0.1.960x544.onnx",
            "../escape.onnx",
        );
        assert!(Manifest::parse_for(&bad, "linux-amd64").is_err());

        let bad_http = MANIFEST_JSON.replace("https://huggingface.co/", "http://huggingface.co/");
        assert!(Manifest::parse_for(&bad_http, "linux-amd64").is_err());
    }

    #[test]
    fn atomic_part_download_pause_resume_cancel_and_sha256_verification() {
        let tmp = tempfile::tempdir().unwrap();
        let payload: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
        let file = ModelFile {
            name: "test.onnx".into(),
            repository: "test/repo".into(),
            revision: "rev1".into(),
            url: "https://example.invalid/test.onnx".into(),
            sha256: sha256_bytes(&payload),
            size: payload.len() as u64,
            platforms: vec![],
            unpack: false,
        };

        let mut blobs = HashMap::new();
        blobs.insert(file.url.clone(), payload.clone());
        let fetch = FakeFetch {
            blobs,
            chunk_limit: Some(128),
            support_range: true,
        };

        // 1. Pause mid-download: leaves `.part`, does not create final file
        let control = AtomicU8::new(RUN);
        let mut seen_bytes = 0u64;
        let stop = download_file(&fetch, tmp.path(), &file, &control, &mut |p| {
            if let Progress::Bytes(n, _) = p {
                seen_bytes = n;
                if n >= 256 {
                    control.store(PAUSE, Ordering::SeqCst);
                }
            }
        });
        assert_eq!(stop, Err(Stop::Paused));
        assert!(seen_bytes >= 256);
        assert!(part_path(tmp.path(), &file.name).is_file());
        assert!(!tmp.path().join(&file.name).exists());

        // 2. Resume from `.part` and complete atomically
        control.store(RUN, Ordering::SeqCst);
        let mut saw_verify = false;
        download_file(&fetch, tmp.path(), &file, &control, &mut |p| {
            if matches!(p, Progress::Verifying) {
                saw_verify = true;
            }
        })
        .expect("resume succeeds");
        assert!(saw_verify);
        assert!(tmp.path().join(&file.name).is_file());
        assert!(!part_path(tmp.path(), &file.name).exists());
        assert_eq!(fs::read(tmp.path().join(&file.name)).unwrap(), payload);

        // 3. Corrupted checksum discards `.part` and never writes final file
        let bad_dir = tempfile::tempdir().unwrap();
        let bad_file = ModelFile {
            sha256: "0".repeat(64),
            ..file.clone()
        };
        let err = download_file(&fetch, bad_dir.path(), &bad_file, &control, &mut |_| {})
            .expect_err("bad sha must fail");
        assert!(matches!(err, Stop::Failed(msg) if msg.contains("checksum")));
        assert!(!part_path(bad_dir.path(), &bad_file.name).exists());
        assert!(!bad_dir.path().join(&bad_file.name).exists());

        // 4. Cancel stops cleanly
        let cancel_dir = tempfile::tempdir().unwrap();
        let cancel_ctl = AtomicU8::new(CANCEL);
        let stop = download_file(&fetch, cancel_dir.path(), &file, &cancel_ctl, &mut |_| {});
        assert_eq!(stop, Err(Stop::Cancelled));
    }

    #[test]
    fn extracts_nupkg_runtime_for_linux_and_windows_from_fixture_zip() {
        // Build a synthetic Linux NuGet .nupkg ZIP in memory
        let tmp = tempfile::tempdir().unwrap();
        let nupkg_path = tmp.path().join("Microsoft.ML.OnnxRuntime.1.22.0.nupkg");
        {
            let file = File::create(&nupkg_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("runtimes/linux-x64/native/libonnxruntime.so", opts)
                .unwrap();
            zw.write_all(b"ELF-FAKE-ORT").unwrap();
            zw.start_file("runtimes/linux-x64/native/libonnxruntime_providers_shared.so", opts)
                .unwrap();
            zw.write_all(b"ELF-FAKE-PROV").unwrap();
            zw.start_file("runtimes/osx-arm64/native/libonnxruntime.dylib", opts)
                .unwrap();
            zw.write_all(b"MACHO-IGNORED").unwrap();
            zw.finish().unwrap();
        }

        let dest = tmp.path().join("onnxruntime");
        let extracted = extract_nupkg_runtime(
            &nupkg_path,
            &dest,
            "runtimes/linux-x64/native",
            "linux-amd64",
            false,
        )
        .expect("linux nupkg extraction succeeds");
        assert!(extracted.len() >= 4);
        assert_eq!(fs::read(dest.join("libonnxruntime.so")).unwrap(), b"ELF-FAKE-ORT");
        assert_eq!(fs::read(dest.join("libonnxruntime.so.1")).unwrap(), b"ELF-FAKE-ORT");
        assert_eq!(
            fs::read(dest.join("libonnxruntime.so.1.22.0")).unwrap(),
            b"ELF-FAKE-ORT"
        );
        assert_eq!(
            fs::read(dest.join("libonnxruntime_providers_shared.so")).unwrap(),
            b"ELF-FAKE-PROV"
        );
        assert!(!dest.join("libonnxruntime.dylib").exists());

        // Also test Windows DirectML .nupkg extraction
        let dml_nupkg = tmp.path().join("Microsoft.AI.DirectML.1.15.4.nupkg");
        {
            let mut buf = Cursor::new(Vec::new());
            {
                let mut zw = zip::ZipWriter::new(&mut buf);
                let opts = zip::write::SimpleFileOptions::default();
                zw.start_file("bin/x64-win/DirectML.dll", opts).unwrap();
                zw.write_all(b"MZ-FAKE-DML").unwrap();
                zw.finish().unwrap();
            }
            fs::write(&dml_nupkg, buf.into_inner()).unwrap();
        }
        let win_dest = tmp.path().join("onnxruntime-win");
        extract_nupkg_runtime(&dml_nupkg, &win_dest, "bin/x64-win", "windows-amd64", true)
            .expect("windows DirectML extraction succeeds");
        assert_eq!(fs::read(win_dest.join("DirectML.dll")).unwrap(), b"MZ-FAKE-DML");
    }
}
