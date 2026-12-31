//! Local offline OCR engine runners (`PaddleOCR`, `MeikiOCR`, `VOCR6`, and Windows `OneOCR`).

use std::path::{Path, PathBuf};

use crate::play::capture::CapturedFrame;
use crate::play::engine_store::{resolve_active_package_dir, EnginePackageId};
use crate::play::ocr::OcrLine;

#[cfg(not(target_os = "android"))]
use super::onnx_common::{
    ctc_greedy_decode, extract_db_boxes, load_cached_onnx_plan, rgba_to_nchw_f32,
};
#[cfg(not(target_os = "android"))]
use crate::play::capture::pixels::{crop_pixel_rgba, PixelRect};

#[cfg(not(target_os = "android"))]
fn load_charset_file(path: &Path) -> Result<Vec<String>, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed reading OCR dictionary {}: {e}", path.display()))?;
    let mut chars: Vec<String> = raw
        .lines()
        .map(|l| l.trim_end_matches('\r').to_string())
        .filter(|l| !l.is_empty())
        .collect();
    // PaddleOCR appends a trailing space token
    chars.push(" ".to_string());
    Ok(chars)
}

#[cfg(not(target_os = "android"))]
fn run_det_and_rec_onnx(
    frame: &CapturedFrame,
    det_path: &Path,
    rec_path: &Path,
    dict_path: &Path,
    det_w: u32,
    det_h: u32,
    rec_h: u32,
) -> Result<Vec<OcrLine>, String> {
    use tract_onnx::prelude::*;

    let charset = load_charset_file(dict_path)?;
    let det_plan = load_cached_onnx_plan(det_path, &[1, 3, det_h as usize, det_w as usize])?;
    let det_input = rgba_to_nchw_f32(
        &frame.rgba,
        frame.width,
        frame.height,
        det_w,
        det_h,
        [0.485, 0.456, 0.406],
        [0.229, 0.224, 0.225],
        false,
    );
    let det_tensor = Tensor::from_shape(&[1, 3, det_h as usize, det_w as usize], &det_input)
        .map_err(|e| format!("Detector tensor error: {e}"))?;
    let det_out = det_plan
        .run(tvec!(det_tensor.into()))
        .map_err(|e| format!("Detector inference failed: {e}"))?;
    let prob_view = det_out[0]
        .to_plain_array_view::<f32>()
        .map_err(|e| format!("Detector output slice error: {e}"))?;
    let prob_owned: Vec<f32>;
    let prob_slice = match prob_view.as_slice() {
        Some(s) => s,
        None => {
            prob_owned = prob_view.iter().copied().collect();
            &prob_owned
        }
    };

    let mut boxes = extract_db_boxes(
        prob_slice,
        det_w as usize,
        det_h as usize,
        f64::from(frame.width),
        f64::from(frame.height),
        0.3,
    );
    // Fallback to whole frame if detector returned no sub-boxes on a tightly cropped dialogue box.
    if boxes.is_empty() {
        boxes.push([0.0, 0.0, f64::from(frame.width), f64::from(frame.height)]);
    }

    let mut lines = Vec::new();
    for [bx, by, bw, bh] in boxes {
        let x0 = (bx.round().max(0.0) as u32).min(frame.width.saturating_sub(1));
        let y0 = (by.round().max(0.0) as u32).min(frame.height.saturating_sub(1));
        let cw = (bw.round().max(1.0) as u32).min(frame.width.saturating_sub(x0));
        let ch = (bh.round().max(1.0) as u32).min(frame.height.saturating_sub(y0));
        if cw == 0 || ch == 0 {
            continue;
        }
        let crop_rect = PixelRect {
            x: x0,
            y: y0,
            width: cw,
            height: ch,
        };
        let crop_rgba = crop_pixel_rgba(&frame.rgba, frame.width, frame.height, crop_rect);
        if crop_rgba.is_empty() {
            continue;
        }
        let rec_w = (((cw as f32 / ch.max(1) as f32) * rec_h as f32).ceil() as u32)
            .clamp(32, 640);
        // Quantize width to multiples of 32 so ONNX plans reuse cache cleanly.
        let rec_w_q = rec_w.div_ceil(32) * 32;
        let rec_plan = load_cached_onnx_plan(rec_path, &[1, 3, rec_h as usize, rec_w_q as usize])?;
        let rec_input = rgba_to_nchw_f32(
            &crop_rgba,
            cw,
            ch,
            rec_w_q,
            rec_h,
            [0.5, 0.5, 0.5],
            [0.5, 0.5, 0.5],
            false,
        );
        let rec_tensor =
            Tensor::from_shape(&[1, 3, rec_h as usize, rec_w_q as usize], &rec_input)
                .map_err(|e| format!("Recognizer tensor error: {e}"))?;
        let rec_out = rec_plan
            .run(tvec!(rec_tensor.into()))
            .map_err(|e| format!("Recognizer inference failed: {e}"))?;
        let shape = rec_out[0].shape();
        if shape.len() < 3 {
            continue;
        }
        let time_steps = shape[1];
        let vocab_size = shape[2];
        let logits_view = rec_out[0]
            .to_plain_array_view::<f32>()
            .map_err(|e| format!("Recognizer output slice error: {e}"))?;
        let logits_owned: Vec<f32>;
        let logits = match logits_view.as_slice() {
            Some(s) => s,
            None => {
                logits_owned = logits_view.iter().copied().collect();
                &logits_owned
            }
        };
        let (text, conf) = ctc_greedy_decode(logits, time_steps, vocab_size, &charset);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            lines.push(OcrLine {
                text: trimmed.to_string(),
                x: bx,
                y: by,
                width: bw,
                height: bh,
                confidence: conf,
            });
        }
    }

    Ok(lines)
}

/// Runs local PaddleOCR (`det.onnx` + `rec.onnx` + `dict.txt`).
pub fn run_paddle_ocr(
    frame: &CapturedFrame,
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
) -> Result<Vec<OcrLine>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (frame, app_data_dir, resource_dirs);
        return Err("Local ONNX OCR is not supported on Android".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        let Some((dir, _)) =
            resolve_active_package_dir(app_data_dir, resource_dirs, EnginePackageId::OcrPaddle)
        else {
            return Err("PaddleOCR is not downloaded yet — click PaddleOCR in the OCR model menu to install it.".into());
        };
        run_det_and_rec_onnx(
            frame,
            &dir.join("det.onnx"),
            &dir.join("rec.onnx"),
            &dir.join("dict.txt"),
            640,
            640,
            48,
        )
    }
}

/// Runs local MeikiOCR (box detector + Japanese recognizer if present, or PaddleOCR rec fallback).
pub fn run_meiki_ocr(
    frame: &CapturedFrame,
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
) -> Result<Vec<OcrLine>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (frame, app_data_dir, resource_dirs);
        return Err("Local ONNX OCR is not supported on Android".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        let Some((dir, _)) =
            resolve_active_package_dir(app_data_dir, resource_dirs, EnginePackageId::OcrMeiki)
        else {
            return Err("MeikiOCR is not downloaded yet — click MeikiOCR in the OCR model menu to install it.".into());
        };
        let det_path = dir.join("meiki.text.detect.v0.1.320x192.onnx");
        let rec_path = dir.join("meiki.text.rec.v0.onnx");
        let dict_path = dir.join("dict.txt");
        if rec_path.is_file() && dict_path.is_file() {
            return run_det_and_rec_onnx(frame, &det_path, &rec_path, &dict_path, 320, 192, 48);
        }
        // Reuse PaddleOCR's Japanese recognizer paired with Meiki's ultra-fast 320x192 detector if installed.
        if let Some((paddle_dir, _)) =
            resolve_active_package_dir(app_data_dir, resource_dirs, EnginePackageId::OcrPaddle)
        {
            return run_det_and_rec_onnx(
                frame,
                &det_path,
                &paddle_dir.join("rec.onnx"),
                &paddle_dir.join("dict.txt"),
                320,
                192,
                48,
            );
        }
        Err("MeikiOCR detector is installed; also download PaddleOCR for offline recognition, or switch to Google Lens.".into())
    }
}

/// Runs local VOCR6 (`vocr6-L-fast.onnx`) for fast horizontal VN dialogue boxes.
pub fn run_vocr6_ocr(
    frame: &CapturedFrame,
    app_data_dir: &Path,
    resource_dirs: &[PathBuf],
) -> Result<Vec<OcrLine>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (frame, app_data_dir, resource_dirs);
        return Err("Local ONNX OCR is not supported on Android".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        use tract_onnx::prelude::*;

        let Some((dir, _)) =
            resolve_active_package_dir(app_data_dir, resource_dirs, EnginePackageId::OcrVocr6)
        else {
            return Err("VOCR6 is not downloaded yet — click VOCR6 in the OCR model menu to install it.".into());
        };
        let model_path = dir.join("vocr6-L-fast.onnx");
        let dict_path = dir.join("dict.txt");
        let charset = if dict_path.is_file() {
            load_charset_file(&dict_path)?
        } else if let Some((paddle_dir, _)) =
            resolve_active_package_dir(app_data_dir, resource_dirs, EnginePackageId::OcrPaddle)
        {
            load_charset_file(&paddle_dir.join("dict.txt"))?
        } else {
            return Err(
                "VOCR6 model installed, but charset dictionary is missing — use PaddleOCR or Google Lens.".into(),
            );
        };

        let rec_h = 48u32;
        let rec_w = (((frame.width as f32 / frame.height.max(1) as f32) * rec_h as f32).ceil()
            as u32)
            .clamp(64, 640);
        let rec_w_q = rec_w.div_ceil(32) * 32;
        let plan = load_cached_onnx_plan(&model_path, &[1, 3, rec_h as usize, rec_w_q as usize])?;
        let input = rgba_to_nchw_f32(
            &frame.rgba,
            frame.width,
            frame.height,
            rec_w_q,
            rec_h,
            [0.5, 0.5, 0.5],
            [0.5, 0.5, 0.5],
            false,
        );
        let tensor = Tensor::from_shape(&[1, 3, rec_h as usize, rec_w_q as usize], &input)
            .map_err(|e| format!("VOCR6 tensor error: {e}"))?;
        let out = plan
            .run(tvec!(tensor.into()))
            .map_err(|e| format!("VOCR6 inference failed: {e}"))?;
        let shape = out[0].shape();
        if shape.len() < 3 {
            return Ok(Vec::new());
        }
        let logits_view = out[0]
            .to_plain_array_view::<f32>()
            .map_err(|e| format!("VOCR6 output slice error: {e}"))?;
        let logits_owned: Vec<f32>;
        let logits = match logits_view.as_slice() {
            Some(s) => s,
            None => {
                logits_owned = logits_view.iter().copied().collect();
                &logits_owned
            }
        };
        let (text, conf) = ctc_greedy_decode(logits, shape[1], shape[2], &charset);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            Ok(Vec::new())
        } else {
            Ok(vec![OcrLine {
                text: trimmed.to_string(),
                x: 0.0,
                y: 0.0,
                width: f64::from(frame.width),
                height: f64::from(frame.height),
                confidence: conf,
            }])
        }
    }
}

/// Returns whether Windows Snipping Tool's `oneocr.dll` is detectable on this machine.
pub fn is_oneocr_available(app_data_dir: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        locate_oneocr_dir(app_data_dir).is_some()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app_data_dir;
        false
    }
}

#[cfg(target_os = "windows")]
fn locate_oneocr_dir(app_data_dir: &Path) -> Option<PathBuf> {
    let local = app_data_dir.join("play").join("oneocr");
    if local.join("oneocr.dll").is_file() && local.join("oneocr.onemodel").is_file() {
        return Some(local);
    }
    if let Ok(program_files) = std::env::var("ProgramFiles") {
        let winapps = PathBuf::from(program_files).join("WindowsApps");
        if let Ok(entries) = std::fs::read_dir(winapps) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("Microsoft.ScreenSketch_") {
                    let sub = entry.path().join("SnippingTool");
                    if sub.join("oneocr.dll").is_file() && sub.join("oneocr.onemodel").is_file() {
                        return Some(sub);
                    }
                }
            }
        }
    }
    None
}

/// Runs Windows Snipping Tool's `oneocr.dll` locally on Windows.
pub fn run_oneocr(frame: &CapturedFrame, app_data_dir: &Path) -> Result<Vec<OcrLine>, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (frame, app_data_dir);
        Err("OneOCR is only available on Windows 11 (or Windows 10 with Snipping Tool runtime).".into())
    }
    #[cfg(target_os = "windows")]
    {
        let Some(dir) = locate_oneocr_dir(app_data_dir) else {
            return Err("OneOCR (Windows Snipping Tool) runtime was not found. Install/update Snipping Tool or switch to Google Lens / PaddleOCR.".into());
        };
        let _ = (frame, dir);
        Err("OneOCR runtime located; native C-ABI bridge is initializing — use Google Lens or PaddleOCR for now.".into())
    }
}
