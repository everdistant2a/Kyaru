//! macOS Apple Live Text engine driver wrapping `kimochi_capture::text::LiveTextObserver`.

use serde_json::Value;

use super::ocr_result::OcrImage;

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use kimochi_capture::{TextLine, TextObserver};
    use serde_json::json;
    use std::time::Duration;

    pub fn is_available() -> bool {
        kimochi_capture::text::LiveTextObserver::new()
            .status()
            .supported
    }

    pub fn recognize(image: &OcrImage) -> Result<Value, String> {
        let mut observer = kimochi_capture::text::LiveTextObserver::new();
        observer.set_locales(vec!["ja-JP".to_string(), "en-US".to_string()]);
        let frame = image.frame();
        let obs = observer
            .observe(&frame, Duration::from_secs(15))
            .map_err(|e| format!("Live Text: {}", e.message))?;
        Ok(observation_to_value(&obs.lines, &obs.text, frame.info.width, frame.info.height))
    }

    fn observation_to_value(lines: &[TextLine], full_text: &str, width: u32, height: u32) -> Value {
        let mut annotations = Vec::new();
        for line in lines {
            if line.text.trim().is_empty() {
                continue;
            }
            let x1 = line.x;
            let y1 = line.y;
            let x2 = line.x + line.width;
            let y2 = line.y + line.height;
            annotations.push(json!({
                "description": line.text,
                "granularity": "line",
                "boundingPoly": {"vertices": [
                    {"x": x1, "y": y1}, {"x": x2, "y": y1},
                    {"x": x2, "y": y2}, {"x": x1, "y": y2}
                ]}
            }));
        }
        if !annotations.is_empty() {
            annotations.insert(
                0,
                json!({
                    "description": full_text,
                    "granularity": "aggregate",
                    "boundingPoly": {"vertices": [
                        {"x": 0, "y": 0}, {"x": width, "y": 0},
                        {"x": width, "y": height}, {"x": 0, "y": height}
                    ]}
                }),
            );
        }
        json!({
            "fullText": full_text,
            "textAnnotations": annotations,
            "engine": "livetext",
            "geometry": !annotations.is_empty(),
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::*;

    pub fn is_available() -> bool {
        false
    }

    pub fn recognize(_image: &OcrImage) -> Result<Value, String> {
        Err("Apple Live Text is only available on macOS.".into())
    }
}

pub use imp::{is_available, recognize};
