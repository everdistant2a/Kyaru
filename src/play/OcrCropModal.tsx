import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Camera,
  Check,
  Crop,
  Loader2,
  Maximize2,
  MessageSquareText,
  RefreshCw,
  Subtitles,
  X,
} from "lucide-react";
import type {
  AppServices,
  CapturePreviewSnapshot,
  CaptureSourceInfo,
  NormalizedRect,
} from "../services/types";

export interface OcrCropModalProps {
  open: boolean;
  services: AppServices;
  source: CaptureSourceInfo;
  initialCrop: NormalizedRect | null;
  initialBinarize: boolean;
  onApply: (
    crop: NormalizedRect | null,
    binarize: boolean,
  ) => Promise<void> | void;
  onClose: () => void;
}

export const VN_DIALOGUE_CROP_PRESET: NormalizedRect = {
  x: 0.05,
  y: 0.68,
  width: 0.9,
  height: 0.28,
};

export const SUBTITLES_CROP_PRESET: NormalizedRect = {
  x: 0.1,
  y: 0.78,
  width: 0.8,
  height: 0.18,
};

type ResizeCorner = "nw" | "ne" | "sw" | "se";

type DragOperation =
  | {
      kind: "draw";
      pointerId: number;
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
    }
  | {
      kind: "move";
      pointerId: number;
      startX: number;
      startY: number;
      origin: NormalizedRect;
    }
  | {
      kind: "resize";
      pointerId: number;
      corner: ResizeCorner;
      origin: NormalizedRect;
    };

const MIN_CROP_SIZE = 0.03;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function rectsApproximatelyEqual(
  a: NormalizedRect | null,
  b: NormalizedRect | null,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    Math.abs(a.x - b.x) < 0.002 &&
    Math.abs(a.y - b.y) < 0.002 &&
    Math.abs(a.width - b.width) < 0.002 &&
    Math.abs(a.height - b.height) < 0.002
  );
}

function computeDragRect(drag: DragOperation, ptX: number, ptY: number): NormalizedRect {
  if (drag.kind === "draw") {
    const minX = Math.min(drag.startX, ptX);
    const minY = Math.min(drag.startY, ptY);
    const maxX = Math.max(drag.startX, ptX);
    const maxY = Math.max(drag.startY, ptY);
    return {
      x: round3(clamp01(minX)),
      y: round3(clamp01(minY)),
      width: round3(clamp01(maxX - minX)),
      height: round3(clamp01(maxY - minY)),
    };
  }

  if (drag.kind === "move") {
    const dx = ptX - drag.startX;
    const dy = ptY - drag.startY;
    const nextX = Math.max(0, Math.min(1 - drag.origin.width, drag.origin.x + dx));
    const nextY = Math.max(
      0,
      Math.min(1 - drag.origin.height, drag.origin.y + dy),
    );
    return {
      x: round3(nextX),
      y: round3(nextY),
      width: round3(drag.origin.width),
      height: round3(drag.origin.height),
    };
  }

  const origRight = drag.origin.x + drag.origin.width;
  const origBottom = drag.origin.y + drag.origin.height;
  let left = drag.origin.x;
  let top = drag.origin.y;
  let right = origRight;
  let bottom = origBottom;

  if (drag.corner === "nw" || drag.corner === "sw") {
    left = Math.min(clamp01(ptX), origRight - MIN_CROP_SIZE);
  }
  if (drag.corner === "ne" || drag.corner === "se") {
    right = Math.max(clamp01(ptX), drag.origin.x + MIN_CROP_SIZE);
  }
  if (drag.corner === "nw" || drag.corner === "ne") {
    top = Math.min(clamp01(ptY), origBottom - MIN_CROP_SIZE);
  }
  if (drag.corner === "sw" || drag.corner === "se") {
    bottom = Math.max(clamp01(ptY), drag.origin.y + MIN_CROP_SIZE);
  }

  return {
    x: round3(clamp01(left)),
    y: round3(clamp01(top)),
    width: round3(clamp01(right - left)),
    height: round3(clamp01(bottom - top)),
  };
}

export function OcrCropModal({
  open,
  services,
  source,
  initialCrop,
  initialBinarize,
  onApply,
  onClose,
}: OcrCropModalProps) {
  const [draftCrop, setDraftCrop] = useState<NormalizedRect | null>(initialCrop);
  const [draftBinarize, setDraftBinarize] = useState(initialBinarize);
  const [previewMeta, setPreviewMeta] = useState<CapturePreviewSnapshot | null>(
    null,
  );
  const [previewSeq, setPreviewSeq] = useState(1);
  const [capturing, setCapturing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pauseNotice, setPauseNotice] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragOperation | null>(null);
  const [dragPreviewRect, setDragPreviewRect] = useState<NormalizedRect | null>(
    null,
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Hold the "crop_editor" pause reason while the OCR Crop Editor is open, releasing on close/unmount.
  useEffect(() => {
    if (!open) {
      setPauseNotice(null);
      return;
    }
    let active = true;
    void services
      .setPlayPauseReason("crop_editor", true)
      .then((snap) => {
        if (!active || !mountedRef.current) return;
        const notice = snap.pauseStatus?.notice?.trim() || null;
        setPauseNotice(notice);
      })
      .catch(() => {});
    return () => {
      active = false;
      void services.setPlayPauseReason("crop_editor", false).catch(() => {});
    };
  }, [open, services]);

  const captureFrame = useCallback(
    async (binarizeValue: boolean) => {
      setCapturing(true);
      setError(null);
      try {
        const snap = await services.capturePlaySourceFrame({
          sourceId: source.id,
          crop: null,
          binarize: binarizeValue,
        });
        if (!mountedRef.current) return;
        setPreviewMeta(snap);
        setPreviewSeq((n) => n + 1);
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) {
          setCapturing(false);
        }
      }
    },
    [services, source.id],
  );

  useEffect(() => {
    if (!open) return;
    setDraftCrop(initialCrop);
    setDraftBinarize(initialBinarize);
    setDrag(null);
    setDragPreviewRect(null);
    setError(null);
    void captureFrame(initialBinarize);
  }, [captureFrame, initialBinarize, initialCrop, open]);

  useEffect(() => {
    if (!open || saving) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, open, saving]);

  if (!open) return null;

  const toNormalizedPoint = (
    clientX: number,
    clientY: number,
  ): { x: number; y: number } | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const capturePointer = (
    target: HTMLElement,
    pointerId: number,
  ): void => {
    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Ignore in test environments without pointer capture support
    }
  };

  const releasePointer = (
    target: HTMLElement,
    pointerId: number,
  ): void => {
    try {
      target.releasePointerCapture?.(pointerId);
    } catch {
      // Ignore in test environments without pointer capture support
    }
  };

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    capturePointer(e.currentTarget, e.pointerId);
    const nextDrag: DragOperation = {
      kind: "draw",
      pointerId: e.pointerId,
      startX: pt.x,
      startY: pt.y,
      currentX: pt.x,
      currentY: pt.y,
    };
    setDrag(nextDrag);
    setDragPreviewRect({
      x: round3(pt.x),
      y: round3(pt.y),
      width: 0,
      height: 0,
    });
  };

  const handleMovePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !draftCrop) return;
    e.stopPropagation();
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    if (stageRef.current) {
      capturePointer(stageRef.current, e.pointerId);
    }
    const nextDrag: DragOperation = {
      kind: "move",
      pointerId: e.pointerId,
      startX: pt.x,
      startY: pt.y,
      origin: draftCrop,
    };
    setDrag(nextDrag);
    setDragPreviewRect(draftCrop);
  };

  const handleResizePointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    corner: ResizeCorner,
  ) => {
    if (e.button !== 0 || !draftCrop) return;
    e.stopPropagation();
    if (stageRef.current) {
      capturePointer(stageRef.current, e.pointerId);
    }
    const nextDrag: DragOperation = {
      kind: "resize",
      pointerId: e.pointerId,
      corner,
      origin: draftCrop,
    };
    setDrag(nextDrag);
    setDragPreviewRect(draftCrop);
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    const nextRect = computeDragRect(drag, pt.x, pt.y);
    setDragPreviewRect(nextRect);
  };

  const handleStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (stageRef.current) {
      releasePointer(stageRef.current, e.pointerId);
    }
    const finalRect = pt
      ? computeDragRect(drag, pt.x, pt.y)
      : dragPreviewRect;
    const wasDraw = drag.kind === "draw";
    setDrag(null);
    setDragPreviewRect(null);
    if (!finalRect) return;
    if (wasDraw && (finalRect.width < 0.02 || finalRect.height < 0.02)) {
      return;
    }
    setDraftCrop(finalRect);
  };

  const activeBox = dragPreviewRect ?? draftCrop;

  const frameWidth =
    previewMeta?.fullWidth ??
    previewMeta?.width ??
    source.bounds?.width ??
    null;
  const frameHeight =
    previewMeta?.fullHeight ??
    previewMeta?.height ??
    source.bounds?.height ??
    null;

  const dimensionLabel = (() => {
    if (!activeBox) return "Full window";
    if (frameWidth && frameHeight) {
      const pxW = Math.max(1, Math.round(activeBox.width * frameWidth));
      const pxH = Math.max(1, Math.round(activeBox.height * frameHeight));
      return `${pxW} × ${pxH} px`;
    }
    return `${Math.round(activeBox.width * 100)}% × ${Math.round(activeBox.height * 100)}%`;
  })();

  const handleApply = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await onApply(draftCrop, draftBinarize);
      if (mountedRef.current) {
        onClose();
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const isFullSelected = draftCrop === null;
  const isVnSelected = rectsApproximatelyEqual(
    draftCrop,
    VN_DIALOGUE_CROP_PRESET,
  );
  const isSubSelected = rectsApproximatelyEqual(
    draftCrop,
    SUBTITLES_CROP_PRESET,
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ocr-crop-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[80vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-[var(--m3-primary-container)] text-[var(--m3-on-primary-container)]">
              <Crop className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <h2
                id="ocr-crop-modal-title"
                className="truncate text-sm font-semibold text-[var(--m3-on-surface)]"
              >
                Set OCR Crop Area
              </h2>
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close OCR crop editor"
            className="rounded-full p-1.5 text-[var(--m3-on-surface-variant)] transition hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] cursor-pointer disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDraftCrop(null)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[11px] font-semibold transition cursor-pointer ${
                isFullSelected
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <Maximize2 className="h-3 w-3" />
              <span>Full Window</span>
            </button>

            <button
              type="button"
              onClick={() => setDraftCrop({ ...VN_DIALOGUE_CROP_PRESET })}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[11px] font-semibold transition cursor-pointer ${
                isVnSelected
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <MessageSquareText className="h-3 w-3" />
              <span>VN Dialogue</span>
            </button>

            <button
              type="button"
              onClick={() => setDraftCrop({ ...SUBTITLES_CROP_PRESET })}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[11px] font-semibold transition cursor-pointer ${
                isSubSelected
                  ? "bg-[var(--m3-primary)] text-[var(--m3-on-primary)]"
                  : "border border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)]"
              }`}
            >
              <Subtitles className="h-3 w-3" />
              <span>Subtitles</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-medium text-[var(--m3-on-surface)]">
              <input
                type="checkbox"
                aria-label="Binarize"
                checked={draftBinarize}
                onChange={(e) => {
                  const next = e.target.checked;
                  setDraftBinarize(next);
                  void captureFrame(next);
                }}
                className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer"
              />
              <span>Binarize</span>
            </label>

            <button
              type="button"
              disabled={capturing}
              onClick={() => void captureFrame(draftBinarize)}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 text-[11px] font-semibold text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
            >
              {capturing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              <span>Refresh Frame</span>
            </button>
          </div>
        </div>

        {/* Interactive Canvas Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {pauseNotice && (
            <div
              role="status"
              data-testid="ocr-crop-pause-notice"
              className="mb-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
            >
              {pauseNotice}
            </div>
          )}
          {error && (
            <div
              role="alert"
              className="mb-3 rounded-2xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-300"
            >
              {error}
            </div>
          )}

          <div className="flex w-full justify-center">
            <div
              ref={stageRef}
              data-ocr-crop-stage="true"
              onPointerDown={handleStagePointerDown}
              onPointerMove={handleStagePointerMove}
              onPointerUp={handleStagePointerUp}
              onPointerCancel={handleStagePointerUp}
              className={
                previewMeta
                  ? "relative inline-block max-w-full select-none overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-black/80 cursor-crosshair"
                  : "relative mx-auto aspect-video w-full max-h-[52vh] select-none overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-black/80 cursor-crosshair"
              }
            >
              {previewMeta ? (
                <img
                  src={services.getPlayCapturePreviewUrl(
                    previewMeta.frameId + previewSeq,
                  )}
                  alt={`Captured frame of ${source.title}`}
                  draggable={false}
                  className="pointer-events-none block max-h-[52vh] max-w-full h-auto w-auto"
                />
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center text-[var(--m3-on-surface-variant)]">
                  {capturing ? (
                    <Loader2 className="h-7 w-7 animate-spin text-[var(--m3-primary)]" />
                  ) : (
                    <Camera className="h-7 w-7 opacity-50" />
                  )}
                  <p className="text-xs font-medium text-[var(--m3-on-surface)]">
                    {capturing ? "Capturing…" : "No frame"}
                  </p>
                </div>
              )}

            {/* Exterior darkened mask + interactive crop rectangle */}
            {activeBox && (
              <>
                <div
                  data-crop-mask="top"
                  style={{
                    top: 0,
                    left: 0,
                    right: 0,
                    height: `${activeBox.y * 100}%`,
                    backgroundColor: "rgba(0, 0, 0, 0.55)",
                  }}
                  className="pointer-events-none absolute"
                />
                <div
                  data-crop-mask="bottom"
                  style={{
                    top: `${(activeBox.y + activeBox.height) * 100}%`,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    backgroundColor: "rgba(0, 0, 0, 0.55)",
                  }}
                  className="pointer-events-none absolute"
                />
                <div
                  data-crop-mask="left"
                  style={{
                    top: `${activeBox.y * 100}%`,
                    left: 0,
                    width: `${activeBox.x * 100}%`,
                    height: `${activeBox.height * 100}%`,
                    backgroundColor: "rgba(0, 0, 0, 0.55)",
                  }}
                  className="pointer-events-none absolute"
                />
                <div
                  data-crop-mask="right"
                  style={{
                    top: `${activeBox.y * 100}%`,
                    left: `${(activeBox.x + activeBox.width) * 100}%`,
                    right: 0,
                    height: `${activeBox.height * 100}%`,
                    backgroundColor: "rgba(0, 0, 0, 0.55)",
                  }}
                  className="pointer-events-none absolute"
                />

                <div
                  data-ocr-crop-box="true"
                  onPointerDown={handleMovePointerDown}
                  style={{
                    left: `${activeBox.x * 100}%`,
                    top: `${activeBox.y * 100}%`,
                    width: `${activeBox.width * 100}%`,
                    height: `${activeBox.height * 100}%`,
                  }}
                  className="absolute border-2 border-[var(--m3-primary)] bg-transparent shadow-[0_0_0_1px_rgba(0,0,0,0.4)] cursor-move"
                >
                  <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
                    {dimensionLabel}
                  </span>

                  {/* Corner resize handles */}
                  <button
                    type="button"
                    aria-label="Resize top-left corner"
                    data-crop-handle="nw"
                    onPointerDown={(e) => handleResizePointerDown(e, "nw")}
                    className="absolute -left-1.5 -top-1.5 h-3.5 w-3.5 rounded-full border-2 border-white bg-[var(--m3-primary)] shadow cursor-nwse-resize"
                  />
                  <button
                    type="button"
                    aria-label="Resize top-right corner"
                    data-crop-handle="ne"
                    onPointerDown={(e) => handleResizePointerDown(e, "ne")}
                    className="absolute -right-1.5 -top-1.5 h-3.5 w-3.5 rounded-full border-2 border-white bg-[var(--m3-primary)] shadow cursor-nesw-resize"
                  />
                  <button
                    type="button"
                    aria-label="Resize bottom-left corner"
                    data-crop-handle="sw"
                    onPointerDown={(e) => handleResizePointerDown(e, "sw")}
                    className="absolute -bottom-1.5 -left-1.5 h-3.5 w-3.5 rounded-full border-2 border-white bg-[var(--m3-primary)] shadow cursor-nesw-resize"
                  />
                  <button
                    type="button"
                    aria-label="Resize bottom-right corner"
                    data-crop-handle="se"
                    onPointerDown={(e) => handleResizePointerDown(e, "se")}
                    className="absolute -bottom-1.5 -right-1.5 h-3.5 w-3.5 rounded-full border-2 border-white bg-[var(--m3-primary)] shadow cursor-nwse-resize"
                  />
                </div>
              </>
            )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-5 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[var(--m3-on-surface-variant)]">
            <span data-crop-dimensions="true" className="font-semibold text-[var(--m3-on-surface)]">
              {dimensionLabel}
            </span>
            {frameWidth && frameHeight && (
              <span>
                Window: {frameWidth} × {frameHeight} px
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="h-8.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-4 text-xs font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleApply()}
              className="inline-flex h-8.5 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 cursor-pointer disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              <span>Apply Crop</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
