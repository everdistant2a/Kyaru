import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AppServices,
  Series,
  Tag,
  WorkSummary,
} from "../services/types";
import {
  applyJitenSeriesVolumeSync,
  type ApplyJitenSeriesSyncResult,
  type JitenRowAction,
  type JitenVolumeAlignmentRow,
  matchJitenUnitsToWorks,
} from "./jitenVolumeMatcher";
import type { ProposedMetadata } from "./types";

export interface UseJitenSeriesSyncOptions {
  services: AppServices;
  proposed: ProposedMetadata | null;
  existingSeries?: Series | null;
  existingWorks: WorkSummary[];
  existingTags?: Tag[];
  defaultCreateUnmatched?: boolean;
}

export interface UseJitenSeriesSyncReturn {
  alignmentRows: JitenVolumeAlignmentRow[];
  rowActions: Map<number, JitenRowAction>;
  setRowAction: (sortIndex: number, action: JitenRowAction) => void;
  updateSeriesMetadata: boolean;
  setUpdateSeriesMetadata: (v: boolean) => void;
  syncCharacterCounts: boolean;
  setSyncCharacterCounts: (v: boolean) => void;
  downloadVolumeCovers: boolean;
  setDownloadVolumeCovers: (v: boolean) => void;
  overwriteExistingCovers: boolean;
  setOverwriteExistingCovers: (v: boolean) => void;
  overwriteVolumeTitles: boolean;
  setOverwriteVolumeTitles: (v: boolean) => void;
  applying: boolean;
  progress: { completed: number; total: number } | null;
  matchedCount: number;
  createCount: number;
  skipCount: number;
  applySync: (override?: {
    newSeriesTitle?: string;
    newSeriesVariant?: string;
  }) => Promise<ApplyJitenSeriesSyncResult>;
}

/**
 * Shared React hook for Jiten multi-volume alignment and sync state,
 * reused across `DiffMergeModal` and `SeriesJitenModal`.
 */
export function useJitenSeriesSync(
  opts: UseJitenSeriesSyncOptions,
): UseJitenSeriesSyncReturn {
  const {
    services,
    proposed,
    existingSeries,
    existingWorks,
    existingTags,
    defaultCreateUnmatched = true,
  } = opts;

  const [rowActions, setRowActions] = useState<Map<number, JitenRowAction>>(
    () => new Map(),
  );
  const [updateSeriesMetadata, setUpdateSeriesMetadata] = useState(true);
  const [syncCharacterCounts, setSyncCharacterCounts] = useState(true);
  const [downloadVolumeCovers, setDownloadVolumeCovers] = useState(true);
  const [overwriteExistingCovers, setOverwriteExistingCovers] = useState(false);
  const [overwriteVolumeTitles, setOverwriteVolumeTitles] = useState(false);
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);

  const alignmentRows = useMemo(() => {
    if (!proposed || proposed.provider !== "jiten" || proposed.units.length === 0) {
      return [];
    }
    return matchJitenUnitsToWorks(proposed, existingWorks, {
      seriesTitle: existingSeries?.title,
      targetSeriesUid: existingSeries?.uid,
    });
  }, [proposed, existingWorks, existingSeries?.title, existingSeries?.uid]);

  useEffect(() => {
    if (alignmentRows.length === 0) {
      setRowActions(new Map());
      return;
    }
    const next = new Map<number, JitenRowAction>();
    for (const row of alignmentRows) {
      if (row.matchedWorkUid) {
        next.set(row.unit.sortIndex, {
          kind: "existing",
          workUid: row.matchedWorkUid,
        });
      } else if (defaultCreateUnmatched) {
        next.set(row.unit.sortIndex, { kind: "create" });
      } else {
        next.set(row.unit.sortIndex, { kind: "skip" });
      }
    }
    setRowActions(next);
  }, [alignmentRows, defaultCreateUnmatched]);

  const setRowAction = useCallback(
    (sortIndex: number, action: JitenRowAction) => {
      setRowActions((prev) => {
        const next = new Map(prev);
        next.set(sortIndex, action);
        return next;
      });
    },
    [],
  );

  const { matchedCount, createCount, skipCount } = useMemo(() => {
    let matched = 0;
    let create = 0;
    let skip = 0;
    for (const row of alignmentRows) {
      const action = rowActions.get(row.unit.sortIndex);
      if (!action || action.kind === "skip") {
        skip += 1;
      } else if (action.kind === "existing") {
        matched += 1;
      } else {
        create += 1;
      }
    }
    return { matchedCount: matched, createCount: create, skipCount: skip };
  }, [alignmentRows, rowActions]);

  const applySync = useCallback(
    async (override?: {
      newSeriesTitle?: string;
      newSeriesVariant?: string;
    }): Promise<ApplyJitenSeriesSyncResult> => {
      if (!proposed) {
        throw new Error("No Jiten deck selected.");
      }
      setApplying(true);
      setProgress({ completed: 0, total: Math.max(1, alignmentRows.length) });
      try {
        const rows = alignmentRows.map((alignment) => ({
          alignment,
          action: rowActions.get(alignment.unit.sortIndex) ?? { kind: "skip" as const },
        }));
        return await applyJitenSeriesVolumeSync({
          services,
          proposed,
          existingSeries,
          newSeriesTitle: override?.newSeriesTitle,
          newSeriesVariant: override?.newSeriesVariant,
          existingWorks,
          existingTags,
          rows,
          updateSeriesMetadata,
          syncCharacterCounts,
          downloadVolumeCovers,
          overwriteExistingCovers,
          overwriteVolumeTitles,
          onProgress: (completed, total) => setProgress({ completed, total }),
        });
      } finally {
        setApplying(false);
        setProgress(null);
      }
    },
    [
      alignmentRows,
      downloadVolumeCovers,
      existingSeries,
      existingTags,
      existingWorks,
      overwriteExistingCovers,
      overwriteVolumeTitles,
      proposed,
      rowActions,
      services,
      syncCharacterCounts,
      updateSeriesMetadata,
    ],
  );

  return {
    alignmentRows,
    rowActions,
    setRowAction,
    updateSeriesMetadata,
    setUpdateSeriesMetadata,
    syncCharacterCounts,
    setSyncCharacterCounts,
    downloadVolumeCovers,
    setDownloadVolumeCovers,
    overwriteExistingCovers,
    setOverwriteExistingCovers,
    overwriteVolumeTitles,
    setOverwriteVolumeTitles,
    applying,
    progress,
    matchedCount,
    createCount,
    skipCount,
    applySync,
  };
}
