import { useCallback, useState } from "react";
import {
  BarChart3,
  Brain,
  Flame,
  Layers,
  MessageSquareText,
  Radio,
  Target,
} from "lucide-react";
import { GoalsView } from "../goals/GoalsView";
import { LibraryView } from "../library/LibraryView";
import { LinguisticsView, type LinguisticsTab } from "../linguistics/LinguisticsView";
import type { AppServices, LiveStatsSnapshot } from "../services/types";
import { DashboardView } from "./DashboardView";
import { formatDuration } from "./formatters";

export type StatsTabId =
  | "overview"
  | "media"
  | "goals"
  | "vocab"
  | "sentences"
  | "anki";

interface StatsViewProps {
  services: AppServices;
  refreshNonce?: number;
  activeSubTab: StatsTabId;
  onSubTabChange: (tab: StatsTabId) => void;
  liveStats?: LiveStatsSnapshot | null;
  onJumpToActiveWork?: () => void;
  onOpenAnkiSettings?: () => void;
  onTitleChange?: (label: string) => void;
  externalOpenWorkUid?: string | null;
  onExternalWorkHandled?: () => void;
}

const STATS_TABS: Array<{
  id: StatsTabId;
  label: string;
  heading: string;
  icon: typeof BarChart3;
}> = [
  { id: "overview", label: "Overview", heading: "Stats — Overview", icon: BarChart3 },
  { id: "media", label: "Media", heading: "Stats — Media", icon: Layers },
  { id: "goals", label: "Goals", heading: "Stats — Goals", icon: Target },
  {
    id: "vocab",
    label: "Vocab",
    heading: "Stats — Vocab, Kanji & Novelty",
    icon: Brain,
  },
  {
    id: "sentences",
    label: "Sentences",
    heading: "Stats — Sentences",
    icon: MessageSquareText,
  },
  { id: "anki", label: "Anki Stats", heading: "Stats — Anki Stats", icon: Flame },
];

export function StatsView({
  services,
  refreshNonce = 0,
  activeSubTab,
  onSubTabChange,
  liveStats = null,
  onJumpToActiveWork,
  onOpenAnkiSettings,
  onTitleChange,
  externalOpenWorkUid = null,
  onExternalWorkHandled,
}: StatsViewProps) {
  const [mediaResetNonce, setMediaResetNonce] = useState(0);
  const [pendingVocabSeriesUid, setPendingVocabSeriesUid] = useState<string | null>(null);
  const currentTab = STATS_TABS.find((t) => t.id === activeSubTab) ?? STATS_TABS[0];
  const hasActiveSession = Boolean(liveStats?.activeSessionUid && liveStats?.activeWorkUid);

  const handleOpenSeriesInVocab = useCallback(
    (seriesUid: string) => {
      setPendingVocabSeriesUid(seriesUid);
      onSubTabChange("vocab");
      onTitleChange?.("Stats");
    },
    [onSubTabChange, onTitleChange],
  );

  const handleLinguisticsTabChange = (tab: LinguisticsTab) => {
    onSubTabChange(tab);
  };

  const handleSelectSubTab = (tab: StatsTabId) => {
    if (tab === "media" && activeSubTab === "media") {
      setMediaResetNonce((n) => n + 1);
    }
    onSubTabChange(tab);
    if (tab !== "media") {
      onTitleChange?.("Stats");
    }
  };

  const handleLibraryTitleChange = useCallback(
    (label: string) => {
      onTitleChange?.(label);
    },
    [onTitleChange],
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Sticky M3 Header (zero global Log or Reader controls) */}
      <div className="sticky top-0 z-20 shrink-0 border-b border-[var(--m3-outline-variant)]/30 bg-[var(--m3-surface-lowest)]/95 px-4 py-3 backdrop-blur-md sm:px-6 lg:px-8">
        <div className="mx-auto flex w-full max-w-[2200px] flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex flex-wrap items-center justify-between gap-3 xl:justify-start">
            <h1 className="text-xl font-bold tracking-tight text-[var(--m3-on-surface)] sm:text-2xl">
              {currentTab.heading}
            </h1>

            {hasActiveSession && liveStats && onJumpToActiveWork && activeSubTab !== "overview" && (
              <button
                type="button"
                onClick={onJumpToActiveWork}
                className="animate-pop-spring inline-flex h-9 items-center gap-2.5 rounded-full bg-[var(--m3-tertiary-container)] px-4 text-xs font-medium text-[var(--m3-tertiary)] transition hover:brightness-110 cursor-pointer"
              >
                <Radio className="h-3.5 w-3.5 animate-pulse" />
                <span className="max-w-[180px] truncate font-semibold">
                  Live: {liveStats.activeWorkTitle ?? "Active Session"}
                </span>
                <span className="m3-display-num font-bold">
                  {formatDuration(liveStats.activeReadingSeconds)}
                </span>
              </button>
            )}
          </div>

          <div className="overflow-x-auto whitespace-nowrap pb-0.5 xl:pb-0">
            <nav
              aria-label="Stats sections"
              className="m3-connected-group min-w-max"
            >
              {STATS_TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeSubTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-active={isActive}
                    onClick={() => handleSelectSubTab(tab.id)}
                    className="m3-connected-btn inline-flex shrink-0 items-center gap-1.5 px-3.5 py-2 text-xs font-medium cursor-pointer"
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>
        </div>
      </div>

      {activeSubTab === "media" ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <LibraryView
            services={services}
            onTitleChange={handleLibraryTitleChange}
            externalOpenWorkUid={externalOpenWorkUid}
            onExternalWorkHandled={onExternalWorkHandled}
            onOpenSeriesInVocab={handleOpenSeriesInVocab}
            refreshNonce={refreshNonce}
            resetSelectionNonce={mediaResetNonce}
            embeddedInStats
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[2200px] px-4 py-5 sm:px-6 lg:px-8">
            {activeSubTab === "overview" ? (
              <DashboardView
                services={services}
                refreshNonce={refreshNonce}
                onJumpToActiveWork={onJumpToActiveWork}
              />
            ) : activeSubTab === "goals" ? (
              <GoalsView
                services={services}
                refreshNonce={refreshNonce}
              />
            ) : (
              <LinguisticsView
                services={services}
                refreshNonce={refreshNonce}
                activeSubTab={activeSubTab}
                onSubTabChange={handleLinguisticsTabChange}
                initialSeriesUid={pendingVocabSeriesUid}
                onInitialSeriesHandled={() => setPendingVocabSeriesUid(null)}
                onOpenAnkiSettings={onOpenAnkiSettings}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
