import {
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  SubtitleAnnotationKind,
  SubtitleTokenAnnotation,
} from "../services/types";
import type {
  SubtitleObscureMode,
  WatchPortablePrefs,
} from "./watchPreferences";

export interface VideoSubtitleOverlayProps {
  primaryText: string | null;
  primaryAnnotations?: SubtitleTokenAnnotation[];
  secondaryText: string | null;
  isPlaying: boolean;
  lookupOpen: boolean;
  oscVisible: boolean;
  prefs: WatchPortablePrefs;
  overlayRef?: RefObject<HTMLDivElement | null>;
  onPrimaryMouseMove?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onPrimaryMouseUp?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onPrimaryClick?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onTokenClick?: (ann: SubtitleTokenAnnotation) => void;
}

const OUTLINE_TEXT_SHADOW =
  "0 1px 2px rgba(0,0,0,0.95), 0 -1px 2px rgba(0,0,0,0.95), 1px 0 2px rgba(0,0,0,0.95), -1px 0 2px rgba(0,0,0,0.95)";

function overlayAnnotationClass(kind: SubtitleAnnotationKind): string {
  switch (kind) {
    case "lapsed_anki":
      return "border-b-2 border-solid border-rose-500/90 hover:bg-rose-500/20";
    case "lookup_leech":
      return "border-b-2 border-dashed border-amber-400/90 hover:bg-amber-400/20";
    case "i1_target":
      return "border-b-2 border-dotted border-sky-400/90 hover:bg-sky-400/20";
  }
}

function annotationTitle(tok: SubtitleTokenAnnotation): string {
  const head =
    tok.reading && tok.reading !== tok.headword
      ? `${tok.headword} (${tok.reading})`
      : tok.headword;
  switch (tok.kind) {
    case "lapsed_anki":
      return `${head} — Anki lapsed (${tok.lapses} lapse${tok.lapses === 1 ? "" : "s"}, ${tok.intervalDays}d interval)`;
    case "lookup_leech":
      return `${head} — Lookup leech (${tok.lookupCount} lookups)`;
    case "i1_target":
      return `${head} — i+1 target`;
  }
}

function renderAnnotatedPrimaryText(
  text: string,
  annotations: SubtitleTokenAnnotation[] | undefined,
  showHints: boolean,
  onTokenClick?: (ann: SubtitleTokenAnnotation) => void,
): ReactNode {
  if (!showHints || !annotations || annotations.length === 0) {
    return text;
  }

  const valid = [...annotations]
    .filter(
      (t) =>
        t.startUtf16 >= 0 &&
        t.endUtf16 > t.startUtf16 &&
        t.endUtf16 <= text.length,
    )
    .sort((a, b) => a.startUtf16 - b.startUtf16);

  if (valid.length === 0) {
    return text;
  }

  const nodes: ReactNode[] = [];
  let cursor = 0;

  for (const tok of valid) {
    if (tok.startUtf16 < cursor) continue;
    if (tok.startUtf16 > cursor) {
      nodes.push(text.slice(cursor, tok.startUtf16));
    }
    const slice = text.slice(tok.startUtf16, tok.endUtf16);
    const tip = annotationTitle(tok);
    nodes.push(
      <span
        key={`${tok.startUtf16}-${tok.endUtf16}-${tok.kind}`}
        data-annotation-kind={tok.kind}
        title={tip}
        onClick={(e) => {
          const sel =
            typeof window !== "undefined"
              ? window.getSelection()?.toString().trim()
              : "";
          if (sel) return;
          if (onTokenClick) {
            e.stopPropagation();
            onTokenClick(tok);
          }
        }}
        className={`cursor-pointer rounded-sm transition-colors ${overlayAnnotationClass(tok.kind)}`}
      >
        {slice}
      </span>,
    );
    cursor = tok.endUtf16;
  }

  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }

  return nodes;
}

function isSubtitleRevealed(
  mode: SubtitleObscureMode,
  revealOnInteraction: boolean,
  hovered: boolean,
  tapped: boolean,
  isPlaying: boolean,
  lookupOpen: boolean,
): boolean {
  if (mode === "none") return true;
  if (!revealOnInteraction) return false;
  return hovered || tapped || !isPlaying || lookupOpen;
}

export function VideoSubtitleOverlay({
  primaryText,
  primaryAnnotations,
  secondaryText,
  isPlaying,
  lookupOpen,
  oscVisible,
  prefs,
  overlayRef,
  onPrimaryMouseMove,
  onPrimaryMouseUp,
  onPrimaryClick,
  onTokenClick,
}: VideoSubtitleOverlayProps) {
  const [primaryHovered, setPrimaryHovered] = useState(false);
  const [primaryTapped, setPrimaryTapped] = useState(false);
  const [secondaryHovered, setSecondaryHovered] = useState(false);
  const [secondaryTapped, setSecondaryTapped] = useState(false);

  // Reset per-line tap peeks when subtitle text changes
  useEffect(() => {
    setPrimaryTapped(false);
  }, [primaryText]);

  useEffect(() => {
    setSecondaryTapped(false);
  }, [secondaryText]);

  const hasPrimary = Boolean(primaryText && primaryText.trim().length > 0);
  const hasSecondary = Boolean(secondaryText && secondaryText.trim().length > 0);

  const primaryRevealed = isSubtitleRevealed(
    prefs.primaryObscure,
    prefs.revealOnInteraction,
    primaryHovered,
    primaryTapped,
    isPlaying,
    lookupOpen,
  );
  const secondaryRevealed = isSubtitleRevealed(
    prefs.secondaryObscure,
    prefs.revealOnInteraction,
    secondaryHovered,
    secondaryTapped,
    isPlaying,
    lookupOpen,
  );

  const bgAlpha = Math.max(0, Math.min(100, prefs.subBgOpacity)) / 100;
  const pillBgColor = `rgba(0, 0, 0, ${bgAlpha.toFixed(2)})`;
  const secondaryBgColor = `rgba(0, 0, 0, ${(bgAlpha * 0.85).toFixed(2)})`;
  const textShadow = prefs.subOutline ? OUTLINE_TEXT_SHADOW : undefined;
  const bottomPx = (oscVisible ? 92 : 24) + Math.max(0, prefs.subBottomOffsetPx);
  const secondaryFontSize = Math.max(
    10,
    Math.round(prefs.subFontSize * prefs.secondaryFontScale),
  );

  const primaryContent = useMemo(
    () =>
      primaryText
        ? renderAnnotatedPrimaryText(
            primaryText,
            primaryAnnotations,
            prefs.showOverlayTokenHints,
            onTokenClick,
          )
        : null,
    [
      primaryText,
      primaryAnnotations,
      prefs.showOverlayTokenHints,
      onTokenClick,
    ],
  );

  if (!hasPrimary && !hasSecondary) {
    return null;
  }

  const renderSecondaryPill = () => {
    if (!hasSecondary || !secondaryText) return null;
    const isHidden = prefs.secondaryObscure === "hide" && !secondaryRevealed;
    const isBlurred = prefs.secondaryObscure === "blur" && !secondaryRevealed;

    if (isHidden && !prefs.revealOnInteraction) {
      return null;
    }

    return (
      <div
        data-testid="video-subtitle-secondary"
        data-subtitle-overlay="true"
        data-obscure-mode={prefs.secondaryObscure}
        data-revealed={secondaryRevealed ? "true" : "false"}
        data-secondary-anchor={prefs.secondaryAnchor}
        onMouseEnter={() => setSecondaryHovered(true)}
        onMouseLeave={() => setSecondaryHovered(false)}
        onClick={(e) => {
          e.stopPropagation();
          if (prefs.secondaryObscure !== "none" && prefs.revealOnInteraction) {
            setSecondaryTapped((prev) => !prev);
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
        }}
        style={{
          fontSize: `${secondaryFontSize}px`,
          backgroundColor: isHidden ? "rgba(0, 0, 0, 0.28)" : secondaryBgColor,
          textShadow: isHidden ? undefined : textShadow,
          filter: isBlurred ? "blur(6px)" : undefined,
        }}
        className={`pointer-events-auto max-w-3xl rounded-lg px-3.5 py-1.5 text-center font-medium leading-snug shadow-lg backdrop-blur-sm transition-[filter,opacity,background-color] duration-150 ${
          isHidden
            ? "cursor-pointer select-none border border-white/15 text-transparent"
            : isBlurred
              ? "cursor-pointer select-none text-white/90"
              : "cursor-text select-text text-white/90"
        }`}
        aria-label={isHidden ? "Reveal hidden secondary subtitle" : undefined}
      >
        {secondaryText}
      </div>
    );
  };

  const renderPrimaryPill = () => {
    if (!hasPrimary || !primaryText) return null;
    const isHidden = prefs.primaryObscure === "hide" && !primaryRevealed;
    const isBlurred = prefs.primaryObscure === "blur" && !primaryRevealed;

    if (isHidden && !prefs.revealOnInteraction) {
      return null;
    }

    return (
      <div
        ref={overlayRef}
        lang="ja"
        data-testid="video-subtitle-primary"
        data-subtitle-overlay="true"
        data-obscure-mode={prefs.primaryObscure}
        data-revealed={primaryRevealed ? "true" : "false"}
        onMouseEnter={() => setPrimaryHovered(true)}
        onMouseLeave={() => setPrimaryHovered(false)}
        onMouseMove={onPrimaryMouseMove}
        onMouseUp={onPrimaryMouseUp}
        onClick={(e) => {
          e.stopPropagation();
          if (
            prefs.primaryObscure !== "none" &&
            !primaryRevealed &&
            prefs.revealOnInteraction
          ) {
            setPrimaryTapped(true);
            return;
          }
          onPrimaryClick?.(e);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
        }}
        style={{
          fontSize: `${prefs.subFontSize}px`,
          backgroundColor: isHidden ? "rgba(0, 0, 0, 0.28)" : pillBgColor,
          textShadow: isHidden ? undefined : textShadow,
          filter: isBlurred ? "blur(7px)" : undefined,
        }}
        className={`pointer-events-auto max-w-4xl whitespace-pre-wrap rounded-xl px-4 py-2 text-center font-semibold leading-relaxed shadow-xl backdrop-blur-sm transition-[filter,opacity,background-color] duration-150 ${
          isHidden
            ? "cursor-pointer select-none border border-white/15 text-transparent"
            : isBlurred
              ? "cursor-pointer select-none text-white"
              : "cursor-text select-text text-white"
        }`}
        aria-label={isHidden ? "Reveal hidden primary subtitle" : undefined}
      >
        {primaryContent}
      </div>
    );
  };

  const showTopSecondary = hasSecondary && prefs.secondaryAnchor === "top";
  const showStackedSecondary =
    hasSecondary && prefs.secondaryAnchor === "above_primary";

  return (
    <>
      {showTopSecondary && (
        <div
          data-subtitle-overlay="true"
          className="pointer-events-none absolute inset-x-4 top-4 z-10 flex justify-center"
        >
          {renderSecondaryPill()}
        </div>
      )}

      {(hasPrimary || showStackedSecondary) && (
        <div
          data-subtitle-overlay="true"
          data-testid="video-subtitle-bottom-stack"
          style={{ bottom: `${bottomPx}px` }}
          className="pointer-events-none absolute inset-x-4 z-10 flex flex-col items-center gap-1.5 transition-[bottom] duration-200"
        >
          {showStackedSecondary && renderSecondaryPill()}
          {renderPrimaryPill()}
        </div>
      )}
    </>
  );
}
