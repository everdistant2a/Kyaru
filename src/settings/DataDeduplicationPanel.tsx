import { useState } from "react";
import {
  CheckCircle2,
  Loader2,
  Search,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type {
  AppServices,
  DeduplicateApplyResult,
  DeduplicateOptions,
  DeduplicateScanResult,
} from "../services/types";

interface DataDeduplicationPanelProps {
  services: AppServices;
  onDataChanged?: () => void;
}

const DEFAULT_OPTIONS: DeduplicateOptions = {
  sessions: true,
  readingEvents: true,
  lookupEvents: true,
  miningEvents: true,
  milestones: true,
  mergeDuplicateWorks: false,
};

export function DataDeduplicationPanel({
  services,
  onDataChanged,
}: DataDeduplicationPanelProps) {
  const [scanning, setScanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [scan, setScan] = useState<DeduplicateScanResult | null>(null);
  const [options, setOptions] = useState<DeduplicateOptions>(DEFAULT_OPTIONS);
  const [result, setResult] = useState<DeduplicateApplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleScan = async () => {
    setScanning(true);
    setError(null);
    setResult(null);
    try {
      const res = await services.scanDataDuplicates();
      setScan(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const selectedCount = scan
    ? (options.sessions ? scan.duplicateSessions : 0) +
      (options.readingEvents ? scan.duplicateReadingEvents : 0) +
      (options.lookupEvents ? scan.duplicateLookupEvents : 0) +
      (options.miningEvents ? scan.duplicateMiningEvents : 0) +
      (options.milestones ? scan.duplicateMilestones : 0) +
      (options.mergeDuplicateWorks ? scan.duplicateWorksCount : 0)
    : 0;

  const handleApply = async () => {
    if (!scan || selectedCount === 0) return;
    setApplying(true);
    setError(null);
    try {
      const applied = await services.applyDataDeduplication(options);
      setResult(applied);
      const refreshed = await services.scanDataDuplicates();
      setScan(refreshed);
      if (applied.totalRemoved > 0) {
        onDataChanged?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <section className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--m3-on-surface)]">
            <Sparkles className="h-4 w-4 text-[var(--m3-primary)]" />
            <span>Duplicate Data Cleanup</span>
          </div>
          <p className="text-xs text-[var(--m3-on-surface-variant)]">
            Scan for duplicate sessions, events, milestones, or case-variant
            works caused by repeated imports. An automatic emergency ZIP backup
            is created before anything is removed.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleScan()}
          disabled={scanning || applying}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3.5 text-xs font-medium text-[var(--m3-on-surface)] hover:bg-[var(--m3-surface-high)] disabled:opacity-50"
        >
          {scanning ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Search className="h-3.5 w-3.5" />
          )}
          <span>{scan ? "Re-scan" : "Scan for Duplicates"}</span>
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {result && (
        <div className="flex items-start gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-0.5">
            <div className="font-medium">
              Removed {result.totalRemoved} duplicate item
              {result.totalRemoved === 1 ? "" : "s"} (
              {result.removedSessions} sessions, {result.removedReadingEvents}{" "}
              reading events, {result.removedLookupEvents} lookups,{" "}
              {result.removedMiningEvents} mining events,{" "}
              {result.removedMilestones} milestones
              {result.mergedWorks > 0
                ? `, ${result.mergedWorks} merged works`
                : ""}
              ).
            </div>
            {result.emergencyBackupFilename && (
              <div className="text-[11px] opacity-90">
                Emergency backup saved:{" "}
                <code className="font-mono">
                  {result.emergencyBackupFilename}
                </code>
              </div>
            )}
          </div>
        </div>
      )}

      {scan && scan.totalDuplicates === 0 && !result && (
        <div className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-3 py-2.5 text-xs text-[var(--m3-on-surface-variant)]">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          <span>No duplicate records detected in your library.</span>
        </div>
      )}

      {scan && scan.totalDuplicates > 0 && (
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3.5 text-xs">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(
              [
                {
                  key: "sessions",
                  label: "Duplicate Sessions",
                  count: scan.duplicateSessions,
                },
                {
                  key: "readingEvents",
                  label: "Duplicate Reading Events",
                  count: scan.duplicateReadingEvents,
                },
                {
                  key: "lookupEvents",
                  label: "Duplicate Lookup Events",
                  count: scan.duplicateLookupEvents,
                },
                {
                  key: "miningEvents",
                  label: "Duplicate Mining Events",
                  count: scan.duplicateMiningEvents,
                },
                {
                  key: "milestones",
                  label: "Duplicate Milestones",
                  count: scan.duplicateMilestones,
                },
                {
                  key: "mergeDuplicateWorks",
                  label: "Merge Case/Whitespace Duplicate Works",
                  count: scan.duplicateWorksCount,
                },
              ] as const
            ).map(({ key, label, count }) => (
              <label
                key={key}
                className={`flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-3 py-2 ${
                  count === 0 ? "opacity-50" : "cursor-pointer"
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={count === 0}
                    checked={options[key]}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        [key]: e.target.checked,
                      }))
                    }
                  />
                  <span className="text-[var(--m3-on-surface)]">{label}</span>
                </span>
                <span className="rounded-full bg-[var(--m3-surface-high)] px-2 py-0.5 font-mono text-[11px] font-semibold">
                  {count}
                </span>
              </label>
            ))}
          </div>

          {scan.sessionSamples.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                Sample duplicate sessions
              </div>
              <div className="max-h-32 space-y-1 overflow-y-auto">
                {scan.sessionSamples.map((s, idx) => (
                  <div
                    key={`${s.anchorDate}-${s.workTitle}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[var(--m3-surface-low)] px-2.5 py-1 text-[11px]"
                  >
                    <span className="truncate text-[var(--m3-on-surface)]">
                      {s.anchorDate} · {s.workTitle || "(untitled)"}
                    </span>
                    <span className="shrink-0 font-mono text-[var(--m3-on-surface-variant)]">
                      +{s.duplicateCount} extra
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {scan.duplicateWorkGroups.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[var(--m3-on-surface-variant)]">
                Duplicate work groups (kept ← merged)
              </div>
              <div className="max-h-28 space-y-1 overflow-y-auto">
                {scan.duplicateWorkGroups.map((g) => (
                  <div
                    key={g.keepWorkUid}
                    className="truncate rounded-lg bg-[var(--m3-surface-low)] px-2.5 py-1 text-[11px] text-[var(--m3-on-surface)]"
                  >
                    <strong>{g.keepTitle}</strong> ← {g.mergeTitles.join(", ")}{" "}
                    <span className="text-[var(--m3-on-surface-variant)]">
                      ({g.category})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={applying || selectedCount === 0}
              onClick={() => void handleApply()}
              className="inline-flex h-8 items-center gap-1.5 rounded-full bg-[var(--m3-primary)] px-4 text-xs font-medium text-[var(--m3-on-primary)] disabled:opacity-50"
            >
              {applying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                Deduplicate Selected ({selectedCount})
              </span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
