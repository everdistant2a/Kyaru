import type { SeriesLinkCandidate } from "../library/SeriesLinkModal";
import type { BookshelfWork } from "../services/types";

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
