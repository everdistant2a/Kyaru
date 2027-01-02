import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Gamepad2,
  PauseCircle,
  PlayCircle,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  formatGamepadButton,
  formatGamepadChord,
  GAMEPAD_FAMILIES,
  getGamepadFamilyLabel,
  getGamepadGlyphs,
  type GamepadButton,
  type GamepadFamily,
} from "../overlay/gamepadGlyphs";
import {
  addRadialSlot,
  ALL_RADIAL_SLOT_IDS,
  clampRadialOpacity,
  DEFAULT_RADIAL_MENU_CONFIG,
  getRadialSlotMeta,
  MAX_RADIAL_SLOTS,
  normalizeRadialMenuConfig,
  removeRadialSlot,
  reorderRadialSlots,
  type RadialMenuConfig,
  type RadialSlotId,
} from "../overlay/radialConfig";
import type {
  AppServices,
  GameModeStyle,
  OverlayConfig,
  OverlayStateSnapshot,
  PauseReason,
  PauseStatusSnapshot,
  PlayGamepadConfig,
  PlayGamepadStatus,
  StickAxis,
  UpdateOverlayConfigInput,
} from "../services/types";

export interface PlayControllerSettingsProps {
  services: AppServices;
  config?: Partial<OverlayConfig> | null;
  pauseStatus?: PauseStatusSnapshot | null;
  disabled?: boolean;
  onOverlayUpdated?: (snapshot: OverlayStateSnapshot) => void;
}

export const DEFAULT_PLAY_GAMEPAD_CONFIG: PlayGamepadConfig = {
  enabled: true,
  menuChord: ["ls", "rs"],
  steamDeckMenuButton: "r4",
  keyboardFallback: "Shift+F9",
  lookupGamepadButton: null,
  scanAfterButtonPress: false,
  scanTriggerButton: "a",
  scanAfterDelayMs: 350,
  familyOverride: null,
  deadzone: 0.22,
};

const EMPTY_GAMEPAD_STATUS: PlayGamepadStatus = {
  supported: false,
  running: false,
  devices: [],
  activeFamily: "xbox",
  pressedButtons: [],
  leftStick: { x: 0, y: 0 },
  rightStick: { x: 0, y: 0 },
  lastEventAtMs: null,
};

const TEST_READOUT_BUTTONS: readonly GamepadButton[] = [
  "a",
  "b",
  "x",
  "y",
  "lb",
  "rb",
  "lt",
  "rt",
  "ls",
  "rs",
  "dpad_up",
  "dpad_down",
  "dpad_left",
  "dpad_right",
  "view",
  "menu",
  "l4",
  "r4",
  "l5",
  "r5",
  "touchpad",
] as const;

const SELECTABLE_GAMEPAD_BUTTONS: readonly GamepadButton[] = [
  "l4",
  "r4",
  "l5",
  "r5",
  "lb",
  "rb",
  "lt",
  "rt",
  "ls",
  "rs",
  "touchpad",
  "view",
  "menu",
  "a",
  "b",
  "x",
  "y",
] as const;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeGamepadConfig(
  raw?: Partial<PlayGamepadConfig> | null,
): PlayGamepadConfig {
  const menuChord =
    Array.isArray(raw?.menuChord) && raw.menuChord.length > 0
      ? raw.menuChord
      : [...DEFAULT_PLAY_GAMEPAD_CONFIG.menuChord];
  return {
    enabled: raw?.enabled ?? DEFAULT_PLAY_GAMEPAD_CONFIG.enabled,
    menuChord,
    steamDeckMenuButton:
      raw?.steamDeckMenuButton !== undefined
        ? raw.steamDeckMenuButton
        : DEFAULT_PLAY_GAMEPAD_CONFIG.steamDeckMenuButton,
    keyboardFallback:
      raw?.keyboardFallback !== undefined
        ? raw.keyboardFallback
        : DEFAULT_PLAY_GAMEPAD_CONFIG.keyboardFallback,
    lookupGamepadButton:
      raw?.lookupGamepadButton !== undefined
        ? raw.lookupGamepadButton
        : DEFAULT_PLAY_GAMEPAD_CONFIG.lookupGamepadButton,
    scanAfterButtonPress:
      raw?.scanAfterButtonPress ??
      DEFAULT_PLAY_GAMEPAD_CONFIG.scanAfterButtonPress,
    scanTriggerButton:
      raw?.scanTriggerButton !== undefined
        ? raw.scanTriggerButton
        : DEFAULT_PLAY_GAMEPAD_CONFIG.scanTriggerButton,
    scanAfterDelayMs: Math.round(
      clamp(
        raw?.scanAfterDelayMs ?? DEFAULT_PLAY_GAMEPAD_CONFIG.scanAfterDelayMs,
        50,
        3000,
      ),
    ),
    familyOverride:
      raw?.familyOverride !== undefined
        ? raw.familyOverride
        : DEFAULT_PLAY_GAMEPAD_CONFIG.familyOverride,
    deadzone: roundTwoDecimals(
      clamp(
        raw?.deadzone ?? DEFAULT_PLAY_GAMEPAD_CONFIG.deadzone,
        0.05,
        0.6,
      ),
    ),
  };
}

function StickIndicator({
  label,
  axis,
  testId,
}: {
  label: string;
  axis: StickAxis;
  testId: string;
}) {
  const clampedX = clamp(axis.x, -1, 1);
  const clampedY = clamp(axis.y, -1, 1);
  const dotX = 50 + clampedX * 38;
  const dotY = 50 + clampedY * 38;

  return (
    <div
      data-testid={testId}
      className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 py-1.5"
    >
      <div className="relative h-9 w-9 shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--m3-surface)]">
        <span className="pointer-events-none absolute left-1/2 top-1/2 h-px w-full -translate-x-1/2 bg-[var(--border-subtle)]/70" />
        <span className="pointer-events-none absolute left-1/2 top-1/2 h-full w-px -translate-y-1/2 bg-[var(--border-subtle)]/70" />
        <span
          data-testid={`${testId}-dot`}
          className="absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--m3-primary)] shadow-xs transition-[left,top] duration-75"
          style={{ left: `${dotX}%`, top: `${dotY}%` }}
        />
      </div>
      <div className="min-w-0 leading-tight">
        <div className="text-[10px] font-semibold text-[var(--m3-on-surface)]">
          {label}
        </div>
        <div className="font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]">
          X {clampedX.toFixed(2)} · Y {clampedY.toFixed(2)}
        </div>
      </div>
    </div>
  );
}

const PAUSE_ACTION_SLOT_IDS: readonly RadialSlotId[] = [
  "pause_game",
  "pause_and_scan",
  "pause_and_read_along",
] as const;

function formatPauseReasonLabel(reason: PauseReason): string {
  switch (reason) {
    case "lookup":
      return "Lookup";
    case "radial_menu":
      return "Radial Menu";
    case "crop_editor":
      return "Crop Editor";
    case "manual":
      return "Manual";
  }
}

export function PlayControllerSettings({
  services,
  config,
  pauseStatus: pauseStatusProp,
  disabled = false,
  onOverlayUpdated,
}: PlayControllerSettingsProps) {
  const [gameModeStyle, setGameModeStyle] = useState<GameModeStyle>(
    config?.gameModeStyle ?? "popup",
  );
  const [showReadAlongBar, setShowReadAlongBar] = useState<boolean>(
    config?.showReadAlongBar ?? true,
  );
  const [autoPauseOnLookup, setAutoPauseOnLookup] = useState<boolean>(
    config?.autoPauseOnLookup ?? false,
  );
  const [gamepad, setGamepad] = useState<PlayGamepadConfig>(() =>
    normalizeGamepadConfig(config?.gamepad),
  );
  const [radialMenu, setRadialMenu] = useState<RadialMenuConfig>(() =>
    normalizeRadialMenuConfig(config?.radialMenu),
  );
  const [gamepadStatus, setGamepadStatus] =
    useState<PlayGamepadStatus>(EMPTY_GAMEPAD_STATUS);
  const [pauseStatus, setPauseStatus] = useState<PauseStatusSnapshot | null>(
    pauseStatusProp ?? null,
  );
  const [resumingPause, setResumingPause] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [slotToAdd, setSlotToAdd] = useState<RadialSlotId>("text_hooker");

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncFromConfig = useCallback((next: Partial<OverlayConfig>) => {
    if (next.gameModeStyle !== undefined) {
      setGameModeStyle(next.gameModeStyle);
    }
    if (next.showReadAlongBar !== undefined) {
      setShowReadAlongBar(next.showReadAlongBar);
    }
    if (next.autoPauseOnLookup !== undefined) {
      setAutoPauseOnLookup(next.autoPauseOnLookup);
    }
    if (next.gamepad !== undefined) {
      setGamepad(normalizeGamepadConfig(next.gamepad));
    }
    if (next.radialMenu !== undefined) {
      setRadialMenu(normalizeRadialMenuConfig(next.radialMenu));
    }
  }, []);

  useEffect(() => {
    if (!config) return;
    syncFromConfig(config);
  }, [config, syncFromConfig]);

  useEffect(() => {
    if (pauseStatusProp !== undefined) {
      setPauseStatus(pauseStatusProp);
    }
  }, [pauseStatusProp]);

  useEffect(() => {
    let active = true;
    if (typeof services.getPlayPauseStatus === "function") {
      void services
        .getPlayPauseStatus()
        .then((status) => {
          if (active && mountedRef.current) {
            setPauseStatus(status);
          }
        })
        .catch(() => {});
    }
    if (config === undefined) {
      void services
        .getPlayOverlayState()
        .then((snap) => {
          if (active && mountedRef.current) {
            syncFromConfig(snap.config);
            if (snap.pauseStatus) {
              setPauseStatus((prev) => prev ?? snap.pauseStatus ?? null);
            }
          }
        })
        .catch(() => {});
    }
    const unsub = services.subscribePlayOverlay?.((snap) => {
      if (!active || !mountedRef.current) return;
      if (config === undefined) {
        syncFromConfig(snap.config);
      }
      if (snap.pauseStatus) {
        setPauseStatus(snap.pauseStatus);
      }
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [config, services, syncFromConfig]);

  // Live gamepad status + button-test readout subscription
  useEffect(() => {
    let active = true;
    if (typeof services.getPlayGamepadStatus === "function") {
      void services
        .getPlayGamepadStatus()
        .then((status) => {
          if (active && mountedRef.current) {
            setGamepadStatus(status);
          }
        })
        .catch(() => {});
    }

    const unsub = services.subscribePlayGamepad?.((ev) => {
      if (!active || !mountedRef.current) return;
      setGamepadStatus((prev) => {
        const existingIdx = prev.devices.findIndex((d) => d.id === ev.deviceId);
        let devices = prev.devices;
        if (ev.kind === "device_disconnected") {
          devices = prev.devices.filter((d) => d.id !== ev.deviceId);
        } else if (ev.deviceId) {
          const updatedDevice = {
            id: ev.deviceId,
            name: ev.deviceName || "Controller",
            vendorId: existingIdx >= 0 ? prev.devices[existingIdx].vendorId : 0,
            productId:
              existingIdx >= 0 ? prev.devices[existingIdx].productId : 0,
            family: ev.family,
            backend:
              existingIdx >= 0 ? prev.devices[existingIdx].backend : "native",
            connected: true,
          };
          if (existingIdx >= 0) {
            devices = prev.devices.map((d, i) =>
              i === existingIdx ? updatedDevice : d,
            );
          } else {
            devices = [...prev.devices, updatedDevice];
          }
        }
        return {
          supported: true,
          running: true,
          devices,
          activeFamily: ev.family,
          pressedButtons: ev.pressedButtons,
          leftStick: ev.leftStick,
          rightStick: ev.rightStick,
          lastEventAtMs: ev.timestampMs,
        };
      });
    });

    return () => {
      active = false;
      unsub?.();
    };
  }, [services]);

  const commitPatch = useCallback(
    (patch: UpdateOverlayConfigInput) => {
      void services
        .updatePlayOverlayConfig(patch)
        .then((snap) => {
          if (!mountedRef.current) return;
          syncFromConfig(snap.config);
          if (snap.pauseStatus) {
            setPauseStatus(snap.pauseStatus);
          }
          onOverlayUpdated?.(snap);
        })
        .catch(() => {});
    },
    [onOverlayUpdated, services, syncFromConfig],
  );

  const handleResumePausedGame = useCallback(async () => {
    if (resumingPause) return;
    setResumingPause(true);
    setResumeError(null);
    try {
      const snap = await services.resumePausedGame();
      if (!mountedRef.current) return;
      if (snap.pauseStatus) {
        setPauseStatus(snap.pauseStatus);
      } else {
        setPauseStatus((prev) =>
          prev
            ? {
                ...prev,
                paused: false,
                suspendedPids: [],
                activeReasons: [],
                recoveredPids: [],
                notice: null,
                corkedAudio: false,
                pausedSinceMs: null,
              }
            : null,
        );
      }
      onOverlayUpdated?.(snap);
    } catch (err) {
      if (mountedRef.current) {
        setResumeError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setResumingPause(false);
      }
    }
  }, [onOverlayUpdated, resumingPause, services]);

  const commitGamepad = useCallback(
    (next: PlayGamepadConfig) => {
      const normalized = normalizeGamepadConfig(next);
      setGamepad(normalized);
      commitPatch({ gamepad: normalized });
    },
    [commitPatch],
  );

  const commitRadialMenu = useCallback(
    (next: RadialMenuConfig) => {
      const normalized = normalizeRadialMenuConfig(next);
      setRadialMenu(normalized);
      commitPatch({ radialMenu: normalized });
    },
    [commitPatch],
  );

  const effectiveFamily: GamepadFamily =
    gamepad.familyOverride ?? gamepadStatus.activeFamily ?? "xbox";
  const glyphs = useMemo(
    () => getGamepadGlyphs(effectiveFamily),
    [effectiveFamily],
  );
  const pressedSet = useMemo(
    () => new Set<GamepadButton>(gamepadStatus.pressedButtons),
    [gamepadStatus.pressedButtons],
  );

  const availableSlotsToAdd = useMemo(
    () => ALL_RADIAL_SLOT_IDS.filter((id) => !radialMenu.slots.includes(id)),
    [radialMenu.slots],
  );

  const unassignedPauseSlots = useMemo(
    () => PAUSE_ACTION_SLOT_IDS.filter((id) => !radialMenu.slots.includes(id)),
    [radialMenu.slots],
  );

  const effectiveSlotToAdd: RadialSlotId | "" = useMemo(() => {
    if (availableSlotsToAdd.length === 0) return "";
    return availableSlotsToAdd.includes(slotToAdd)
      ? slotToAdd
      : availableSlotsToAdd[0];
  }, [availableSlotsToAdd, slotToAdd]);

  const chordPrimary: GamepadButton = gamepad.menuChord[0] ?? "ls";
  const chordSecondary: GamepadButton | "" = gamepad.menuChord[1] ?? "";

  const handleChordChange = (
    primary: GamepadButton,
    secondary: GamepadButton | "",
  ) => {
    const nextChord: GamepadButton[] =
      secondary && secondary !== primary ? [primary, secondary] : [primary];
    commitGamepad({ ...gamepad, menuChord: nextChord });
  };

  const radialOpacityPct = Math.round(clampRadialOpacity(radialMenu.opacity) * 100);
  const deadzonePct = Math.round(clamp(gamepad.deadzone, 0.05, 0.6) * 100);
  const pauseNoticeText = pauseStatus?.notice?.trim() || null;
  const showPauseEscapeHatch = Boolean(
    pauseStatus &&
      (pauseStatus.paused ||
        pauseStatus.recoveredPids.length > 0 ||
        pauseNoticeText),
  );
  const canForceResume = Boolean(
    pauseStatus &&
      (pauseStatus.paused || pauseStatus.recoveredPids.length > 0),
  );

  return (
    <section
      aria-label="Controller & Radial Menu Settings"
      className="space-y-3 border-t border-[var(--border-subtle)] pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[var(--m3-on-surface-variant)]">
          <Gamepad2 className="h-3.5 w-3.5 text-[var(--m3-primary)]" />
          <span>Controller, Game Mode &amp; Radial Menu</span>
        </span>
        <span
          data-testid="gamepad-family-badge"
          data-active-family={effectiveFamily}
          className="rounded-full bg-[var(--m3-primary-container)] px-2 py-0.5 text-[10px] font-semibold text-[var(--m3-on-primary-container)]"
        >
          {getGamepadFamilyLabel(effectiveFamily)}
        </span>
      </div>

      {/* 1. Live Button-Test Readout */}
      <div
        data-testid="gamepad-live-readout"
        className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--m3-surface-low)]/70 p-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11px] font-semibold text-[var(--m3-on-surface)]">
            Live Controller Test
          </span>
          <span
            data-testid="gamepad-connection-summary"
            className="text-[10px] text-[var(--m3-on-surface-variant)]"
          >
            {gamepadStatus.devices.length > 0
              ? gamepadStatus.devices.map((d) => d.name).join(", ")
              : gamepadStatus.supported
                ? "No controller connected"
                : "Native gamepad unavailable"}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <StickIndicator
            label={`Left Stick (${glyphs.leftStick})`}
            axis={gamepadStatus.leftStick}
            testId="gamepad-left-stick"
          />
          <StickIndicator
            label={`Right Stick (${glyphs.rightStick})`}
            axis={gamepadStatus.rightStick}
            testId="gamepad-right-stick"
          />
        </div>

        <div
          aria-label="Live button states"
          className="flex flex-wrap gap-1"
        >
          {TEST_READOUT_BUTTONS.map((btn) => {
            const pressed = pressedSet.has(btn);
            return (
              <span
                key={btn}
                data-testid={`gamepad-btn-${btn}`}
                data-pressed={pressed ? "true" : "false"}
                className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium transition ${
                  pressed
                    ? "border-[var(--m3-primary)] bg-[var(--m3-primary)] text-[var(--m3-on-primary)] shadow-xs"
                    : "border-[var(--border-subtle)] bg-[var(--m3-surface)] text-[var(--m3-on-surface-variant)]"
                }`}
              >
                {formatGamepadButton(btn, effectiveFamily)}
              </span>
            );
          })}
        </div>

        <label className="flex items-center justify-between gap-2 pt-0.5">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Controller glyphs
          </span>
          <select
            aria-label="Controller family override"
            value={gamepad.familyOverride ?? ""}
            disabled={disabled}
            onChange={(e) => {
              const val = e.target.value as GamepadFamily | "";
              commitGamepad({
                ...gamepad,
                familyOverride: val === "" ? null : val,
              });
            }}
            className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
          >
            <option value="">
              Auto ({getGamepadFamilyLabel(gamepadStatus.activeFamily)})
            </option>
            {GAMEPAD_FAMILIES.map((fam) => (
              <option key={fam} value={fam}>
                {getGamepadFamilyLabel(fam)}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* 2. Game Mode & Read-Along */}
      <div className="space-y-2">
        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Game Mode lookup style
          </span>
          <select
            aria-label="Game Mode style"
            value={gameModeStyle}
            disabled={disabled}
            onChange={(e) => {
              const nextStyle = e.target.value as GameModeStyle;
              setGameModeStyle(nextStyle);
              commitPatch({ gameModeStyle: nextStyle });
            }}
            className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
          >
            <option value="popup">Pop-up (Floating)</option>
            <option value="fullscreen">Full-Screen</option>
          </select>
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Show Read-Along bar
          </span>
          <input
            type="checkbox"
            aria-label="Show Read-Along bar"
            checked={showReadAlongBar}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.checked;
              setShowReadAlongBar(next);
              commitPatch({ showReadAlongBar: next });
            }}
            className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
          />
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Auto-pause game on lookup &amp; menu
          </span>
          <input
            type="checkbox"
            aria-label="Auto-pause game on lookup"
            checked={autoPauseOnLookup}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.checked;
              setAutoPauseOnLookup(next);
              commitPatch({ autoPauseOnLookup: next });
            }}
            className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
          />
        </label>

        {showPauseEscapeHatch && pauseStatus && (
          <div
            data-testid="play-pause-escape-hatch"
            className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px]"
          >
            {pauseStatus.paused && (
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1.5 font-semibold text-amber-200">
                  <PauseCircle className="h-3.5 w-3.5 text-amber-300" />
                  <span>Game paused</span>
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {pauseStatus.activeReasons.map((reason) => (
                    <span
                      key={reason}
                      data-pause-reason-badge={reason}
                      className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-100"
                    >
                      {formatPauseReasonLabel(reason)}
                    </span>
                  ))}
                  {pauseStatus.corkedAudio && (
                    <span className="rounded-full bg-black/25 px-1.5 py-0.5 text-[10px] font-medium text-amber-200/90">
                      Audio corked
                    </span>
                  )}
                </div>
              </div>
            )}

            {pauseStatus.paused && pauseStatus.suspendedPids.length > 0 && (
              <p className="font-mono text-[10px] text-amber-100/80">
                Suspended PIDs: {pauseStatus.suspendedPids.join(", ")}
              </p>
            )}

            {pauseStatus.recoveredPids.length > 0 && (
              <p
                data-testid="play-pause-recovered-pids"
                className="text-[11px] text-amber-100"
              >
                Recovered paused PIDs at startup:{" "}
                <span className="font-mono font-semibold">
                  {pauseStatus.recoveredPids.join(", ")}
                </span>
              </p>
            )}

            {pauseNoticeText && (
              <div
                role="status"
                data-testid="play-pause-notice"
                className="flex items-start gap-1.5 text-[11px] text-amber-100/95"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span>{pauseNoticeText}</span>
              </div>
            )}

            {canForceResume && (
              <button
                type="button"
                aria-label="Resume paused game"
                disabled={disabled || resumingPause}
                onClick={() => void handleResumePausedGame()}
                className="inline-flex h-7.5 w-full items-center justify-center gap-1.5 rounded-lg bg-amber-400 px-3 text-[11px] font-semibold text-neutral-950 transition hover:bg-amber-300 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              >
                <PlayCircle className="h-3.5 w-3.5" />
                <span>
                  {resumingPause ? "Resuming…" : "Resume paused game"}
                </span>
              </button>
            )}

            {resumeError && (
              <p role="alert" className="text-[10px] text-rose-300">
                {resumeError}
              </p>
            )}
          </div>
        )}
      </div>

      {/* 3. Menu Chord, Lookup Substitute & Scan-After-Press */}
      <div className="space-y-2 border-t border-[var(--border-subtle)]/70 pt-2">
        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Enable background gamepad
          </span>
          <input
            type="checkbox"
            aria-label="Enable background gamepad"
            checked={gamepad.enabled}
            disabled={disabled}
            onChange={(e) =>
              commitGamepad({ ...gamepad, enabled: e.target.checked })
            }
            className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
          />
        </label>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--m3-on-surface)]">
              Radial menu chord
            </span>
            <span
              data-testid="gamepad-chord-preview"
              className="rounded bg-[var(--m3-surface-high)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--m3-on-surface)]"
            >
              {formatGamepadChord(gamepad.menuChord, effectiveFamily)}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="Menu chord primary button"
              value={chordPrimary}
              disabled={disabled}
              onChange={(e) =>
                handleChordChange(
                  e.target.value as GamepadButton,
                  chordSecondary,
                )
              }
              className="h-7.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
            >
              {SELECTABLE_GAMEPAD_BUTTONS.map((btn) => (
                <option key={btn} value={btn}>
                  {formatGamepadButton(btn, effectiveFamily)}
                </option>
              ))}
            </select>
            <select
              aria-label="Menu chord secondary button"
              value={chordSecondary}
              disabled={disabled}
              onChange={(e) =>
                handleChordChange(
                  chordPrimary,
                  e.target.value as GamepadButton | "",
                )
              }
              className="h-7.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
            >
              <option value="">Single button</option>
              {SELECTABLE_GAMEPAD_BUTTONS.filter(
                (btn) => btn !== chordPrimary,
              ).map((btn) => (
                <option key={btn} value={btn}>
                  + {formatGamepadButton(btn, effectiveFamily)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Steam Deck menu button
          </span>
          <select
            aria-label="Steam Deck menu button"
            value={gamepad.steamDeckMenuButton ?? ""}
            disabled={disabled}
            onChange={(e) => {
              const val = e.target.value as GamepadButton | "";
              commitGamepad({
                ...gamepad,
                steamDeckMenuButton: val === "" ? null : val,
              });
            }}
            className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
          >
            <option value="">None</option>
            {SELECTABLE_GAMEPAD_BUTTONS.map((btn) => (
              <option key={btn} value={btn}>
                {formatGamepadButton(btn, effectiveFamily)}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Keyboard menu fallback
          </span>
          <input
            type="text"
            aria-label="Keyboard menu fallback"
            value={gamepad.keyboardFallback}
            disabled={disabled}
            placeholder="Shift+F9"
            onChange={(e) =>
              commitGamepad({ ...gamepad, keyboardFallback: e.target.value })
            }
            className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 font-mono text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
          />
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Lookup hold button
          </span>
          <select
            aria-label="Lookup gamepad button"
            value={gamepad.lookupGamepadButton ?? ""}
            disabled={disabled}
            onChange={(e) => {
              const val = e.target.value as GamepadButton | "";
              commitGamepad({
                ...gamepad,
                lookupGamepadButton: val === "" ? null : val,
              });
            }}
            className="h-7.5 w-36 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
          >
            <option value="">None</option>
            {SELECTABLE_GAMEPAD_BUTTONS.map((btn) => (
              <option key={btn} value={btn}>
                {formatGamepadButton(btn, effectiveFamily)}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Scan after button press (OCR)
          </span>
          <input
            type="checkbox"
            aria-label="Scan after button press"
            checked={gamepad.scanAfterButtonPress}
            disabled={disabled}
            onChange={(e) =>
              commitGamepad({
                ...gamepad,
                scanAfterButtonPress: e.target.checked,
              })
            }
            className="h-3.5 w-3.5 accent-[var(--m3-primary)] cursor-pointer disabled:cursor-not-allowed"
          />
        </label>

        {gamepad.scanAfterButtonPress && (
          <div className="space-y-2 rounded-lg border border-[var(--border-subtle)]/70 bg-[var(--m3-surface-low)]/50 p-2">
            <label className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--m3-on-surface)]">
                Scan trigger button
              </span>
              <select
                aria-label="Scan trigger button"
                value={gamepad.scanTriggerButton ?? "a"}
                disabled={disabled}
                onChange={(e) =>
                  commitGamepad({
                    ...gamepad,
                    scanTriggerButton: e.target.value as GamepadButton,
                  })
                }
                className="h-7 w-32 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
              >
                {SELECTABLE_GAMEPAD_BUTTONS.map((btn) => (
                  <option key={btn} value={btn}>
                    {formatGamepadButton(btn, effectiveFamily)}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--m3-on-surface)]">
                Scan delay
              </span>
              <div className="flex w-36 items-center gap-2">
                <input
                  type="range"
                  aria-label="Scan after press delay"
                  min={50}
                  max={3000}
                  step={50}
                  value={gamepad.scanAfterDelayMs}
                  disabled={disabled}
                  onChange={(e) =>
                    commitGamepad({
                      ...gamepad,
                      scanAfterDelayMs: Math.round(
                        clamp(Number(e.target.value), 50, 3000),
                      ),
                    })
                  }
                  className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
                />
                <span
                  data-testid="scan-delay-label"
                  className="w-11 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]"
                >
                  {gamepad.scanAfterDelayMs}ms
                </span>
              </div>
            </label>
          </div>
        )}

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Stick deadzone
          </span>
          <div className="flex w-36 items-center gap-2">
            <input
              type="range"
              aria-label="Stick deadzone"
              min={5}
              max={60}
              step={1}
              value={deadzonePct}
              disabled={disabled}
              onChange={(e) =>
                commitGamepad({
                  ...gamepad,
                  deadzone: roundTwoDecimals(
                    clamp(Number(e.target.value) / 100, 0.05, 0.6),
                  ),
                })
              }
              className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
            />
            <span className="w-8 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]">
              {deadzonePct}%
            </span>
          </div>
        </label>
      </div>

      {/* 4. Customizable 8-Slot Radial Menu Editor */}
      <div className="space-y-2 border-t border-[var(--border-subtle)]/70 pt-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-[var(--m3-on-surface)]">
            Radial Menu Slots ({radialMenu.slots.length}/{MAX_RADIAL_SLOTS})
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => commitRadialMenu({ ...DEFAULT_RADIAL_MENU_CONFIG })}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-1.5 py-0.5 text-[10px] text-[var(--m3-on-surface-variant)] hover:text-[var(--m3-on-surface)] cursor-pointer disabled:opacity-45"
          >
            <RotateCcw className="h-2.5 w-2.5" />
            <span>Reset</span>
          </button>
        </div>

        <ul
          aria-label="Radial menu slots"
          className="space-y-1"
        >
          {radialMenu.slots.map((slotId, index) => {
            const meta = getRadialSlotMeta(slotId);
            const shortcutValue = radialMenu.shortcuts?.[slotId] ?? "";
            return (
              <li
                key={slotId}
                data-testid={`radial-slot-row-${slotId}`}
                className="flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 py-1"
              >
                <span className="w-4 text-center font-mono text-[10px] text-[var(--m3-on-surface-variant)]">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--m3-on-surface)]">
                  {meta.label}
                </span>
                <input
                  type="text"
                  aria-label={`Shortcut for ${meta.label}`}
                  value={shortcutValue}
                  placeholder={meta.defaultShortcut}
                  disabled={disabled}
                  onChange={(e) => {
                    const nextShortcuts = { ...(radialMenu.shortcuts ?? {}) };
                    const val = e.target.value;
                    if (val.trim()) {
                      nextShortcuts[slotId] = val;
                    } else {
                      delete nextShortcuts[slotId];
                    }
                    commitRadialMenu({
                      ...radialMenu,
                      shortcuts: nextShortcuts,
                    });
                  }}
                  className="h-6 w-20 rounded border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 font-mono text-[10px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                />
                <button
                  type="button"
                  aria-label={`Move ${meta.label} up`}
                  disabled={disabled || index === 0}
                  onClick={() =>
                    commitRadialMenu({
                      ...radialMenu,
                      slots: reorderRadialSlots(
                        radialMenu.slots,
                        index,
                        index - 1,
                      ),
                    })
                  }
                  className="rounded p-0.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  aria-label={`Move ${meta.label} down`}
                  disabled={disabled || index === radialMenu.slots.length - 1}
                  onClick={() =>
                    commitRadialMenu({
                      ...radialMenu,
                      slots: reorderRadialSlots(
                        radialMenu.slots,
                        index,
                        index + 1,
                      ),
                    })
                  }
                  className="rounded p-0.5 text-[var(--m3-on-surface-variant)] hover:bg-[var(--m3-surface-high)] hover:text-[var(--m3-on-surface)] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${meta.label}`}
                  disabled={disabled || radialMenu.slots.length <= 1}
                  onClick={() =>
                    commitRadialMenu({
                      ...radialMenu,
                      slots: removeRadialSlot(radialMenu.slots, index),
                    })
                  }
                  className="rounded p-0.5 text-[var(--m3-on-surface-variant)] hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </li>
            );
          })}
        </ul>

        {availableSlotsToAdd.length > 0 && (
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Add radial menu slot"
              value={effectiveSlotToAdd}
              disabled={disabled || radialMenu.slots.length >= MAX_RADIAL_SLOTS}
              onChange={(e) => setSlotToAdd(e.target.value as RadialSlotId)}
              className="h-7 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 text-[11px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none disabled:opacity-50"
            >
              {availableSlotsToAdd.map((id) => (
                <option key={id} value={id}>
                  {getRadialSlotMeta(id).label}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="Add slot"
              disabled={
                disabled ||
                !effectiveSlotToAdd ||
                radialMenu.slots.length >= MAX_RADIAL_SLOTS
              }
              onClick={() => {
                if (!effectiveSlotToAdd) return;
                commitRadialMenu({
                  ...radialMenu,
                  slots: addRadialSlot(radialMenu.slots, effectiveSlotToAdd),
                });
              }}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--m3-primary)] px-2.5 text-[11px] font-semibold text-[var(--m3-on-primary)] transition hover:opacity-90 disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
            >
              <Plus className="h-3 w-3" />
              <span>Add</span>
            </button>
          </div>
        )}

        {unassignedPauseSlots.length > 0 && (
          <div className="space-y-1 pt-1">
            <span className="block text-[10px] font-semibold text-[var(--m3-on-surface-variant)]">
              Pause Action Shortcuts
            </span>
            {unassignedPauseSlots.map((slotId) => {
              const meta = getRadialSlotMeta(slotId);
              const shortcutValue = radialMenu.shortcuts?.[slotId] ?? "";
              return (
                <div
                  key={slotId}
                  data-testid={`pause-shortcut-row-${slotId}`}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--m3-surface-low)] px-2 py-1"
                >
                  <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-[var(--m3-on-surface)]">
                    {meta.label}
                  </span>
                  <input
                    type="text"
                    aria-label={`Shortcut for ${meta.label}`}
                    value={shortcutValue}
                    placeholder={meta.defaultShortcut}
                    disabled={disabled}
                    onChange={(e) => {
                      const nextShortcuts = { ...(radialMenu.shortcuts ?? {}) };
                      const val = e.target.value;
                      if (val.trim()) {
                        nextShortcuts[slotId] = val;
                      } else {
                        delete nextShortcuts[slotId];
                      }
                      commitRadialMenu({
                        ...radialMenu,
                        shortcuts: nextShortcuts,
                      });
                    }}
                    className="h-6 w-24 rounded border border-[var(--border-subtle)] bg-[var(--m3-surface)] px-1.5 font-mono text-[10px] text-[var(--m3-on-surface)] focus:border-[var(--m3-primary)] focus:outline-none"
                  />
                </div>
              );
            })}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 pt-1">
          <label className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--m3-on-surface)]">
              Base color
            </span>
            <input
              type="color"
              aria-label="Radial base color"
              value={radialMenu.baseColor}
              disabled={disabled}
              onChange={(e) =>
                commitRadialMenu({ ...radialMenu, baseColor: e.target.value })
              }
              className="h-6 w-8 cursor-pointer rounded border border-[var(--border-subtle)] bg-transparent p-0 disabled:cursor-not-allowed"
            />
          </label>
          <label className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--m3-on-surface)]">
              Accent color
            </span>
            <input
              type="color"
              aria-label="Radial accent color"
              value={radialMenu.accentColor}
              disabled={disabled}
              onChange={(e) =>
                commitRadialMenu({ ...radialMenu, accentColor: e.target.value })
              }
              className="h-6 w-8 cursor-pointer rounded border border-[var(--border-subtle)] bg-transparent p-0 disabled:cursor-not-allowed"
            />
          </label>
        </div>

        <label className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--m3-on-surface)]">
            Radial opacity
          </span>
          <div className="flex w-36 items-center gap-2">
            <input
              type="range"
              aria-label="Radial menu opacity"
              min={20}
              max={100}
              step={1}
              value={radialOpacityPct}
              disabled={disabled}
              onChange={(e) =>
                commitRadialMenu({
                  ...radialMenu,
                  opacity: roundTwoDecimals(
                    clampRadialOpacity(Number(e.target.value) / 100),
                  ),
                })
              }
              className="flex-1 accent-[var(--m3-primary)] cursor-pointer"
            />
            <span
              data-testid="radial-opacity-label"
              className="w-8 text-right font-mono text-[10px] tabular-nums text-[var(--m3-on-surface-variant)]"
            >
              {radialOpacityPct}%
            </span>
          </div>
        </label>
      </div>
    </section>
  );
}
