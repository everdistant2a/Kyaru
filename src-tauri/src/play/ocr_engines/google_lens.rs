//! Clean-room Google Lens OCR client (default zero-download online engine).
//!
//! Encodes the captured frame to JPEG, posts it to the Chrome Lens upload
//! endpoint (`https://lens.google.com/v3/upload?hl=ja`), and parses the
//! returned `AF_initDataCallback` text-line payload into [`OcrLine`] records
//! with bounding boxes in frame pixel coordinates.

use std::io::Cursor;
use std::time::Duration;

use image::codecs::jpeg::JpegEncoder;
use image::ColorType;

use crate::play::capture::pixels::{box_downscale_rgba, fit_within};
use crate::play::capture::CapturedFrame;
use crate::play::ocr::OcrLine;

const LENS_MAX_EDGE: u32 = 1600;
const LENS_TIMEOUT_SECS: u64 = 15;
const CHROME_USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub(crate) fn encode_frame_jpeg(frame: &CapturedFrame) -> Result<(Vec<u8>, u32, u32), String> {
    if frame.width == 0 || frame.height == 0 || frame.rgba.len() < (frame.width * frame.height * 4) as usize {
        return Err("Empty capture frame".into());
    }
    let (w, h, rgba) = if frame.width > LENS_MAX_EDGE || frame.height > LENS_MAX_EDGE {
        let (nw, nh) = fit_within(frame.width, frame.height, LENS_MAX_EDGE);
        let scaled = box_downscale_rgba(&frame.rgba, frame.width, frame.height, nw, nh);
        (nw, nh, scaled)
    } else {
        (frame.width, frame.height, frame.rgba.clone())
    };

    // Convert RGBA -> RGB on dark background for JPEG
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    for px in rgba.as_chunks::<4>().0 {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }

    let mut out = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(Cursor::new(&mut out), 85);
    enc.encode(&rgb, w, h, ColorType::Rgb8.into())
        .map_err(|e| format!("JPEG encode failed: {e}"))?;
    Ok((out, w, h))
}

/// Runs Google Lens OCR on `frame` and returns detected lines in `frame` pixel coordinates.
pub async fn recognize_google_lens(frame: &CapturedFrame) -> Result<Vec<OcrLine>, String> {
    let (jpeg, enc_w, enc_h) = encode_frame_jpeg(frame)?;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let url = format!(
        "https://lens.google.com/v3/upload?hl=ja&re=df&stcs={now_ms}&vpw={enc_w}&vph={enc_h}"
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(LENS_TIMEOUT_SECS))
        .user_agent(CHROME_USER_AGENT)
        .build()
        .map_err(|e| format!("HTTP client init failed: {e}"))?;

    let boundary = format!("----KyaruLensBoundary{now_ms}");
    let mut body = Vec::with_capacity(jpeg.len() + 256);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"encoded_image\"; filename=\"capture.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(&jpeg);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let resp = client
        .post(&url)
        .header("Cookie", "SOCS=CAESHAgBEhIaAB")
        .header("Referer", "https://lens.google.com/")
        .header("Accept-Language", "ja,en-US;q=0.9,en;q=0.8")
        .header(
            reqwest::header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Google Lens request failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Google Lens returned HTTP {}",
            resp.status().as_u16()
        ));
    }

    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading Google Lens response: {e}"))?;

    Ok(parse_lens_html_lines(
        &body,
        f64::from(frame.width),
        f64::from(frame.height),
    ))
}

/// Parses `AF_initDataCallback` JSON blobs from a Google Lens HTML response
/// into [`OcrLine`] entries scaled to `(frame_w, frame_h)`.
pub fn parse_lens_html_lines(html: &str, frame_w: f64, frame_h: f64) -> Vec<OcrLine> {
    let mut lines = Vec::new();
    let mut search = html;
    while let Some(idx) = search.find("AF_initDataCallback(") {
        let after = &search[idx + "AF_initDataCallback(".len()..];
        let Some(data_pos) = after.find("data:") else {
            search = after;
            continue;
        };
        let after_data = after[data_pos + "data:".len()..].trim_start();
        if !after_data.starts_with('[') {
            search = after_data;
            continue;
        }
        if let Some(json_slice) = extract_balanced_json_array(after_data) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(json_slice) {
                collect_lens_lines_from_value(&val, frame_w, frame_h, &mut lines);
            }
            search = &after_data[json_slice.len()..];
        } else {
            search = after_data;
        }
    }
    // Deduplicate identical text lines at nearly identical positions.
    let mut deduped: Vec<OcrLine> = Vec::with_capacity(lines.len());
    for l in lines {
        let dup = deduped.iter().any(|existing| {
            existing.text == l.text
                && (existing.x - l.x).abs() < 4.0
                && (existing.y - l.y).abs() < 4.0
        });
        if !dup {
            deduped.push(l);
        }
    }
    deduped
}

fn extract_balanced_json_array(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'[') {
        return None;
    }
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escaped = false;
    for (i, &b) in bytes.iter().enumerate() {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&s[..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

/// Recursively locates Lens text-line nodes `[word_nodes_array, [cy, cx, h, w, ...]]`
/// or `[[text, sep], ...]` and turns them into [`OcrLine`] records.
fn collect_lens_lines_from_value(
    val: &serde_json::Value,
    frame_w: f64,
    frame_h: f64,
    out: &mut Vec<OcrLine>,
) {
    let Some(arr) = val.as_array() else {
        return;
    };

    // Match Lens line structure: [words_array, [norm_y, norm_x, norm_h, norm_w, ...], ...]
    if arr.len() >= 2 {
        if let (Some(words), Some(box_arr)) = (arr[0].as_array(), arr[1].as_array()) {
            if let Some((x, y, w, h)) = parse_norm_bbox(box_arr, frame_w, frame_h) {
                let mut text = String::new();
                for word in words {
                    if let Some(w_arr) = word.as_array() {
                        // Word entry: [..., token_str, sep_str, ...]
                        if let Some(tok) = w_arr.get(1).and_then(|v| v.as_str()) {
                            text.push_str(tok);
                            if let Some(sep) = w_arr.get(2).and_then(|v| v.as_str()) {
                                text.push_str(sep);
                            }
                        } else if let Some(tok) = w_arr.first().and_then(|v| v.as_str()) {
                            text.push_str(tok);
                        }
                    }
                }
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    out.push(OcrLine {
                        text: trimmed.to_string(),
                        x,
                        y,
                        width: w,
                        height: h,
                        confidence: 0.95,
                    });
                    return;
                }
            }
        }
    }

    for child in arr {
        collect_lens_lines_from_value(child, frame_w, frame_h, out);
    }
}

fn parse_norm_bbox(box_arr: &[serde_json::Value], frame_w: f64, frame_h: f64) -> Option<(f64, f64, f64, f64)> {
    if box_arr.len() < 4 {
        return None;
    }
    let y_norm = box_arr[0].as_f64()?;
    let x_norm = box_arr[1].as_f64()?;
    let w_norm = box_arr[2].as_f64()?;
    let h_norm = box_arr[3].as_f64()?;
    if !(0.0..=1.0).contains(&x_norm)
        || !(0.0..=1.0).contains(&y_norm)
        || w_norm <= 0.0
        || w_norm > 1.05
        || h_norm <= 0.0
        || h_norm > 1.05
    {
        return None;
    }
    Some((
        (x_norm * frame_w).max(0.0),
        (y_norm * frame_h).max(0.0),
        (w_norm * frame_w).max(1.0),
        (h_norm * frame_h).max(1.0),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_frame_to_jpeg_and_parses_lens_callback_lines() {
        let frame = CapturedFrame {
            width: 32,
            height: 16,
            rgba: vec![200u8; 32 * 16 * 4],
            dhash: 0,
            pixel_hash: 0,
            captured_at_ms: 1,
        };
        let (jpeg, w, h) = encode_frame_jpeg(&frame).expect("jpeg");
        assert_eq!((w, h), (32, 16));
        assert!(jpeg.starts_with(&[0xFF, 0xD8]));

        let sample_html = r#"
        <script>AF_initDataCallback({key: 'ds:1', hash: '1', data:[[[[["", "今日は", ""], ["", "いい天気だね。", ""]], [0.75, 0.10, 0.80, 0.06]]]], sideChannel: {}});</script>
        "#;
        let parsed = parse_lens_html_lines(sample_html, 1280.0, 720.0);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].text, "今日はいい天気だね。");
        assert!((parsed[0].x - 128.0).abs() < 1.0);
        assert!((parsed[0].y - 540.0).abs() < 1.0);
    }
}
