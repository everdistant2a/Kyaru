import { useMemo } from "react";
import {
  SeriesLinkModal,
  type SeriesLinkCandidate,
} from "../library/SeriesLinkModal";
import {
  detectBookshelfGrouping,
  extractSeriesStem,
} from "../reader/epub/bookshelfGrouping";
import type { AppServices, BookshelfWork, Series } from "../services/types";

export interface BookshelfSeriesLinkedResult {
  targetWorkUid: string;
  seriesUid: string;
  seriesTitle: string;
  linkedCount: number;
}

export interface BookshelfSeriesModalProps {
  services: AppServices;
  selectedBooks: BookshelfWork[];
  allBooks?: BookshelfWork[];
  onLinked: (result: BookshelfSeriesLinkedResult) => void;
  onClose: () => void;
}

export function suggestSeriesTitle(books: BookshelfWork[]): string {
  if (books.length === 0) return "";
  const grouping = detectBookshelfGrouping(
    books.map((b) => ({
      title: b.title,
      suggestedWorkTitle: b.title,
      suggestedNumberLabel: b.units[0]?.numberLabel ?? "1",
      matchedWorkUid: null,
    })),
  );
  const candidate = grouping.suggestedBookshelfName.trim();
  if (candidate) return candidate;
  const fallbackStem = extractSeriesStem(books[0].title).stem.trim();
  return fallbackStem || books[0].title.trim();
}

export function flattenBookshelfToSeriesCandidates(
  selectedBooks: BookshelfWork[],
): { candidates: SeriesLinkCandidate[]; initialSeriesUid: string | null } {
  const byWorkUid = new Map<string, SeriesLinkCandidate>();
  let initialSeriesUid: string | null = null;

  for (const book of selectedBooks) {
    if (book.kind === "series" && book.seriesUid && !initialSeriesUid) {
      initialSeriesUid = book.seriesUid;
    }
    if (book.units.length > 0) {
      for (const unit of book.units) {
        if (byWorkUid.has(unit.workUid)) continue;
        byWorkUid.set(unit.workUid, {
          workUid: unit.workUid,
          title: unit.workTitle?.trim() || unit.title?.trim() || book.title,
          variant: book.variant,
          coverBlobSha256: unit.coverBlobSha256 ?? book.coverBlobSha256,
          seriesUid: book.seriesUid,
          seriesOrder: unit.seriesOrder,
          seriesLabel: unit.seriesLabel || undefined,
        });
      }
    } else if (book.kind === "work" && !byWorkUid.has(book.uid)) {
      byWorkUid.set(book.uid, {
        workUid: book.uid,
        title: book.title,
        variant: book.variant,
        coverBlobSha256: book.coverBlobSha256,
        seriesUid: book.seriesUid,
      });
    }
  }

  return {
    candidates: Array.from(byWorkUid.values()),
    initialSeriesUid,
  };
}

/**
 * Non-destructive Option S1 delegation to the shared `SeriesLinkModal`.
 * Replaces the legacy `mergeWorks` loop so every linked book retains its own
 * Media card, cover, sessions, speed, and vocabulary stats.
 */
export function BookshelfSeriesModal({
  services,
  selectedBooks,
  onLinked,
  onClose,
}: BookshelfSeriesModalProps) {
  const { candidates, initialSeriesUid } = useMemo(
    () => flattenBookshelfToSeriesCandidates(selectedBooks),
    [selectedBooks],
  );

  return (
    <SeriesLinkModal
      services={services}
      open={candidates.length > 0}
      candidates={candidates}
      initialSeriesUid={initialSeriesUid}
      onClose={onClose}
      onSaved={(series: Series) => {
        onLinked({
          targetWorkUid: series.uid,
          seriesUid: series.uid,
          seriesTitle: series.title,
          linkedCount: candidates.length,
        });
      }}
    />
  );
}
