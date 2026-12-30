import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { Camera, Crop, Loader2, Maximize2, MessageSquareText } from "lucide-react";
import type {
  AppServices,
  CapturePreviewSnapshot,
  CaptureSourceInfo,
  NormalizedRect,
} from "../services/types";

export interface CapturePreviewPanelProps {
  services: AppServices;
  source: CaptureSourceInfo;
  ocrRegionNorm: NormalizedRect;
  ocrBinarize: boolean;
  disabled?: boolean;
  onChangeOcrRegionNorm: (rect: NormalizedRect) => void;
  onChangeOcrBinarize: (binarize: boolean) => void;
}

export const FULL_FRAME_CROP: NormalizedRect = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
};

export const VN_DIALOGUE_PRESET_CROP: NormalizedRect = {
  x: 0.05,
  y: 0.68,
  width: 0.9,
  height: 0.28,
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

function dragToNormalizedRect(drag: DragState): NormalizedRect {
  const minX = Math.min(drag.startX, drag.currentX);
  const minY = Math.min(drag.startY, drag.currentY);
  const maxX = Math.max(drag.startX, drag.currentX);
  const maxY = Math.max(drag.startY, drag.currentY);
  return {
    x: round3(clamp01(minX)),
    y: round3(clamp01(minY)),
    width: round3(clamp01(maxX - minX)),
    height: round3(clamp01(maxY - minY)),
  };
}

export function CapturePreviewPanel({
  services,
  source,
  ocrRegionNorm,
  ocrBinarize,
  disabled = false,
  onChangeOcrRegionNorm,
  onChangeOcrBinarize,
}: CapturePreviewPanelProps) {
  const [previewMeta, setPreviewMeta] = useState<CapturePreviewSnapshot | null>(
    null,
  );
  const [previewSeq, setPreviewSeq] = useState(1);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void services
      .getPlayCapturePreviewMeta()
      .then((meta) => {
        if (!active || !mountedRef.current) return;
        if (meta && meta.sourceId === source.id) {
          setPreviewMeta(meta);
          setPreviewSeq((n) => n + 1);
        } else {
          setPreviewMeta(null);
        }
      })
      .catch(() => {
        if (active && mountedRef.current) {
          setPreviewMeta(null);
        }
      });
    return () => {
      active = false;
    };
  }, [services, source.id]);

  const handleCaptureFrame = useCallback(async () => {
    if (capturing) return;
    setCapturing(true);
    setError(null);
    try {
      const snap = await services.capturePlaySourceFrame({
        sourceId: source.id,
        crop: null,
        binarize: ocrBinarize,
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
  }, [capturing, ocrBinarize, services, source.id]);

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

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore in environments without pointer capture
    }
    setDrag({
      pointerId: e.pointerId,
      startX: pt.x,
      startY: pt.y,
      currentX: pt.x,
      currentY: pt.y,
    });
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    setDrag((prev) =>
      prev && prev.pointerId === e.pointerId
        ? { ...prev, currentX: pt.x, currentY: pt.y }
        : prev,
    );
  };

  const finishDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointerId !== e.pointerId) return;
    const pt = toNormalizedPoint(e.clientX, e.clientY);
    const finalDrag = pt ? { ...drag, currentX: pt.x, currentY: pt.y } : drag;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore in environments without pointer capture
    }
    setDrag(null);
    const nextRect = dragToNormalizedRect(finalDrag);
    if (nextRect.width >= 0.02 && nextRect.height >= 0.02) {
      onChangeOcrRegionNorm(nextRect);
    }
  };

  const activeBox = drag ? dragToNormalizedRect(drag) : ocrRegionNorm;
  const hasPreview = Boolean(previewMeta && previewMeta.sourceId === source.id);

  return (
    <div
      aria-label="Capture Preview"
      className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-4 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Crop className="h-3.5 w-3.5 shrink-0 text-[var(--m3-primary)]" />
          <span className="truncate font-semibold text-[var(--m3-on-surface)]">
            Capture Preview &amp; OCR Crop
          </span>
          <span className="truncate text-[11px] text-[var(--m3-on-surface-variant)]">
            {source.title}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChangeOcrRegionNorm(FULL_FRAME_CROP)}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
          >
            <Maximize2 className="h-3 w-3" />
            <span>Reset Full Frame</span>
          </button>

          <button
            type="button"
            disabled={disabled}
            onClick={() => onChangeOcrRegionNorm(VN_DIALOGUE_PRESET_CROP)}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)] transition hover:bg-[var(--m3-surface-high)] disabled:opacity-50 cursor-pointer"
          >
            <MessageSquareText className="h-3 w-3" />
            <span>VN Dialogue Preset</span>
          </button>

          <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 text-[11px] font-medium text-[var(--m3-on-surface)]">
            <input
              type="checkbox"
              checked={ocrBinarize}
              disabled={disabled}
              onChange={(e) => onChangeOcrBinarize(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-default"
            />
            <span>Binarize text for OCR</span>
          </label>

          <button
            type="button"
            disabled={capturing}
            onClick={() => void handleCaptureFrame()}
            className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-3 text-[11px] font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
          >
            {capturing ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Camera className="h-3 w-3" />
            )}
            <span>Capture Frame</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          {error}
        </div>
      )}

      {/* Interactive Preview Stage */}
      <div
        ref={stageRef}
        data-preview-stage="true"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        className={`relative aspect-video w-full select-none overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black/70 ${
          disabled ? "cursor-default" : "cursor-crosshair"
        }`}
      >
        {hasPreview ? (
          <img
            src={services.getPlayCapturePreviewUrl(previewSeq)}
            alt={`Captured frame of ${source.title}`}
            draggable={false}
            className="h-full w-full object-contain pointer-events-none"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center text-[var(--m3-on-surface-variant)]">
            <Camera className="h-7 w-7 opacity-50" />
            <p className="text-xs font-medium text-[var(--m3-on-surface)]">
              No captured frame yet for {source.title}
            </p>
            <p className="text-[11px]">
              Click <span className="font-semibold">Capture Frame</span> to inspect
              the window and drag to adjust the OCR dialogue crop box.
            </p>
          </div>
        )}

        {/* Normalized OCR Crop Overlay */}
        <div
          data-ocr-crop-box="true"
          style={{
            left: `${activeBox.x * 100}%`,
            top: `${activeBox.y * 100}%`,
            width: `${activeBox.width * 100}%`,
            height: `${activeBox.height * 100}%`,
          }}
          className="pointer-events-none absolute border-2 border-[var(--m3-primary)] bg-[var(--m3-primary)]/15 shadow-xs"
        >
          <span className="absolute left-1 top-1 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-white">
            OCR Crop
          </span>
        </div>
      </div>

      {/* Compact Metadata Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--m3-on-surface-variant)]">
        <div className="flex flex-wrap items-center gap-3 font-mono">
          <span>
            Crop: x={ocrRegionNorm.x.toFixed(2)} y={ocrRegionNorm.y.toFixed(2)} w=
            {ocrRegionNorm.width.toFixed(2)} h={ocrRegionNorm.height.toFixed(2)}
          </span>
          {previewMeta && previewMeta.sourceId === source.id && (
            <>
              <span>
                Frame: {previewMeta.width}×{previewMeta.height}
              </span>
              <span>Latency: {previewMeta.totalMs.toFixed(1)} ms</span>
            </>
          )}
        </div>
        <span>Drag on preview to set OCR dialogue region</span>
      </div>
    </div>
  );
}
