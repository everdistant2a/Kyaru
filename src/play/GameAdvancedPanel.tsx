import { useEffect, useState } from "react";
import {
  ArrowRightLeft,
  Cloud,
  Download,
  FolderSearch,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  AppServices,
  ConfigImportPreview,
  ConflictResolution,
  DetectedRegistryKey,
  DetectedSavedataCandidate,
  ExportFormat,
  GameSavedataConfig,
  PrefixView,
  SavedataSyncResult,
} from "../services/types";

export interface GameAdvancedPanelProps {
  services: AppServices;
  workUid: string;
  isLinux?: boolean;
  managedPrefix: string;
  managedPrefixes: PrefixView[];
  registryKey: string;
  onRegistryKeyChange: (key: string) => void;
  onProfileReloadRequested?: () => void;
}

const DEFAULT_SAVEDATA: GameSavedataConfig = {
  version: 1,
  mode: "folders",
  folders: [],
  syncEnabled: false,
  autoSyncOnExit: true,
};

export function GameAdvancedPanel({
  services,
  workUid,
  isLinux = true,
  managedPrefix,
  managedPrefixes,
  registryKey,
  onRegistryKeyChange,
  onProfileReloadRequested,
}: GameAdvancedPanelProps) {
  const [savedata, setSavedata] =
    useState<GameSavedataConfig>(DEFAULT_SAVEDATA);
  const [newFolderPath, setNewFolderPath] = useState("");
  const [detectedSaves, setDetectedSaves] = useState<
    DetectedSavedataCandidate[]
  >([]);
  const [syncResult, setSyncResult] = useState<SavedataSyncResult | null>(null);
  const [syncing, setSyncing] = useState(false);

  const [detectedKeys, setDetectedKeys] = useState<DetectedRegistryKey[]>([]);
  const [targetPrefix, setTargetPrefix] = useState("");
  const [migrating, setMigrating] = useState(false);

  const [exportPath, setExportPath] = useState("");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("kyaru_play");
  const [importPath, setImportPath] = useState("");
  const [importPreview, setImportPreview] =
    useState<ConfigImportPreview | null>(null);
  const [allowWrappers, setAllowWrappers] = useState(false);

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (
      services.getPlayGameSavedataConfig?.(workUid) ??
      Promise.resolve(DEFAULT_SAVEDATA)
    )
      .then((cfg) => {
        if (active) setSavedata(cfg);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [services, workUid]);

  const persistSavedata = async (next: GameSavedataConfig) => {
    setSavedata(next);
    setErrorMsg(null);
    try {
      await services.savePlayGameSavedataConfig?.(workUid, next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const addSaveFolder = (path: string) => {
    const trimmed = path.trim();
    if (!trimmed) return;
    if (savedata.folders.some((f) => f.path === trimmed)) return;
    void persistSavedata({
      ...savedata,
      folders: [
        ...savedata.folders,
        {
          path: trimmed,
          excluded: [],
          sourceId: savedata.folders.length === 0 ? "primary" : `src_${savedata.folders.length + 1}`,
        },
      ],
    });
    setNewFolderPath("");
  };

  const handleSyncSavedata = async (resolution: ConflictResolution = "defer") => {
    setSyncing(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await services.syncPlayGameSavedata?.(workUid, resolution);
      if (res) {
        setSyncResult(res);
        setStatusMsg(
          `Synced saves: ↑${res.uploaded.length} ↓${res.downloaded.length} skipped ${res.skipped.length}` +
            (res.deferredConflicts.length > 0
              ? ` (${res.deferredConflicts.length} conflicts)`
              : ""),
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  };

  const handleDetectRegistry = async () => {
    setErrorMsg(null);
    try {
      const keys =
        (await services.detectPlayGameRegistryKeys?.(
          workUid,
          managedPrefix || null,
        )) ?? [];
      setDetectedKeys(keys);
      if (keys.length === 0) {
        setStatusMsg("No custom game registry keys detected in prefix.");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMigratePrefix = async () => {
    if (!managedPrefix || !targetPrefix || managedPrefix === targetPrefix) return;
    setMigrating(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await services.migratePlayGamePrefix?.({
        workUid,
        sourcePrefix: managedPrefix,
        targetPrefix,
        copyRegistry: Boolean(registryKey.trim()),
        registryKey: registryKey.trim() || null,
        copySavedata: savedata.folders.length > 0,
        extraSavedataPaths: savedata.folders.map((f) => f.path),
        updateGameTarget: true,
      });
      if (res) {
        setStatusMsg(
          `Migration complete: registry=${res.registryCopied ? "copied" : "skipped"}, ${res.filesCopied} save files copied.`,
        );
        onProfileReloadRequested?.();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrating(false);
    }
  };

  const handleExportRecipe = async () => {
    if (!exportPath.trim()) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await services.exportPlayGameConfig?.(
        workUid,
        exportPath.trim(),
        exportFormat,
        true,
      );
      if (res) {
        setStatusMsg(`Exported ${res.format} recipe to ${res.path}`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInspectRecipe = async () => {
    if (!importPath.trim()) return;
    setErrorMsg(null);
    try {
      const preview = await services.inspectPlayConfigFile?.(importPath.trim());
      setImportPreview(preview ?? null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportRecipe = async () => {
    if (!importPath.trim()) return;
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await services.importPlayGameConfig?.({
        filePath: importPath.trim(),
        workUid,
        allowPreLaunchWrappers: allowWrappers,
      });
      setStatusMsg("Imported recipe into game launch profile.");
      setImportPreview(null);
      onProfileReloadRequested?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface)] p-3 text-xs">
      {errorMsg && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
          {errorMsg}
        </div>
      )}
      {statusMsg && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
          {statusMsg}
        </div>
      )}

      {/* Savedata Cloud Sync (reusing Kyaru SyncTransport) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--m3-on-surface)]">
            <Cloud className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
            <span>Savedata Sync (Kyaru Multi-Device Sync)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                void services
                  .autoDetectPlayGameSavedata?.(workUid)
                  .then(setDetectedSaves)
                  .catch((err) =>
                    setErrorMsg(
                      err instanceof Error ? err.message : String(err),
                    ),
                  );
              }}
              className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px] hover:bg-[var(--m3-surface-high)]"
            >
              <FolderSearch className="h-3 w-3" />
              Auto-Detect
            </button>
            <button
              type="button"
              disabled={syncing || savedata.folders.length === 0}
              onClick={() => void handleSyncSavedata("defer")}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--m3-primary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--m3-on-primary)] disabled:opacity-40"
            >
              {syncing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              Sync Now
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-3 text-[11px]">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={savedata.syncEnabled}
              onChange={(e) =>
                void persistSavedata({
                  ...savedata,
                  syncEnabled: e.target.checked,
                })
              }
            />
            Enable savedata sync
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={savedata.autoSyncOnExit}
              onChange={(e) =>
                void persistSavedata({
                  ...savedata,
                  autoSyncOnExit: e.target.checked,
                })
              }
            />
            Auto-sync on game exit
          </label>
        </div>

        {savedata.folders.map((folder, idx) => (
          <div
            key={`${folder.path}-${idx}`}
            className="flex items-center justify-between gap-2 rounded-xl bg-[var(--m3-surface-low)] px-2.5 py-1.5 font-mono text-[11px]"
          >
            <span className="truncate">{folder.path}</span>
            <button
              type="button"
              onClick={() =>
                void persistSavedata({
                  ...savedata,
                  folders: savedata.folders.filter((_, i) => i !== idx),
                })
              }
              className="text-rose-400 hover:text-rose-300"
              aria-label="Remove save folder"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}

        <div className="flex gap-1.5">
          <input
            type="text"
            value={newFolderPath}
            onChange={(e) => setNewFolderPath(e.target.value)}
            placeholder="/path/to/savedata"
            className="h-8 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
          />
          <button
            type="button"
            onClick={() => addSaveFolder(newFolderPath)}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-2.5 text-[11px] hover:bg-[var(--m3-surface-high)]"
          >
            <Plus className="h-3 w-3" />
            Add
          </button>
        </div>

        {detectedSaves.length > 0 && (
          <div className="space-y-1">
            <div className="text-[11px] text-[var(--m3-on-surface-variant)]">
              Detected candidates:
            </div>
            {detectedSaves.map((cand) => (
              <button
                key={cand.path}
                type="button"
                onClick={() => addSaveFolder(cand.path)}
                className="block w-full truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 py-1 text-left font-mono text-[11px] hover:bg-[var(--m3-surface-high)]"
              >
                + {cand.path}{" "}
                <span className="font-sans text-[var(--m3-on-surface-variant)]">
                  ({cand.reason})
                </span>
              </button>
            ))}
          </div>
        )}

        {syncResult && syncResult.deferredConflicts.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px]">
            <div className="font-semibold text-amber-300">
              {syncResult.deferredConflicts.length} save file conflict(s)
              detected:
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleSyncSavedata("prefer_local")}
                className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-amber-200 hover:bg-amber-500/30"
              >
                Keep Local
              </button>
              <button
                type="button"
                onClick={() => void handleSyncSavedata("prefer_remote")}
                className="rounded-full bg-amber-500/20 px-2.5 py-0.5 text-amber-200 hover:bg-amber-500/30"
              >
                Use Remote
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Registry Key & Prefix Migration (Linux / Wine only) */}
      {isLinux && (
        <details className="border-t border-[var(--border-subtle)] pt-3">
          <summary className="flex cursor-pointer select-none items-center gap-1.5 font-semibold text-[var(--m3-on-surface)]">
            <KeyRound className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
            <span>Wine Registry &amp; Prefix Migration</span>
          </summary>
          <div className="mt-2.5 space-y-2">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={registryKey}
                onChange={(e) => onRegistryKeyChange(e.target.value)}
                placeholder="Software\\Vendor\\GameTitle"
                className="h-8 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
              />
              <button
                type="button"
                onClick={() => void handleDetectRegistry()}
                className="h-8 rounded-xl border border-[var(--border-subtle)] px-2.5 text-[11px] hover:bg-[var(--m3-surface-high)]"
              >
                Detect
              </button>
            </div>

            {detectedKeys.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {detectedKeys.slice(0, 6).map((k) => (
                  <button
                    key={`${k.hive}-${k.keyPath}`}
                    type="button"
                    onClick={() => onRegistryKeyChange(k.keyPath)}
                    className="rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 py-0.5 font-mono text-[10px] hover:bg-[var(--m3-surface-high)]"
                  >
                    {k.keyPath}
                  </button>
                ))}
              </div>
            )}

            {managedPrefix && managedPrefixes.length > 1 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <select
                  value={targetPrefix}
                  onChange={(e) => setTargetPrefix(e.target.value)}
                  className="h-8 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-xs"
                >
                  <option value="">Migrate to another prefix…</option>
                  {managedPrefixes
                    .filter((p) => p.name !== managedPrefix)
                    .map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.name} ({p.runnerType})
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  disabled={!targetPrefix || migrating}
                  onClick={() => void handleMigratePrefix()}
                  className="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--border-subtle)] px-3 text-[11px] font-medium hover:bg-[var(--m3-surface-high)] disabled:opacity-40"
                >
                  <ArrowRightLeft className="h-3 w-3" />
                  Migrate
                </button>
              </div>
            )}
          </div>
        </details>
      )}

      {/* Portable Recipes Export / Import */}
      <details className="border-t border-[var(--border-subtle)] pt-3">
        <summary className="cursor-pointer select-none font-semibold text-[var(--m3-on-surface)]">
          Portable Launch Recipes (Kyaru / TadokuHYPR / LVNM)
        </summary>
        <div className="mt-2.5 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            <select
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
              className="h-8 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-xs"
            >
              <option value="kyaru_play">Kyaru v1</option>
              <option value="tadoku_hypr">TadokuHYPR v1</option>
              <option value="lvnm">LVNM</option>
            </select>
            <input
              type="text"
              value={exportPath}
              onChange={(e) => setExportPath(e.target.value)}
              placeholder="/path/to/export-recipe.json"
              className="h-8 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
            />
            <button
              type="button"
              disabled={!exportPath.trim()}
              onClick={() => void handleExportRecipe()}
              className="inline-flex h-8 items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-2.5 text-[11px] hover:bg-[var(--m3-surface-high)] disabled:opacity-40"
            >
              <Upload className="h-3 w-3" />
              Export
            </button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <input
              type="text"
              value={importPath}
              onChange={(e) => setImportPath(e.target.value)}
              placeholder="/path/to/import-recipe.json"
              className="h-8 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2.5 font-mono text-xs"
            />
            <button
              type="button"
              disabled={!importPath.trim()}
              onClick={() => void handleInspectRecipe()}
              className="inline-flex h-8 items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-2.5 text-[11px] hover:bg-[var(--m3-surface-high)] disabled:opacity-40"
            >
              <Download className="h-3 w-3" />
              Inspect
            </button>
          </div>

          {importPreview && (
            <div className="space-y-1.5 rounded-xl bg-[var(--m3-surface-low)] p-2.5 text-[11px]">
              <div>
                Format: <code>{importPreview.sourceFormat}</code>
                {importPreview.game?.title
                  ? ` · ${importPreview.game.title}`
                  : ""}
              </div>
              {importPreview.warnings.map((w, i) => (
                <div key={i} className="text-amber-300">
                  {w}
                </div>
              ))}
              {importPreview.warnings.length > 0 && (
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={allowWrappers}
                    onChange={(e) => setAllowWrappers(e.target.checked)}
                  />
                  Allow pre-launch wrapper commands from this recipe
                </label>
              )}
              <div>
                <button
                  type="button"
                  onClick={() => void handleImportRecipe()}
                  className="rounded-full bg-[var(--m3-primary)] px-3 py-1 text-[11px] font-medium text-[var(--m3-on-primary)]"
                >
                  Apply Recipe to Profile
                </button>
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
