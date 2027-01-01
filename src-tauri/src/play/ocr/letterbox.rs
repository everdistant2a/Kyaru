//! Black bars cut from a card's screenshot (letterbox / pillarbox detection & crop).
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/letterbox.rs`).

use image::RgbImage;

const DARK: u8 = 24;
const BAR_DARK_SHARE: f64 = 0.99;
const BAR_MEAN: f64 = 10.0;
const MIN_BAR_SHARE: f64 = 0.02;
const MIN_BAR_PX: u32 = 4;
const EDGE_SHARE: f64 = 0.25;
const EDGE_LINES: u32 = 10;
const MIN_KEPT_SHARE: f64 = 0.2;

#[derive(Clone, Copy)]
struct Line {
    dark: f64,
    mean: f64,
}

impl Line {
    fn bar(self) -> bool {
        self.dark >= BAR_DARK_SHARE && self.mean <= BAR_MEAN
    }
    fn lit(self) -> f64 {
        1.0 - self.dark
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Axis {
    Row,
    Column,
}

fn line(picture: &RgbImage, axis: Axis, at: u32, from: u32, to: u32) -> Line {
    let (mut dark, mut sum) = (0u64, 0u64);
    for i in from..to {
        let (x, y) = match axis {
            Axis::Row => (i, at),
            Axis::Column => (at, i),
        };
        let [r, g, b] = picture.get_pixel(x, y).0;
        let v = r.max(g).max(b);
        sum += v as u64;
        if v <= DARK {
            dark += 1;
        }
    }
    let n = (to - from).max(1) as f64;
    Line {
        dark: dark as f64 / n,
        mean: sum as f64 / n,
    }
}

fn run(lines: impl Iterator<Item = u32>, read: impl Fn(u32) -> Line) -> u32 {
    let mut count = 0;
    for at in lines {
        if !read(at).bar() {
            break;
        }
        count += 1;
    }
    count
}

fn confirmed(
    bar: u32,
    size: u32,
    inward: impl Fn(u32) -> Option<u32>,
    read: impl Fn(u32) -> Line,
) -> u32 {
    if bar < MIN_BAR_PX || (bar as f64) < size as f64 * MIN_BAR_SHARE {
        return 0;
    }
    for step in 0..EDGE_LINES {
        let Some(at) = inward(bar + step) else {
            return 0;
        };
        let line = read(at);
        if line.lit() >= EDGE_SHARE {
            return bar + step;
        }
        if line.dark < 0.9 || line.mean > 2.0 * BAR_MEAN {
            return 0;
        }
    }
    0
}

/// Where the picture is inside its black bars, `[x, y, width, height]`; `None` when there are
/// no bars to cut or it is not sure.
pub fn content(picture: &RgbImage) -> Option<[u32; 4]> {
    let (w, h) = picture.dimensions();
    if w < 16 || h < 16 {
        return None;
    }
    let row = |y: u32| line(picture, Axis::Row, y, 0, w);
    let col = |x: u32| line(picture, Axis::Column, x, 0, h);
    let top = run(0..h, row);
    if top == h {
        return None;
    }
    let bottom = run((0..h).rev(), row);
    let left = run(0..w, col);
    let right = run((0..w).rev(), col);

    let (x0, x1) = (left.min(w), w.saturating_sub(right).max(left));
    let (y0, y1) = (top.min(h), h.saturating_sub(bottom).max(top));
    let row_in = |y: u32| line(picture, Axis::Row, y, x0, x1);
    let col_in = |x: u32| line(picture, Axis::Column, x, y0, y1);
    let top = confirmed(top, h, |i| (i < h).then_some(i), row_in);
    let bottom = confirmed(bottom, h, |i| (i < h).then(|| h - 1 - i), row_in);
    let left = confirmed(left, w, |i| (i < w).then_some(i), col_in);
    let right = confirmed(right, w, |i| (i < w).then(|| w - 1 - i), col_in);
    if top + bottom + left + right == 0 {
        return None;
    }
    let (kw, kh) = (w.saturating_sub(left + right), h.saturating_sub(top + bottom));
    if (kw as f64) < w as f64 * MIN_KEPT_SHARE
        || (kh as f64) < h as f64 * MIN_KEPT_SHARE
        || kw < 8
        || kh < 8
    {
        return None;
    }
    Some([left, top, kw, kh])
}

/// `picture` without its black bars, or as it was.
pub fn crop(picture: RgbImage) -> RgbImage {
    match content(&picture) {
        Some([x, y, w, h]) => image::imageops::crop_imm(&picture, x, y, w, h).to_image(),
        None => picture,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn framed(w: u32, h: u32, scene: [u32; 4]) -> RgbImage {
        let [sx, sy, sw, sh] = scene;
        RgbImage::from_fn(w, h, |x, y| {
            if x >= sx && x < sx + sw && y >= sy && y < sy + sh {
                let v = 90 + ((x * 7 + y * 13) % 120) as u8;
                Rgb([v, v / 2 + 40, 200 - v / 3])
            } else {
                Rgb([0, 0, 0])
            }
        })
    }

    #[test]
    fn crops_letterbox_and_pillarbox_while_leaving_full_frames_alone() {
        let letterbox = framed(640, 480, [0, 60, 640, 360]);
        assert_eq!(content(&letterbox), Some([0, 60, 640, 360]));

        let pillarbox = framed(1280, 720, [160, 0, 960, 720]);
        assert_eq!(crop(pillarbox).dimensions(), (960, 720));

        let full = framed(640, 480, [0, 0, 640, 480]);
        assert_eq!(content(&full), None);
    }
}
