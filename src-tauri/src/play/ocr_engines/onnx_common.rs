//! Shared pure-Rust ONNX inference utilities (`tract-onnx`, desktop-only)
//! for local OCR models (`VOCR6`, `MeikiOCR`, `PaddleOCR`).

#![allow(dead_code)]

#[cfg(not(target_os = "android"))]
use std::collections::HashMap;
#[cfg(not(target_os = "android"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(not(target_os = "android"))]
use tract_onnx::prelude::*;

#[cfg(not(target_os = "android"))]
pub type OnnxPlan = Arc<TypedRunnableModel>;

#[cfg(not(target_os = "android"))]
type PlanCacheMap = HashMap<(PathBuf, Vec<usize>), OnnxPlan>;

#[cfg(not(target_os = "android"))]
fn plan_cache() -> &'static Mutex<PlanCacheMap> {
    static CACHE: OnceLock<Mutex<PlanCacheMap>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Loads and caches an ONNX model optimized for a fixed NCHW input shape.
#[cfg(not(target_os = "android"))]
pub fn load_cached_onnx_plan(path: &Path, input_shape: &[usize]) -> Result<OnnxPlan, String> {
    let key = (path.to_path_buf(), input_shape.to_vec());
    if let Ok(guard) = plan_cache().lock() {
        if let Some(plan) = guard.get(&key) {
            return Ok(Arc::clone(plan));
        }
    }
    let shape_i64: Vec<i64> = input_shape.iter().map(|&d| d as i64).collect();
    let model = tract_onnx::onnx()
        .model_for_path(path)
        .map_err(|e| format!("Failed loading ONNX model {}: {e}", path.display()))?
        .with_input_fact(0, f32::fact(&shape_i64).into())
        .map_err(|e| format!("Failed setting ONNX input shape: {e}"))?
        .into_optimized()
        .map_err(|e| format!("Failed optimizing ONNX model: {e}"))?
        .into_runnable()
        .map_err(|e| format!("Failed compiling ONNX runnable: {e}"))?;
    if let Ok(mut guard) = plan_cache().lock() {
        if guard.len() >= 8 {
            guard.clear();
        }
        guard.insert(key, Arc::clone(&model));
    }
    Ok(model)
}

/// Bilinear-resizes an RGBA8 buffer to `(dst_w, dst_h)` and converts it to
/// planar NCHW `f32` (`[1, 3, dst_h, dst_w]`) normalized with `(v/255 - mean) / std`.
#[allow(clippy::too_many_arguments)]
pub fn rgba_to_nchw_f32(
    rgba: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    mean: [f32; 3],
    std: [f32; 3],
    bgr: bool,
) -> Vec<f32> {
    let plane = (dst_w as usize) * (dst_h as usize);
    let mut out = vec![0.0f32; 3 * plane];
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return out;
    }
    let sx_scale = src_w as f32 / dst_w as f32;
    let sy_scale = src_h as f32 / dst_h as f32;
    for y in 0..dst_h {
        let sy = (((y as f32 + 0.5) * sy_scale) - 0.5)
            .clamp(0.0, (src_h.saturating_sub(1)) as f32) as u32;
        for x in 0..dst_w {
            let sx = (((x as f32 + 0.5) * sx_scale) - 0.5)
                .clamp(0.0, (src_w.saturating_sub(1)) as f32) as u32;
            let idx = ((sy * src_w + sx) as usize) * 4;
            let (r, g, b) = if idx + 2 < rgba.len() {
                (
                    f32::from(rgba[idx]) / 255.0,
                    f32::from(rgba[idx + 1]) / 255.0,
                    f32::from(rgba[idx + 2]) / 255.0,
                )
            } else {
                (0.0, 0.0, 0.0)
            };
            let chans = if bgr { [b, g, r] } else { [r, g, b] };
            let dst_idx = (y as usize) * (dst_w as usize) + (x as usize);
            for c in 0..3 {
                out[c * plane + dst_idx] = (chans[c] - mean[c]) / std[c];
            }
        }
    }
    out
}

/// CTC greedy decoder: collapses consecutive duplicate token IDs and skips blank (index 0).
pub fn ctc_greedy_decode(
    logits: &[f32],
    time_steps: usize,
    vocab_size: usize,
    charset: &[String],
) -> (String, f32) {
    if time_steps == 0 || vocab_size == 0 || logits.len() < time_steps * vocab_size {
        return (String::new(), 0.0);
    }
    let mut out = String::new();
    let mut prev_idx: usize = 0;
    let mut conf_sum = 0.0f32;
    let mut conf_count = 0usize;

    for t in 0..time_steps {
        let row = &logits[t * vocab_size..(t + 1) * vocab_size];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        for (i, &v) in row.iter().enumerate() {
            if v > best_val {
                best_val = v;
                best_idx = i;
            }
        }
        if best_idx != 0 && best_idx != prev_idx {
            if let Some(ch) = charset.get(best_idx - 1) {
                out.push_str(ch);
                conf_sum += best_val.clamp(0.0, 1.0);
                conf_count += 1;
            }
        }
        prev_idx = best_idx;
    }

    let avg_conf = if conf_count > 0 {
        (conf_sum / conf_count as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (out, avg_conf)
}

/// Connected-component bounding box extractor for DBNet / text-detector probability maps.
/// Returns `[x, y, width, height]` boxes in original frame pixel coordinates.
pub fn extract_db_boxes(
    prob_map: &[f32],
    map_w: usize,
    map_h: usize,
    frame_w: f64,
    frame_h: f64,
    threshold: f32,
) -> Vec<[f64; 4]> {
    if map_w == 0 || map_h == 0 || prob_map.len() < map_w * map_h {
        return Vec::new();
    }
    let mut visited = vec![false; map_w * map_h];
    let mut boxes = Vec::new();
    let scale_x = frame_w / map_w as f64;
    let scale_y = frame_h / map_h as f64;

    for y in 0..map_h {
        for x in 0..map_w {
            let start = y * map_w + x;
            if visited[start] || prob_map[start] < threshold {
                continue;
            }
            let mut stack = vec![(x, y)];
            visited[start] = true;
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (x, x, y, y);
            let mut pixels = 0usize;

            while let Some((cx, cy)) = stack.pop() {
                pixels += 1;
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);

                let neighbors = [
                    (cx.wrapping_sub(1), cy),
                    (cx + 1, cy),
                    (cx, cy.wrapping_sub(1)),
                    (cx, cy + 1),
                ];
                for (nx, ny) in neighbors {
                    if nx < map_w && ny < map_h {
                        let idx = ny * map_w + nx;
                        if !visited[idx] && prob_map[idx] >= threshold {
                            visited[idx] = true;
                            stack.push((nx, ny));
                        }
                    }
                }
            }

            if pixels < 6 {
                continue;
            }
            // Slight unclip padding around detected text core (standard DBNet expansion).
            let pad_x = ((max_x - min_x + 1) as f64 * 0.08).max(2.0);
            let pad_y = ((max_y - min_y + 1) as f64 * 0.25).max(2.0);
            let bx = ((min_x as f64 - pad_x) * scale_x).clamp(0.0, frame_w);
            let by = ((min_y as f64 - pad_y) * scale_y).clamp(0.0, frame_h);
            let bx1 = (((max_x + 1) as f64 + pad_x) * scale_x).clamp(0.0, frame_w);
            let by1 = (((max_y + 1) as f64 + pad_y) * scale_y).clamp(0.0, frame_h);
            let bw = (bx1 - bx).max(1.0);
            let bh = (by1 - by).max(1.0);
            if bw >= 8.0 && bh >= 8.0 {
                boxes.push([bx, by, bw, bh]);
            }
        }
    }

    boxes.sort_by(|a, b| {
        a[1].partial_cmp(&b[1])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a[0].partial_cmp(&b[0]).unwrap_or(std::cmp::Ordering::Equal))
    });
    boxes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ctc_greedy_decode_collapses_repeats_and_skips_blanks() {
        let charset = vec!["あ".to_string(), "い".to_string(), "う".to_string()];
        // vocab_size = 4 (0=blank, 1=あ, 2=い, 3=う)
        // Sequence: [1, 1, 0, 2, 3, 3] -> "あいう"
        let logits = vec![
            0.0, 0.9, 0.0, 0.0, // あ
            0.0, 0.8, 0.0, 0.0, // repeat あ -> collapse
            0.9, 0.0, 0.0, 0.0, // blank
            0.0, 0.0, 0.95, 0.0, // い
            0.0, 0.0, 0.0, 0.85, // う
            0.0, 0.0, 0.0, 0.80, // repeat う -> collapse
        ];
        let (text, conf) = ctc_greedy_decode(&logits, 6, 4, &charset);
        assert_eq!(text, "あいう");
        assert!(conf > 0.8);
    }

    #[test]
    fn extract_db_boxes_finds_connected_text_components() {
        let mut prob = vec![0.0f32; 20 * 10];
        for y in 2..5 {
            for x in 3..12 {
                prob[y * 20 + x] = 0.9;
            }
        }
        let boxes = extract_db_boxes(&prob, 20, 10, 200.0, 100.0, 0.3);
        assert_eq!(boxes.len(), 1);
        assert!(boxes[0][2] > 70.0);
        assert!(boxes[0][3] > 20.0);
    }
}
