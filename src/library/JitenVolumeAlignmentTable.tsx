import type {
  JitenRowAction,
  JitenVolumeAlignmentRow,
  JitenVolumeMatchReason,
} from "../importers/jitenVolumeMatcher";
import type { WorkSummary } from "../services/types";

export interface JitenVolumeAlignmentTableProps {
  alignments: JitenVolumeAlignmentRow[];
  actionsBySortIndex: Record<number, JitenRowAction>;
  memberWorks?: WorkSummary[];
  unlinkedWorks?: WorkSummary[];
  onRowActionChange: (sortIndex: number, next: JitenRowAction) => void;
}

export function formatJitenMatchReasonShort(
  reason: JitenVolumeMatchReason | null,
): string {
  switch (reason) {
    case "linked_deck":
      return "Linked deck";
    case "volume_number":
      return "Vol. #";
    case "part_label":
      return "Part";
    case "title_match":
      return "Title";
    default:
      return "—";
  }
}

export function encodeJitenActionValue(action: JitenRowAction): string {
  if (action.kind === "existing") return `work:${action.workUid}`;
  return action.kind;
}

export function decodeJitenActionValue(raw: string): JitenRowAction {
  if (raw.startsWith("work:")) {
    return { kind: "existing", workUid: raw.slice("work:".length) };
  }
  if (raw === "create") return { kind: "create" };
  return { kind: "skip" };
}

export function applyExclusiveJitenRowAction(
  prev: Record<number, JitenRowAction>,
  sortIndex: number,
  next: JitenRowAction,
): Record<number, JitenRowAction> {
  const updated: Record<number, JitenRowAction> = { ...prev };
  // Enforce 1-to-1 volume assignment: if this workUid was mapped to another row, free that row.
  if (next.kind === "existing") {
    for (const [k, act] of Object.entries(updated)) {
      const idx = Number(k);
      if (
        idx !== sortIndex &&
        act.kind === "existing" &&
        act.workUid === next.workUid
      ) {
        updated[idx] = { kind: "skip" };
      }
    }
  }
  updated[sortIndex] = next;
  return updated;
}

export function JitenVolumeAlignmentTable({
  alignments,
  actionsBySortIndex,
  memberWorks = [],
  unlinkedWorks = [],
  onRowActionChange,
}: JitenVolumeAlignmentTableProps) {
  return (
    <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)]">
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-[var(--border-subtle)] text-[11px] font-semibold text-[var(--text-muted)]">
            <th className="px-3.5 py-2.5">Jiten Volume</th>
            <th className="px-3 py-2.5 text-right">Jiten Stats</th>
            <th className="px-3 py-2.5">Match</th>
            <th className="px-3.5 py-2.5">Target Volume in Kyaru</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border-subtle)]">
          {alignments.map((row) => {
            const action = actionsBySortIndex[row.unit.sortIndex] ?? {
              kind: "skip",
            };
            return (
              <tr
                key={row.unit.sortIndex}
                className={
                  action.kind === "skip"
                    ? "opacity-60 hover:bg-[var(--surface-hover)]/40"
                    : "hover:bg-[var(--surface-hover)]/40"
                }
              >
                <td className="px-3.5 py-2.5">
                  <div className="flex items-baseline gap-2">
                    <span className="shrink-0 font-semibold tabular-nums text-[var(--text-secondary)]">
                      {row.suggestedSeriesLabel}
                    </span>
                    <span
                      className="max-w-[240px] truncate font-medium text-[var(--text-primary)]"
                      title={row.unit.title}
                    >
                      {row.unit.title}
                    </span>
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-[var(--text-muted)]">
                  {row.unit.characterCount > 0
                    ? `${row.unit.characterCount.toLocaleString()} ch`
                    : "—"}
                  {row.unit.extraData?.["Jiten Difficulty"]
                    ? ` · Diff ${row.unit.extraData["Jiten Difficulty"]}`
                    : ""}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5 text-[var(--text-muted)]">
                  {formatJitenMatchReasonShort(row.matchReason)}
                </td>
                <td className="px-3.5 py-2">
                  <select
                    aria-label={`Target volume for ${row.suggestedSeriesLabel}`}
                    value={encodeJitenActionValue(action)}
                    onChange={(e) =>
                      onRowActionChange(
                        row.unit.sortIndex,
                        decodeJitenActionValue(e.target.value),
                      )
                    }
                    className="w-full max-w-[280px] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-2)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  >
                    {memberWorks.length > 0 && (
                      <optgroup label="Volumes in This Series">
                        {memberWorks.map((w, wIdx) => {
                          const prefix =
                            w.seriesLabel?.trim() ||
                            (typeof w.seriesOrder === "number"
                              ? `#${w.seriesOrder}`
                              : `#${wIdx + 1}`);
                          return (
                            <option key={w.uid} value={`work:${w.uid}`}>
                              {prefix} — {w.title}
                            </option>
                          );
                        })}
                      </optgroup>
                    )}
                    {unlinkedWorks.length > 0 && (
                      <optgroup label="Unlinked Library Works">
                        {unlinkedWorks.map((w) => (
                          <option key={w.uid} value={`work:${w.uid}`}>
                            {w.title} (link to series)
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <option value="create">
                      + Create new volume ({row.suggestedWorkTitle})
                    </option>
                    <option value="skip">Skip volume</option>
                  </select>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
