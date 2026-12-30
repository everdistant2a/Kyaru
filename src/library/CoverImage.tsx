import { useEffect, useState } from "react";
import type { AppServices } from "../services/types";

interface CoverImageProps {
  services: AppServices;
  sha256: string | null | undefined;
  title: string;
  className?: string;
  roundedClassName?: string;
  blurNsfw?: boolean;
}

export function CoverImage({
  services,
  sha256,
  title,
  className = "h-24 w-16",
  roundedClassName = "rounded-2xl",
  blurNsfw = false,
}: CoverImageProps) {
  const [src, setSrc] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    setRevealed(false);
  }, [sha256, blurNsfw]);

  useEffect(() => {
    let active = true;
    if (!sha256) {
      setSrc(null);
      return;
    }
    void services
      .loadCoverUrl(sha256)
      .then((resolved) => {
        if (active) setSrc(resolved);
      })
      .catch(() => {
        if (active) setSrc(null);
      });
    return () => {
      active = false;
    };
  }, [services, sha256]);

  if (src) {
    const isBlurred = blurNsfw && !revealed;
    if (blurNsfw) {
      return (
        <div
          className={`relative shrink-0 overflow-hidden ${roundedClassName} bg-[var(--m3-surface-high)] ${className}`}
          data-nsfw-blurred={isBlurred ? "true" : "false"}
        >
          <img
            src={src}
            alt={`${title} cover`}
            loading="lazy"
            className={`h-full w-full object-cover transition duration-200 ${
              isBlurred ? "scale-110 blur-xl brightness-75" : ""
            }`}
          />
          {isBlurred && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setRevealed(true);
              }}
              aria-label={`Reveal NSFW cover for ${title}`}
              className="absolute inset-0 flex items-center justify-center bg-black/35 text-[11px] font-semibold text-white backdrop-blur-[2px] transition hover:bg-black/45 cursor-pointer"
            >
              <span className="rounded-full bg-black/70 px-2.5 py-1">
                NSFW · Click to reveal
              </span>
            </button>
          )}
        </div>
      );
    }
    return (
      <img
        src={src}
        alt={`${title} cover`}
        loading="lazy"
        className={`shrink-0 ${roundedClassName} bg-[var(--m3-surface-high)] object-cover ${className}`}
      />
    );
  }

  const glyph = title.trim().slice(0, 1).toUpperCase() || "K";
  return (
    <div
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center ${roundedClassName} bg-[var(--m3-surface-high)] text-sm font-bold text-[var(--m3-on-surface-variant)] ${className}`}
    >
      {glyph}
    </div>
  );
}
