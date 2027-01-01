/**
 * Letterbox-aware coordinate mapping and OCR box projection ported from
 * KimochiApp/kimochi (`ui/geometry.ts`).
 *
 * Maps OCR capture pixel rectangles and normalized 0..1 boxes into overlay-local
 * or preview-container CSS pixel coordinates, accounting for aspect-ratio
 * letterboxing (`object-contain`) and multi-monitor desktop origins.
 */
import type { NormalizedRect, OcrLine } from "../../services/types";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameInfo {
  fullWidth: number;
  fullHeight: number;
  cropPixels: [number, number, number, number];
  sourceBounds: Rect;
}

export interface LetterboxViewport {
  /** Drawn content offset inside container (CSS px). */
  offsetX: number;
  offsetY: number;
  /** Drawn content size inside container (CSS px). */
  drawWidth: number;
  drawHeight: number;
  /** Scale factors from source image pixels to drawn CSS pixels. */
  scaleX: number;
  scaleY: number;
}

export interface MappedBox extends Rect {
  text: string;
  confidence: number;
  sourceLineIndex: number;
  orientation?: "horizontal" | "vertical";
}

export function scaleOf(
  info: FrameInfo,
  bounds?: Rect,
): { sx: number; sy: number } {
  if (info.fullWidth <= 0 || info.fullHeight <= 0) {
    throw new Error("Invalid full capture dimensions");
  }
  const b = bounds ?? info.sourceBounds;
  return { sx: b.width / info.fullWidth, sy: b.height / info.fullHeight };
}

/**
 * Map a rectangle in OCR crop pixel space to overlay-local desktop points.
 */
export function mapRect(
  info: FrameInfo,
  origin: Rect,
  rect: Rect,
  bounds?: Rect,
): Rect {
  const { sx, sy } = scaleOf(info, bounds);
  const b = bounds ?? info.sourceBounds;
  return {
    x: b.x - origin.x + (info.cropPixels[0] + rect.x) * sx,
    y: b.y - origin.y + (info.cropPixels[1] + rect.y) * sy,
    width: rect.width * sx,
    height: rect.height * sy,
  };
}

/**
 * Compute the drawn content rectangle for an image of `(sourceWidth, sourceHeight)`
 * fitted inside `(containerWidth, containerHeight)` with `object-contain` letterboxing.
 */
export function computeLetterboxViewport(
  sourceWidth: number,
  sourceHeight: number,
  containerWidth: number,
  containerHeight: number,
): LetterboxViewport {
  if (
    sourceWidth <= 0 ||
    sourceHeight <= 0 ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    return {
      offsetX: 0,
      offsetY: 0,
      drawWidth: 0,
      drawHeight: 0,
      scaleX: 0,
      scaleY: 0,
    };
  }
  const sourceAspect = sourceWidth / sourceHeight;
  const containerAspect = containerWidth / containerHeight;

  let drawWidth: number;
  let drawHeight: number;
  let offsetX = 0;
  let offsetY = 0;

  if (sourceAspect > containerAspect) {
    // Pillarbox top/bottom letterbox bars
    drawWidth = containerWidth;
    drawHeight = containerWidth / sourceAspect;
    offsetY = (containerHeight - drawHeight) / 2;
  } else {
    // Left/right pillarbox bars
    drawHeight = containerHeight;
    drawWidth = containerHeight * sourceAspect;
    offsetX = (containerWidth - drawWidth) / 2;
  }

  return {
    offsetX,
    offsetY,
    drawWidth,
    drawHeight,
    scaleX: drawWidth / sourceWidth,
    scaleY: drawHeight / sourceHeight,
  };
}

/** Check whether a rectangle is already expressed in normalized 0..1 coordinates. */
export function isNormalizedRect(rect: Rect): boolean {
  return (
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.width > 0 &&
    rect.height > 0 &&
    rect.width <= 1 &&
    rect.height <= 1 &&
    rect.x + rect.width <= 1.0001 &&
    rect.y + rect.height <= 1.0001
  );
}

/** Map a normalized 0..1 rectangle into a letterboxed container viewport. */
export function mapNormalizedRectToViewport(
  norm: NormalizedRect,
  viewport: LetterboxViewport,
): Rect {
  return {
    x: viewport.offsetX + norm.x * viewport.drawWidth,
    y: viewport.offsetY + norm.y * viewport.drawHeight,
    width: norm.width * viewport.drawWidth,
    height: norm.height * viewport.drawHeight,
  };
}

/** Map an OCR line (pixel-space or normalized) into a letterboxed container viewport. */
export function mapOcrLineToViewport(
  line: OcrLine,
  viewport: LetterboxViewport,
  cropOriginPx: { x: number; y: number } = { x: 0, y: 0 },
): Rect {
  if (isNormalizedRect(line)) {
    return mapNormalizedRectToViewport(line, viewport);
  }
  return {
    x: viewport.offsetX + (cropOriginPx.x + line.x) * viewport.scaleX,
    y: viewport.offsetY + (cropOriginPx.y + line.y) * viewport.scaleY,
    width: line.width * viewport.scaleX,
    height: line.height * viewport.scaleY,
  };
}

/** Convert a desktop point into overlay-local coordinates. */
export function toOverlayLocal(
  point: { x: number; y: number },
  origin: { x: number; y: number } | null,
): { x: number; y: number } | null {
  if (!origin) return null;
  return { x: point.x - origin.x, y: point.y - origin.y };
}

/** Choose which display the overlay should cover after a display layout change. */
export function displayAfterLayout(
  origin: Rect,
  displays: Rect[],
  source: Rect | null,
): Rect | null {
  if (source) {
    const cx = source.x + source.width / 2;
    const cy = source.y + source.height / 2;
    const hit = displays.find(
      (d) => cx >= d.x && cy >= d.y && cx < d.x + d.width && cy < d.y + d.height,
    );
    if (hit) return hit;
  }
  const corner = displays.find(
    (d) =>
      origin.x >= d.x &&
      origin.y >= d.y &&
      origin.x < d.x + d.width &&
      origin.y < d.y + d.height,
  );
  return corner ?? displays[0] ?? null;
}
