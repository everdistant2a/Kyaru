//! Incremental looks for Auto OCR's watcher: read only the part of the screen that changed.
//! Ported from `KimochiApp/kimochi` (`src-tauri/src/incremental.rs`).

use kimochi_capture::Frame;
use meikiocr::TextLine;
use std::sync::Arc;

const TILE: usize = 16;
const MAX_AREA_SHARE: f64 = 0.5;
const MAX_REGIONS: usize = 6;
pub const FULL_EVERY: u32 = 10;

pub type Rect = [u32; 4];

pub struct Previous {
    frame: Arc<Frame>,
    pub lines: Vec<TextLine>,
}

impl Previous {
    pub fn new(frame: &Arc<Frame>, lines: Vec<TextLine>) -> Self {
        Self {
            frame: Arc::clone(frame),
            lines,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Plan {
    pub regions: Vec<Rect>,
    pub keep: Vec<TextLine>,
    pub insert_at: Option<usize>,
    pub removed: Vec<TextLine>,
    pub changed: Vec<Rect>,
}

fn stride(frame: &Frame) -> usize {
    frame.info.stride.max(frame.info.width as usize * 4)
}

pub fn plan(previous: &Previous, frame: &Frame, min_size: (u32, u32)) -> Option<Plan> {
    let (width, height) = (frame.info.width, frame.info.height);
    if previous.frame.info.source_id != frame.info.source_id
        || previous.frame.info.width != width
        || previous.frame.info.height != height
        || previous.frame.info.crop_pixels != frame.info.crop_pixels
        || width == 0
        || height == 0
    {
        return None;
    }
    let tiles = changed_tiles(previous, frame)?;
    let margin = margin(&previous.lines);
    let changed = components(&tiles, width, height);
    let mut regions: Vec<Rect> = changed
        .iter()
        .map(|r| grow(*r, margin, width, height))
        .collect();
    let lines: Vec<Rect> = previous.lines.iter().map(|l| l.bbox).collect();
    loop {
        let mut did_change = false;
        for region in &mut regions {
            let sized = at_least(*region, min_size, width, height);
            if sized != *region {
                *region = sized;
                did_change = true;
            }
            for line in &lines {
                if intersects(*region, *line) && !contains(*region, *line) {
                    *region = union(*region, grow(*line, margin, width, height));
                    did_change = true;
                }
            }
        }
        did_change |= merge_overlapping(&mut regions);
        if !did_change {
            break;
        }
    }
    let area: u64 = regions
        .iter()
        .map(|r| u64::from(r[2] - r[0]) * u64::from(r[3] - r[1]))
        .sum();
    if regions.len() > MAX_REGIONS
        || area as f64 > MAX_AREA_SHARE * f64::from(width) * f64::from(height)
    {
        return None;
    }
    let mut keep = Vec::new();
    let mut removed = Vec::new();
    let mut insert_at = None;
    for line in &previous.lines {
        if regions.iter().any(|r| intersects(*r, line.bbox)) {
            insert_at.get_or_insert(keep.len());
            removed.push(line.clone());
        } else {
            keep.push(line.clone());
        }
    }
    Some(Plan {
        regions,
        keep,
        insert_at,
        removed,
        changed,
    })
}

pub fn place(lines: Vec<TextLine>, region: Rect, width: u32, height: u32) -> Vec<TextLine> {
    let [left, top, right, bottom] = region;
    let (w, h) = (right - left, bottom - top);
    lines
        .into_iter()
        .filter(|line| {
            let [l, t, r, b] = line.bbox;
            let cut = (left > 0 && l <= 1)
                || (top > 0 && t <= 1)
                || (right < width && r + 1 >= w)
                || (bottom < height && b + 1 >= h);
            !cut
        })
        .map(|mut line| {
            shift(&mut line.bbox, left, top);
            for c in &mut line.characters {
                shift(&mut c.bbox, left, top);
            }
            line
        })
        .collect()
}

pub fn merge(plan: Plan, read: Vec<TextLine>) -> Vec<TextLine> {
    let touched = |r: Rect| plan.changed.iter().any(|c| intersects(*c, r));
    let still: Vec<&TextLine> = plan
        .removed
        .iter()
        .filter(|l| !touched(l.bbox))
        .collect();
    let mut read: Vec<TextLine> = read
        .into_iter()
        .filter(|l| touched(l.bbox) || !still.iter().any(|s| intersects(s.bbox, l.bbox)))
        .collect();
    for line in still {
        if !read.iter().any(|n| intersects(n.bbox, line.bbox)) {
            read.push(line.clone());
        }
    }
    read.sort_by_key(|l| (l.bbox[1], l.bbox[0]));
    let mut keep = plan.keep;
    match plan.insert_at {
        Some(at) => {
            let tail = keep.split_off(at.min(keep.len()));
            keep.extend(read);
            keep.extend(tail);
        }
        None => {
            for line in read {
                let at = keep
                    .iter()
                    .position(|k| k.bbox[1] >= line.bbox[3])
                    .unwrap_or(keep.len());
                keep.insert(at, line);
            }
        }
    }
    keep
}

fn shift(bbox: &mut Rect, dx: u32, dy: u32) {
    bbox[0] += dx;
    bbox[1] += dy;
    bbox[2] += dx;
    bbox[3] += dy;
}

fn changed_tiles(previous: &Previous, frame: &Frame) -> Option<Grid> {
    let (width, height) = (frame.info.width as usize, frame.info.height as usize);
    let (a_stride, b_stride) = (stride(&previous.frame), stride(frame));
    let row_bytes = width * 4;
    if previous.frame.pixels.len() < a_stride * (height - 1) + row_bytes
        || frame.pixels.len() < b_stride * (height - 1) + row_bytes
    {
        return None;
    }
    let mut grid = Grid::new(width.div_ceil(TILE), height.div_ceil(TILE));
    let mut any = false;
    for y in 0..height {
        let a = &previous.frame.pixels[y * a_stride..y * a_stride + row_bytes];
        let b = &frame.pixels[y * b_stride..y * b_stride + row_bytes];
        if a == b {
            continue;
        }
        for (column, (ca, cb)) in a.chunks(TILE * 4).zip(b.chunks(TILE * 4)).enumerate() {
            if ca != cb {
                grid.set(column, y / TILE);
                any = true;
            }
        }
    }
    any.then_some(grid)
}

struct Grid {
    columns: usize,
    rows: usize,
    cells: Vec<bool>,
}

impl Grid {
    fn new(columns: usize, rows: usize) -> Self {
        Self {
            columns,
            rows,
            cells: vec![false; columns * rows],
        }
    }
    fn set(&mut self, column: usize, row: usize) {
        self.cells[row * self.columns + column] = true;
    }
    fn get(&self, column: usize, row: usize) -> bool {
        self.cells[row * self.columns + column]
    }
}

fn components(grid: &Grid, width: u32, height: u32) -> Vec<Rect> {
    let mut seen = vec![false; grid.cells.len()];
    let mut out = Vec::new();
    for start in 0..grid.cells.len() {
        if !grid.cells[start] || seen[start] {
            continue;
        }
        seen[start] = true;
        let mut stack = vec![start];
        let (mut c0, mut r0, mut c1, mut r1) = (usize::MAX, usize::MAX, 0, 0);
        while let Some(index) = stack.pop() {
            let (column, row) = (index % grid.columns, index / grid.columns);
            c0 = c0.min(column);
            r0 = r0.min(row);
            c1 = c1.max(column);
            r1 = r1.max(row);
            for dr in -2i64..=2 {
                for dc in -2i64..=2 {
                    let (c, r) = (column as i64 + dc, row as i64 + dr);
                    if c < 0 || r < 0 || c >= grid.columns as i64 || r >= grid.rows as i64 {
                        continue;
                    }
                    let (c, r) = (c as usize, r as usize);
                    let next = r * grid.columns + c;
                    if grid.get(c, r) && !seen[next] {
                        seen[next] = true;
                        stack.push(next);
                    }
                }
            }
        }
        out.push([
            (c0 * TILE) as u32,
            (r0 * TILE) as u32,
            (((c1 + 1) * TILE) as u32).min(width),
            (((r1 + 1) * TILE) as u32).min(height),
        ]);
    }
    out
}

fn margin(lines: &[TextLine]) -> u32 {
    let mut heights: Vec<u32> = lines
        .iter()
        .map(|l| {
            let (w, h) = (l.bbox[2] - l.bbox[0], l.bbox[3] - l.bbox[1]);
            if l.is_vertical {
                w
            } else {
                h
            }
        })
        .collect();
    heights.sort_unstable();
    let typical = heights.get(heights.len() / 2).copied().unwrap_or(32);
    (typical * 3 / 4).clamp(16, 96)
}

fn grow(r: Rect, by: u32, width: u32, height: u32) -> Rect {
    [
        r[0].saturating_sub(by),
        r[1].saturating_sub(by),
        (r[2] + by).min(width),
        (r[3] + by).min(height),
    ]
}

fn at_least(r: Rect, (min_w, min_h): (u32, u32), width: u32, height: u32) -> Rect {
    let widen = |lo: u32, hi: u32, min: u32, limit: u32| -> (u32, u32) {
        let min = min.min(limit);
        if hi - lo >= min {
            return (lo, hi);
        }
        let extra = min - (hi - lo);
        let lo = lo.saturating_sub(extra / 2);
        let hi = (lo + min).min(limit);
        (hi - min, hi)
    };
    let (l, r2) = widen(r[0], r[2], min_w, width);
    let (t, b) = widen(r[1], r[3], min_h, height);
    [l, t, r2, b]
}

fn intersects(a: Rect, b: Rect) -> bool {
    a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
}

fn contains(outer: Rect, inner: Rect) -> bool {
    outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3]
}

fn union(a: Rect, b: Rect) -> Rect {
    [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]
}

fn merge_overlapping(regions: &mut Vec<Rect>) -> bool {
    let mut joined = false;
    let mut i = 0;
    while i < regions.len() {
        let mut j = i + 1;
        while j < regions.len() {
            if intersects(regions[i], regions[j]) {
                let other = regions.remove(j);
                regions[i] = union(regions[i], other);
                joined = true;
                j = i + 1;
            } else {
                j += 1;
            }
        }
        i += 1;
    }
    joined
}
