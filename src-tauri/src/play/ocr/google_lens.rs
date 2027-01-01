//! Google Lens protobuf OCR client (`lensfrontend-pa.googleapis.com/v1/crupload`).
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/google_lens.rs`), GPL-3.0-only.

use std::io::Cursor;
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Value};

use super::ocr_resize::{self, Filter};
use super::ocr_result::OcrImage;

const ENDPOINT: &str = "https://lensfrontend-pa.googleapis.com/v1/crupload";
const API_KEY: &str = "AIzaSyDr2UxVnv_U85AbhhY8XSHSIavUW0DC-sY";
const MAX_PIXELS: u64 = 3_000_000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TIMEOUT: Duration = Duration::from_secs(20);
const PLATFORM_WEB: i32 = 3;
const SURFACE_CHROMIUM: i32 = 4;
const AUTO_FILTER: i32 = 7;
const TOP_TO_BOTTOM: i32 = 2;
const COORDINATE_IMAGE: i32 = 2;

pub(crate) mod proto {
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ServerRequest {
        #[prost(message, optional, tag = "1")]
        pub objects_request: Option<ObjectsRequest>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ObjectsRequest {
        #[prost(message, optional, tag = "1")]
        pub request_context: Option<RequestContext>,
        #[prost(message, optional, tag = "3")]
        pub image_data: Option<ImageData>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct RequestContext {
        #[prost(message, optional, tag = "3")]
        pub request_id: Option<RequestId>,
        #[prost(message, optional, tag = "4")]
        pub client_context: Option<ClientContext>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct RequestId {
        #[prost(uint64, tag = "1")]
        pub uuid: u64,
        #[prost(int32, tag = "2")]
        pub sequence_id: i32,
        #[prost(int32, tag = "3")]
        pub image_sequence_id: i32,
        #[prost(bytes = "vec", tag = "4")]
        pub analytics_id: Vec<u8>,
        #[prost(message, optional, tag = "6")]
        pub routing_info: Option<RoutingInfo>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct RoutingInfo {}
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ClientContext {
        #[prost(int32, tag = "1")]
        pub platform: i32,
        #[prost(int32, tag = "2")]
        pub surface: i32,
        #[prost(message, optional, tag = "4")]
        pub locale_context: Option<LocaleContext>,
        #[prost(message, optional, tag = "17")]
        pub client_filters: Option<AppliedFilters>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct LocaleContext {
        #[prost(string, tag = "1")]
        pub language: String,
        #[prost(string, tag = "2")]
        pub region: String,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct AppliedFilters {
        #[prost(message, repeated, tag = "1")]
        pub filter: Vec<AppliedFilter>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct AppliedFilter {
        #[prost(int32, tag = "1")]
        pub filter_type: i32,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ImageData {
        #[prost(message, optional, tag = "1")]
        pub payload: Option<ImagePayload>,
        #[prost(message, optional, tag = "3")]
        pub image_metadata: Option<ImageMetadata>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ImagePayload {
        #[prost(bytes = "vec", tag = "1")]
        pub image_bytes: Vec<u8>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ImageMetadata {
        #[prost(int32, tag = "1")]
        pub width: i32,
        #[prost(int32, tag = "2")]
        pub height: i32,
    }

    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ServerResponse {
        #[prost(message, optional, tag = "1")]
        pub error: Option<ServerError>,
        #[prost(message, optional, tag = "2")]
        pub objects_response: Option<ObjectsResponse>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ServerError {
        #[prost(int32, tag = "1")]
        pub error_type: i32,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct ObjectsResponse {
        #[prost(message, optional, tag = "3")]
        pub text: Option<Text>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Text {
        #[prost(message, optional, tag = "1")]
        pub text_layout: Option<TextLayout>,
        #[prost(string, tag = "2")]
        pub content_language: String,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct TextLayout {
        #[prost(message, repeated, tag = "1")]
        pub paragraphs: Vec<Paragraph>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Paragraph {
        #[prost(message, repeated, tag = "2")]
        pub lines: Vec<Line>,
        #[prost(message, optional, tag = "3")]
        pub geometry: Option<Geometry>,
        #[prost(int32, tag = "4")]
        pub writing_direction: i32,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Line {
        #[prost(message, repeated, tag = "1")]
        pub words: Vec<Word>,
        #[prost(message, optional, tag = "2")]
        pub geometry: Option<Geometry>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Word {
        #[prost(string, tag = "2")]
        pub plain_text: String,
        #[prost(string, optional, tag = "3")]
        pub text_separator: Option<String>,
        #[prost(message, optional, tag = "4")]
        pub geometry: Option<Geometry>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct Geometry {
        #[prost(message, optional, tag = "1")]
        pub bounding_box: Option<CenterRotatedBox>,
    }
    #[derive(Clone, PartialEq, prost::Message)]
    pub struct CenterRotatedBox {
        #[prost(float, tag = "1")]
        pub center_x: f32,
        #[prost(float, tag = "2")]
        pub center_y: f32,
        #[prost(float, tag = "3")]
        pub width: f32,
        #[prost(float, tag = "4")]
        pub height: f32,
        #[prost(float, tag = "5")]
        pub rotation_z: f32,
        #[prost(int32, tag = "6")]
        pub coordinate_type: i32,
    }
}

struct Upload {
    bytes: Vec<u8>,
    width: u32,
    height: u32,
}

pub fn recognize_image(image: &OcrImage, language_code: &str) -> Result<Value, String> {
    let frame = image.frame();
    let (width, height) = (frame.info.width, frame.info.height);
    let upload = match scaled_size(width, height) {
        None => Upload {
            bytes: image.png()?,
            width,
            height,
        },
        Some(size) => {
            let stride = frame.info.stride.max(width as usize * 4);
            prepare_rgba(&frame.pixels, width, height, stride, size)?
        }
    };
    recognize_upload(upload, width, height, language_code)
}

#[allow(dead_code)]
pub fn recognize_png(png: &[u8], language_code: &str) -> Result<Value, String> {
    let (width, height) = dimensions(png)?;
    recognize_upload(prepare(png, width, height)?, width, height, language_code)
}

fn recognize_upload(
    upload: Upload,
    width: u32,
    height: u32,
    language_code: &str,
) -> Result<Value, String> {
    let upload_size = (upload.width, upload.height);
    let bytes = post(upload, language_code)?;
    let parsed = parse(&bytes)?;
    Ok(value_from_response(&parsed, upload_size, width, height))
}

fn post(upload: Upload, language_code: &str) -> Result<Vec<u8>, String> {
    let body = prost::Message::encode_to_vec(&request(
        upload,
        random_u64(),
        random_bytes(),
        language_code,
    ));
    let response = client()?
        .post(ENDPOINT)
        .header("Content-Type", "application/x-protobuf")
        .header("X-Goog-Api-Key", API_KEY)
        .header("Sec-Fetch-Mode", "no-cors")
        .header("Sec-Fetch-Dest", "empty")
        .body(body)
        .send()
        .map_err(|_| "native: Google Lens network request failed (connection/TLS/timeout)")?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("native: Google Lens HTTP {}", status.as_u16()));
    }
    response
        .bytes()
        .map(|b| b.to_vec())
        .map_err(|_| "native: Google Lens response was cut off".to_string())
}

fn client() -> Result<&'static reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .user_agent(
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
                     (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                )
                .connect_timeout(CONNECT_TIMEOUT)
                .timeout(TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "native: could not initialize Google Lens HTTP client".to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[allow(dead_code)]
fn dimensions(png: &[u8]) -> Result<(u32, u32), String> {
    image::ImageReader::with_format(Cursor::new(png), image::ImageFormat::Png)
        .into_dimensions()
        .map_err(|e| format!("native: unreadable capture: {e}"))
}

fn prepare_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    stride: usize,
    size: (u32, u32),
) -> Result<Upload, String> {
    use image::ImageEncoder;
    let pixels =
        ocr_resize::resize::<4, 4>(rgba, (width, height), stride, size, Filter::Lanczos3, |p| p);
    let (width, height) = size;
    let mut bytes = Vec::new();
    image::codecs::png::PngEncoder::new(&mut bytes)
        .write_image(&pixels, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("native: could not encode the capture: {e}"))?;
    Ok(Upload {
        bytes,
        width,
        height,
    })
}

#[allow(dead_code)]
fn prepare(png: &[u8], width: u32, height: u32) -> Result<Upload, String> {
    let Some(size) = scaled_size(width, height) else {
        return Ok(Upload {
            bytes: png.to_vec(),
            width,
            height,
        });
    };
    let decoded = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .map_err(|e| format!("native: unreadable capture: {e}"))?
        .into_rgba8();
    prepare_rgba(&decoded, width, height, width as usize * 4, size)
}

fn scaled_size(width: u32, height: u32) -> Option<(u32, u32)> {
    if u64::from(width) * u64::from(height) <= MAX_PIXELS || width == 0 || height == 0 {
        return None;
    }
    let aspect = f64::from(width) / f64::from(height);
    let new_width = (MAX_PIXELS as f64 * aspect).sqrt().floor().max(1.0);
    let new_height = (new_width / aspect).floor().max(1.0);
    Some((new_width as u32, new_height as u32))
}

fn request(
    upload: Upload,
    uuid: u64,
    analytics_id: [u8; 16],
    language_code: &str,
) -> proto::ServerRequest {
    use proto::*;
    ServerRequest {
        objects_request: Some(ObjectsRequest {
            request_context: Some(RequestContext {
                request_id: Some(RequestId {
                    uuid,
                    sequence_id: 0,
                    image_sequence_id: 0,
                    analytics_id: analytics_id.to_vec(),
                    routing_info: Some(RoutingInfo {}),
                }),
                client_context: Some(ClientContext {
                    platform: PLATFORM_WEB,
                    surface: SURFACE_CHROMIUM,
                    locale_context: Some(LocaleContext {
                        language: language_code.to_string(),
                        region: "Asia/Tokyo".into(),
                    }),
                    client_filters: Some(AppliedFilters {
                        filter: vec![AppliedFilter {
                            filter_type: AUTO_FILTER,
                        }],
                    }),
                }),
            }),
            image_data: Some(ImageData {
                payload: Some(ImagePayload {
                    image_bytes: upload.bytes,
                }),
                image_metadata: Some(ImageMetadata {
                    width: upload.width as i32,
                    height: upload.height as i32,
                }),
            }),
        }),
    }
}

fn parse(bytes: &[u8]) -> Result<proto::ServerResponse, String> {
    let response = <proto::ServerResponse as prost::Message>::decode(bytes)
        .map_err(|_| "native: Google Lens returned an unreadable response")?;
    match (&response.error, &response.objects_response) {
        (Some(error), None) => Err(format!(
            "native: Google Lens refused the request (error {})",
            error.error_type
        )),
        _ => Ok(response),
    }
}

fn corners(
    geometry: Option<&proto::Geometry>,
    upload_size: (u32, u32),
    width: u32,
    height: u32,
) -> Option<[[f64; 2]; 4]> {
    let b = geometry?.bounding_box.as_ref()?;
    let (sx, sy) = if b.coordinate_type == COORDINATE_IMAGE {
        (
            f64::from(width) / f64::from(upload_size.0.max(1)),
            f64::from(height) / f64::from(upload_size.1.max(1)),
        )
    } else {
        (f64::from(width), f64::from(height))
    };
    let (cx, cy) = (f64::from(b.center_x) * sx, f64::from(b.center_y) * sy);
    let (hw, hh) = (
        f64::from(b.width) * sx / 2.0,
        f64::from(b.height) * sy / 2.0,
    );
    let values = [cx, cy, hw, hh, f64::from(b.rotation_z)];
    if !values.iter().all(|v| v.is_finite()) || hw <= 0.0 || hh <= 0.0 {
        return None;
    }
    let (sin, cos) = f64::from(b.rotation_z).sin_cos();
    let clamp = |v: f64, max: u32| v.clamp(0.0, f64::from(max));
    Some(
        [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(|[x, y]| {
            [
                clamp(cx + x * cos - y * sin, width),
                clamp(cy + x * sin + y * cos, height),
            ]
        }),
    )
}

fn bounds<'a>(points: impl IntoIterator<Item = &'a [f64; 2]>) -> Option<[f64; 4]> {
    let mut b = [f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY];
    for [x, y] in points {
        b = [b[0].min(*x), b[1].min(*y), b[2].max(*x), b[3].max(*y)];
    }
    (b[0] < b[2] && b[1] < b[3]).then_some(b)
}

fn line_text(line: &proto::Line) -> String {
    let mut text = String::new();
    for (index, word) in line.words.iter().enumerate() {
        text.push_str(&word.plain_text);
        if index + 1 < line.words.len() {
            text.push_str(word.text_separator.as_deref().unwrap_or(""));
        }
    }
    text.trim().to_string()
}

fn line_words(line: &proto::Line, upload_size: (u32, u32), width: u32, height: u32) -> Vec<Value> {
    line.words
        .iter()
        .filter_map(|word| {
            let text = word.plain_text.trim();
            let corners = corners(word.geometry.as_ref(), upload_size, width, height)?;
            let bbox = bounds(corners.iter())?;
            (!text.is_empty()).then(|| json!({"text": text, "bbox": bbox}))
        })
        .collect()
}

fn value_from_response(
    response: &proto::ServerResponse,
    upload_size: (u32, u32),
    width: u32,
    height: u32,
) -> Value {
    let paragraphs = response
        .objects_response
        .as_ref()
        .and_then(|o| o.text.as_ref())
        .and_then(|t| t.text_layout.as_ref())
        .map_or(&[][..], |l| &l.paragraphs[..]);
    let mut groups = Vec::new();
    let mut annotations = Vec::new();
    let mut texts = Vec::new();
    for (index, paragraph) in paragraphs.iter().enumerate() {
        let lines: Vec<(String, Option<[[f64; 2]; 4]>)> = paragraph
            .lines
            .iter()
            .map(|line| {
                (
                    line_text(line),
                    corners(line.geometry.as_ref(), upload_size, width, height),
                )
            })
            .filter(|(text, _)| !text.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }
        let text = lines
            .iter()
            .map(|(t, _)| t.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let id = format!("googlelens-paragraph-{index}");
        let polygons: Vec<[[f64; 2]; 4]> = lines.iter().filter_map(|(_, c)| *c).collect();
        let segments: Vec<Vec<Value>> = paragraph
            .lines
            .iter()
            .filter(|line| {
                !line_text(line).is_empty()
                    && corners(line.geometry.as_ref(), upload_size, width, height).is_some()
            })
            .map(|line| line_words(line, upload_size, width, height))
            .collect();
        let bbox = bounds(polygons.iter().flatten()).or_else(|| {
            corners(paragraph.geometry.as_ref(), upload_size, width, height)
                .and_then(|c| bounds(c.iter()))
        });
        let tall = |c: &[[f64; 2]; 4], t: &str| {
            bounds(c.iter())
                .is_some_and(|b| t.chars().count() > 1 && b[3] - b[1] > (b[2] - b[0]) * 1.5)
        };
        let vertical = paragraph.writing_direction == TOP_TO_BOTTOM
            || (!lines.is_empty()
                && lines
                    .iter()
                    .all(|(t, c)| c.as_ref().is_some_and(|c| tall(c, t))));
        let orientation = if vertical { "vertical" } else { "horizontal" };
        groups.push(json!({
            "id": id,
            "text": text,
            "bbox": bbox,
            "orientation": orientation,
            "linePolygons": polygons,
            "lineSegments": segments,
        }));
        for (line_text, polygon) in &lines {
            if let Some(polygon) = polygon {
                annotations.push(json!({
                    "description": line_text,
                    "boundingPoly": {"vertices": polygon.iter().map(|[x, y]| json!({"x": x, "y": y})).collect::<Vec<_>>()},
                    "orientation": orientation,
                    "isVertical": vertical,
                    "granularity": "line",
                    "groupId": id,
                }));
            }
        }
        texts.push(text);
    }
    let text = texts.join("\n");
    if !annotations.is_empty() {
        annotations.insert(
            0,
            json!({
                "description": text,
                "granularity": "aggregate",
                "boundingPoly": {"vertices": [
                    {"x": 0, "y": 0}, {"x": width, "y": 0},
                    {"x": width, "y": height}, {"x": 0, "y": height}
                ]}
            }),
        );
    }
    json!({
        "fullText": text,
        "textAnnotations": annotations,
        "groups": groups,
        "engine": "googlelens",
        "geometry": !annotations.is_empty(),
    })
}

fn random_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    hasher.finish()
}

fn random_bytes() -> [u8; 16] {
    let mut out = [0; 16];
    out[..8].copy_from_slice(&random_u64().to_le_bytes());
    out[8..].copy_from_slice(&random_u64().to_le_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message;

    fn hex_bytes(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    const OWOCR_REQUEST: &str = "0a560a3f1a1e08ef9bafcdf8acd191012210000102030405060708090a0b0c0d0e0f3200221d0803100422100a026a61120a417369612f546f6b796f8a01040a0208071a130a090a07504e47444154411a0608800510e003";
    const RESPONSE: &str = "12dc021ad9020ad2020a80021280010a221206e590bee8bca91a0022160a140d3333533f159a99993e1dcdcc4c3d25cdcccc3d0a1f1203e381af1a0022160a140d3333533f159a99993e1dcdcc4c3d25cdcccc3d0a1f1203e78cab1a0022160a140d3333533f159a99993e1dcdcc4c3d25cdcccc3d12180a160d3333533f159a99993e1dcdcc4c3d25cdcccc3e3001125f0a1f1203e381a71a0022160a140d6666463f159a99993e1dcdcc4c3d25cdcccc3d0a221206e38182e3828b1a0022160a140d6666463f159a99993e1dcdcc4c3d25cdcccc3d12180a160d6666463f159a99993e1dcdcc4c3d25cdcccc3e30011a180a160dcdcc4c3f159a99993e1dcdcccc3d25cdcccc3e300120020a4d12310a0a120548656c6c6f1a01200a091205776f726c641a0012180a160d9a99993e156666663f1dcdcccc3e25cdcc4c3d30011a180a160d9a99993e156666663f1dcdcccc3e25cdcc4c3d300112026a61";

    #[test]
    fn encodes_owocr_request_and_decodes_vertical_and_horizontal_paragraphs() {
        let req = request(
            Upload {
                bytes: b"PNGDATA".to_vec(),
                width: 640,
                height: 480,
            },
            0x0123_4567_89AB_CDEF,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
            "ja",
        );
        assert_eq!(req.encode_to_vec(), hex_bytes(OWOCR_REQUEST));

        let resp = parse(&hex_bytes(RESPONSE)).expect("valid lens response");
        let val = value_from_response(&resp, (1000, 1000), 1000, 1000);
        assert_eq!(val["fullText"], "吾輩は猫\nである\nHello world");
        assert_eq!(val["groups"][0]["orientation"], "vertical");
        assert_eq!(val["groups"][1]["orientation"], "horizontal");
    }
}
