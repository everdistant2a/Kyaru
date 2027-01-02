import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  AppWindow,
  ArrowLeft,
  BookmarkPlus,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  History,
  Move,
  Pause,
  Play,
  ScanText,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Terminal,
} from "lucide-react";
import type {
  CardLook,
  NormalizedRect,
  ShowCardMode,
  TextSourceMode,
} from "../services/types";
import {
  getGamepadGlyphs,
  type GamepadButton,
  type GamepadFamily,
} from "./gamepadGlyphs";
import {
  clampCardRectNorm,
  DEFAULT_RADIAL_DEADZONE,
  getRadialSlotMeta,
  normalizeRadialMenuConfig,
  nudgeCardRectNorm,
  resolveEffectiveRadialSlots,
  resolveStickSlotIndex,
  stepRadialSlotIndex,
  type RadialMenuConfig,
  type RadialSlotId,
} from "./radialConfig";

export interface HookThreadOption {
  id: string;
  label: string;
  sample?: string;
  active: boolean;
}

export interface RadialMenuActionPayload {
  slotId: RadialSlotId;
  slotIndex: number;
}

export type RadialMenuViewMode = "wheel" | "text_hooker" | "move_resize";

export interface RadialGamepadEventLike {
  kind: string;
  button?: GamepadButton;
  pressedButtons?: readonly GamepadButton[];
  leftStick?: { x: number; y: number };
  rightStick?: { x: number; y: number };
}

export interface RadialMenuHandle {
  handleButtonDown: (
    button: GamepadButton,
    pressedButtons?: readonly GamepadButton[],
  ) => void;
  handleButtonUp: (button: GamepadButton) => void;
  handleStickMove: (
    leftStick: { x: number; y: number },
    rightStick?: { x: number; y: number },
  ) => void;
  handleGamepadEvent: (event: RadialGamepadEventLike) => void;
  openTextHookerSubmenu: () => void;
  returnToWheel: () => void;
}

export interface RadialMenuProps {
  open: boolean;
  config?: Partial<RadialMenuConfig> | null;
  sourceMode?: TextSourceMode;
  family?: GamepadFamily;
  deadzone?: number;
  stickX?: number;
  stickY?: number;
  rightStickX?: number;
  rightStickY?: number;
  initialView?: RadialMenuViewMode;
  autoOcrEnabled?: boolean;
  lookupPaused?: boolean;
  readAlongActive?: boolean;
  openTextHookerInline?: boolean;
  onSelectAction: (payload: RadialMenuActionPayload) => void;
  onClose: () => void;
  // Text Hooker Submenu props
  hookThreads?: HookThreadOption[];
  onSelectHookThread?: (threadId: string) => void;
  showCard?: ShowCardMode;
  onChangeShowCard?: (next: ShowCardMode) => void;
  cardLook?: CardLook;
  onChangeCardLook?: (next: CardLook) => void;
  autoAlign?: boolean;
  onChangeAutoAlign?: (next: boolean) => void;
  cardRectNorm?: NormalizedRect;
  onPreviewCardRectNorm?: (rect: NormalizedRect) => void;
  onCommitCardRectNorm?: (rect: NormalizedRect) => void;
  onCancelCardRectNorm?: (originalRect: NormalizedRect) => void;
  onOpenTextHookerSubmenu?: () => void;
}

const DEFAULT_CARD_RECT_NORM: NormalizedRect = {
  x: 0.14,
  y: 0.74,
  width: 0.72,
  height: 0.2,
};

const SHOW_CARD_MODES: readonly ShowCardMode[] = [
  "always",
  "while_holding_lookup",
  "never",
];

const SHOW_CARD_LABELS: Record<ShowCardMode, string> = {
  always: "Always",
  while_holding_lookup: "While Holding Lookup",
  never: "Never",
};

const CARD_LOOK_MODES: readonly CardLook[] = [
  "theme",
  "light",
  "dark",
  "blend",
  "transparent",
];

const CARD_LOOK_LABELS: Record<CardLook, string> = {
  theme: "Theme",
  light: "Light",
  dark: "Dark",
  blend: "Blend",
  transparent: "Transparent",
};

const DPAD_MOVE_STEP = 0.02;
const DPAD_RESIZE_STEP = 0.02;
const STICK_MOVE_STEP = 0.025;
const STICK_RESIZE_STEP = 0.025;

const WHEEL_SIZE = 440;
const WHEEL_CX = WHEEL_SIZE / 2;
const WHEEL_CY = WHEEL_SIZE / 2;
const R_OUTER = 198;
const R_INNER = 84;
const R_LABEL = (R_OUTER + R_INNER) / 2;

type SubmenuRow =
  | { kind: "thread"; id: string; thread: HookThreadOption }
  | { kind: "show_card"; id: "show_card" }
  | { kind: "card_look"; id: "card_look" }
  | { kind: "auto_align"; id: "auto_align" }
  | { kind: "move_resize"; id: "move_resize" };

function cycleOption<T>(list: readonly T[], current: T, delta: -1 | 1): T {
  const idx = list.indexOf(current);
  const safeIdx = idx >= 0 ? idx : 0;
  return list[(safeIdx + delta + list.length) % list.length];
}

function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function polarToCartesian(
  cx: number,
  cy: number,
  radius: number,
  angleDeg: number,
): { x: number; y: number } {
  const rad = degToRad(angleDeg);
  return {
    x: cx + radius * Math.cos(rad),
    y: cy + radius * Math.sin(rad),
  };
}

function buildWedgePath(
  cx: number,
  cy: number,
  rInner: number,
  rOuter: number,
  slotIndex: number,
  slotCount: number,
): string {
  if (slotCount <= 1) {
    // Full donut ring using two 180-degree arcs.
    return [
      `M ${cx} ${cy - rOuter}`,
      `A ${rOuter} ${rOuter} 0 1 1 ${cx} ${cy + rOuter}`,
      `A ${rOuter} ${rOuter} 0 1 1 ${cx} ${cy - rOuter}`,
      `M ${cx} ${cy - rInner}`,
      `A ${rInner} ${rInner} 0 1 0 ${cx} ${cy + rInner}`,
      `A ${rInner} ${rInner} 0 1 0 ${cx} ${cy - rInner}`,
      "Z",
    ].join(" ");
  }

  const stepDeg = 360 / slotCount;
  const centerDeg = -90 + slotIndex * stepDeg;
  const gapDeg = Math.min(1.6, stepDeg * 0.06);
  const startDeg = centerDeg - stepDeg / 2 + gapDeg;
  const endDeg = centerDeg + stepDeg / 2 - gapDeg;
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;

  const outerStart = polarToCartesian(cx, cy, rOuter, startDeg);
  const outerEnd = polarToCartesian(cx, cy, rOuter, endDeg);
  const innerEnd = polarToCartesian(cx, cy, rInner, endDeg);
  const innerStart = polarToCartesian(cx, cy, rInner, startDeg);

  return [
    `M ${outerStart.x.toFixed(2)} ${outerStart.y.toFixed(2)}`,
    `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${outerEnd.x.toFixed(2)} ${outerEnd.y.toFixed(2)}`,
    `L ${innerEnd.x.toFixed(2)} ${innerEnd.y.toFixed(2)}`,
    `A ${rInner} ${rInner} 0 ${largeArc} 0 ${innerStart.x.toFixed(2)} ${innerStart.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function parseHexColor(color: string): [number, number, number] | null {
  const hex = color.trim().replace(/^#/, "");
  if (hex.length === 3 && /^[0-9a-f]{3}$/i.test(hex)) {
    return [
      parseInt(hex[0] + hex[0], 16),
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
    ];
  }
  if (hex.length === 6 && /^[0-9a-f]{6}$/i.test(hex)) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  return null;
}

function pickContrastInk(bgColor: string): string {
  const rgb = parseHexColor(bgColor);
  if (!rgb) return "#f8fafc";
  const [r, g, b] = rgb;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.58 ? "#09090b" : "#f8fafc";
}

function renderSlotIcon(
  slotId: RadialSlotId,
  lookupPaused: boolean,
  className = "h-4 w-4",
): ReactNode {
  switch (slotId) {
    case "scan":
      return <ScanText className={className} />;
    case "read_along":
      return <BookOpen className={className} />;
    case "auto_ocr":
      return <Sparkles className={className} />;
    case "text_hooker":
      return <Terminal className={className} />;
    case "recent_text":
      return <History className={className} />;
    case "mine_latest":
      return <BookmarkPlus className={className} />;
    case "pause_game":
      return lookupPaused ? (
        <Play className={className} />
      ) : (
        <Pause className={className} />
      );
    case "pause_and_scan":
      return (
        <span className="inline-flex items-center gap-0.5">
          <Pause className="h-3.5 w-3.5" />
          <ScanText className="h-3.5 w-3.5" />
        </span>
      );
    case "pause_and_read_along":
      return (
        <span className="inline-flex items-center gap-0.5">
          <Pause className="h-3.5 w-3.5" />
          <BookOpen className="h-3.5 w-3.5" />
        </span>
      );
    case "show_kyaru":
      return <AppWindow className={className} />;
    case "settings":
      return <Settings className={className} />;
  }
}

export const RadialMenu = forwardRef<RadialMenuHandle, RadialMenuProps>(
  function RadialMenu(
    {
      open,
      config,
      sourceMode = "ocr",
      family = "xbox",
      deadzone = DEFAULT_RADIAL_DEADZONE,
      stickX = 0,
      stickY = 0,
      rightStickX = 0,
      rightStickY = 0,
      initialView = "wheel",
      autoOcrEnabled = false,
      lookupPaused = false,
      readAlongActive = false,
      openTextHookerInline = true,
      onSelectAction,
      onClose,
      hookThreads = [],
      onSelectHookThread,
      showCard = "always",
      onChangeShowCard,
      cardLook = "theme",
      onChangeCardLook,
      autoAlign = true,
      onChangeAutoAlign,
      cardRectNorm = DEFAULT_CARD_RECT_NORM,
      onPreviewCardRectNorm,
      onCommitCardRectNorm,
      onCancelCardRectNorm,
      onOpenTextHookerSubmenu,
    },
    ref,
  ) {
    const resolvedConfig = useMemo(
      () => normalizeRadialMenuConfig(config),
      [config],
    );
    const isHookedGame = sourceMode !== "ocr";
    const effectiveSlots = useMemo(
      () => resolveEffectiveRadialSlots(config?.slots, isHookedGame),
      [config?.slots, isHookedGame],
    );
    const glyphs = useMemo(() => getGamepadGlyphs(family), [family]);

    const [viewMode, setViewMode] = useState<RadialMenuViewMode>(initialView);
    const [selectedIndex, setSelectedIndex] = useState<number>(0);
    const [submenuRowIndex, setSubmenuRowIndex] = useState<number>(0);
    const [draftCardRect, setDraftCardRect] = useState<NormalizedRect>(() =>
      clampCardRectNorm(cardRectNorm),
    );
    const [liveLeftStick, setLiveLeftStick] = useState<{
      x: number;
      y: number;
    }>({ x: stickX, y: stickY });

    const originalCardRectRef = useRef<NormalizedRect>(
      clampCardRectNorm(cardRectNorm),
    );
    const draftCardRectRef = useRef<NormalizedRect>(draftCardRect);
    draftCardRectRef.current = draftCardRect;

    const viewModeRef = useRef<RadialMenuViewMode>(viewMode);
    viewModeRef.current = viewMode;
    const selectedIndexRef = useRef<number>(selectedIndex);
    selectedIndexRef.current = selectedIndex;
    const submenuRowIndexRef = useRef<number>(submenuRowIndex);
    submenuRowIndexRef.current = submenuRowIndex;
    const resizeModifierHeldRef = useRef<boolean>(false);

    const submenuRows = useMemo<SubmenuRow[]>(() => {
      const rows: SubmenuRow[] = hookThreads.map((thread) => ({
        kind: "thread",
        id: `thread:${thread.id}`,
        thread,
      }));
      rows.push(
        { kind: "show_card", id: "show_card" },
        { kind: "card_look", id: "card_look" },
        { kind: "auto_align", id: "auto_align" },
        { kind: "move_resize", id: "move_resize" },
      );
      return rows;
    }, [hookThreads]);

    const submenuRowsRef = useRef<SubmenuRow[]>(submenuRows);
    submenuRowsRef.current = submenuRows;

    const updateViewMode = useCallback((next: RadialMenuViewMode) => {
      viewModeRef.current = next;
      setViewMode(next);
    }, []);

    const updateSelectedIndex = useCallback(
      (nextOrFn: number | ((prev: number) => number)) => {
        const next =
          typeof nextOrFn === "function"
            ? nextOrFn(selectedIndexRef.current)
            : nextOrFn;
        selectedIndexRef.current = next;
        setSelectedIndex(next);
      },
      [],
    );

    const updateSubmenuRowIndex = useCallback(
      (nextOrFn: number | ((prev: number) => number)) => {
        const next =
          typeof nextOrFn === "function"
            ? nextOrFn(submenuRowIndexRef.current)
            : nextOrFn;
        submenuRowIndexRef.current = next;
        setSubmenuRowIndex(next);
      },
      [],
    );

    const safeSelectedIndex =
      effectiveSlots.length > 0
        ? Math.min(Math.max(0, selectedIndex), effectiveSlots.length - 1)
        : 0;

    const safeSubmenuRowIndex =
      submenuRows.length > 0
        ? Math.min(Math.max(0, submenuRowIndex), submenuRows.length - 1)
        : 0;

    // Reset state cleanly when opening the menu.
    const prevOpenRef = useRef<boolean>(false);
    useEffect(() => {
      const wasOpen = prevOpenRef.current;
      prevOpenRef.current = open;
      if (open && !wasOpen) {
        const clamped = clampCardRectNorm(cardRectNorm);
        originalCardRectRef.current = clamped;
        draftCardRectRef.current = clamped;
        updateViewMode(initialView);
        updateSelectedIndex(0);
        updateSubmenuRowIndex(0);
        setDraftCardRect(clamped);
        setLiveLeftStick({ x: stickX, y: stickY });
        resizeModifierHeldRef.current = false;
      }
    }, [
      open,
      initialView,
      cardRectNorm,
      stickX,
      stickY,
      updateViewMode,
      updateSelectedIndex,
      updateSubmenuRowIndex,
    ]);

    // Sync cardRectNorm prop while not actively dragging/resizing.
    useEffect(() => {
      if (viewMode !== "move_resize") {
        const clamped = clampCardRectNorm(cardRectNorm);
        draftCardRectRef.current = clamped;
        setDraftCardRect(clamped);
        originalCardRectRef.current = clamped;
      }
    }, [cardRectNorm, viewMode]);

    const applyCardRectDelta = useCallback(
      (delta: { dx?: number; dy?: number; dw?: number; dh?: number }) => {
        const next = nudgeCardRectNorm(draftCardRectRef.current, delta);
        draftCardRectRef.current = next;
        setDraftCardRect(next);
        onPreviewCardRectNorm?.(next);
      },
      [onPreviewCardRectNorm],
    );

    const enterMoveResizeMode = useCallback(() => {
      const clamped = clampCardRectNorm(cardRectNorm);
      originalCardRectRef.current = clamped;
      draftCardRectRef.current = clamped;
      setDraftCardRect(clamped);
      resizeModifierHeldRef.current = false;
      updateViewMode("move_resize");
    }, [cardRectNorm, updateViewMode]);

    const commitMoveResize = useCallback(() => {
      onCommitCardRectNorm?.(draftCardRectRef.current);
      resizeModifierHeldRef.current = false;
      updateViewMode("text_hooker");
    }, [onCommitCardRectNorm, updateViewMode]);

    const cancelMoveResize = useCallback(() => {
      const original = originalCardRectRef.current;
      draftCardRectRef.current = original;
      setDraftCardRect(original);
      onPreviewCardRectNorm?.(original);
      onCancelCardRectNorm?.(original);
      resizeModifierHeldRef.current = false;
      updateViewMode("text_hooker");
    }, [onCancelCardRectNorm, onPreviewCardRectNorm, updateViewMode]);

    const confirmWheelSlot = useCallback(
      (index: number) => {
        const slotId = effectiveSlots[index];
        if (!slotId) return;
        onSelectAction({ slotId, slotIndex: index });
        if (slotId === "text_hooker" && openTextHookerInline) {
          updateSubmenuRowIndex(0);
          updateViewMode("text_hooker");
          onOpenTextHookerSubmenu?.();
        }
      },
      [
        effectiveSlots,
        onSelectAction,
        openTextHookerInline,
        onOpenTextHookerSubmenu,
        updateSubmenuRowIndex,
        updateViewMode,
      ],
    );

    const activateSubmenuRow = useCallback(
      (row: SubmenuRow, direction: -1 | 1 = 1) => {
        switch (row.kind) {
          case "thread":
            onSelectHookThread?.(row.thread.id);
            break;
          case "show_card":
            onChangeShowCard?.(cycleOption(SHOW_CARD_MODES, showCard, direction));
            break;
          case "card_look":
            onChangeCardLook?.(cycleOption(CARD_LOOK_MODES, cardLook, direction));
            break;
          case "auto_align":
            onChangeAutoAlign?.(!autoAlign);
            break;
          case "move_resize":
            enterMoveResizeMode();
            break;
        }
      },
      [
        autoAlign,
        cardLook,
        enterMoveResizeMode,
        onChangeAutoAlign,
        onChangeCardLook,
        onChangeShowCard,
        onSelectHookThread,
        showCard,
      ],
    );

    const handleStickMove = useCallback(
      (
        leftStick: { x: number; y: number },
        rightStick?: { x: number; y: number },
      ) => {
        if (!open) return;
        setLiveLeftStick(leftStick);

        const mode = viewModeRef.current;
        if (mode === "wheel") {
          const idx = resolveStickSlotIndex(
            leftStick.x,
            leftStick.y,
            effectiveSlots.length,
            deadzone,
          );
          if (idx !== null) {
            updateSelectedIndex(idx);
          }
          return;
        }

        if (mode === "move_resize") {
          const leftMag = Math.hypot(leftStick.x, leftStick.y);
          const rightX = rightStick?.x ?? 0;
          const rightY = rightStick?.y ?? 0;
          const rightMag = Math.hypot(rightX, rightY);

          const dx = leftMag >= deadzone ? leftStick.x * STICK_MOVE_STEP : 0;
          const dy = leftMag >= deadzone ? leftStick.y * STICK_MOVE_STEP : 0;
          const dw = rightMag >= deadzone ? rightX * STICK_RESIZE_STEP : 0;
          const dh = rightMag >= deadzone ? rightY * STICK_RESIZE_STEP : 0;

          if (dx !== 0 || dy !== 0 || dw !== 0 || dh !== 0) {
            applyCardRectDelta({ dx, dy, dw, dh });
          }
        }
      },
      [
        applyCardRectDelta,
        deadzone,
        effectiveSlots.length,
        open,
        updateSelectedIndex,
      ],
    );

    // React to declarative stick props when parent updates them.
    const prevStickPropsRef = useRef({
      stickX,
      stickY,
      rightStickX,
      rightStickY,
    });
    useEffect(() => {
      if (!open) {
        prevStickPropsRef.current = {
          stickX,
          stickY,
          rightStickX,
          rightStickY,
        };
        return;
      }
      const prev = prevStickPropsRef.current;
      const leftChanged = prev.stickX !== stickX || prev.stickY !== stickY;
      const rightChanged =
        prev.rightStickX !== rightStickX || prev.rightStickY !== rightStickY;
      prevStickPropsRef.current = {
        stickX,
        stickY,
        rightStickX,
        rightStickY,
      };
      if (leftChanged || rightChanged) {
        handleStickMove(
          { x: stickX, y: stickY },
          { x: rightStickX, y: rightStickY },
        );
      }
    }, [open, stickX, stickY, rightStickX, rightStickY, handleStickMove]);

    // Also aim wheel immediately if mounted open with a deflected stick.
    useEffect(() => {
      if (!open || viewMode !== "wheel") return;
      const idx = resolveStickSlotIndex(
        stickX,
        stickY,
        effectiveSlots.length,
        deadzone,
      );
      if (idx !== null) {
        updateSelectedIndex(idx);
      }
    }, [
      open,
      viewMode,
      stickX,
      stickY,
      effectiveSlots.length,
      deadzone,
      updateSelectedIndex,
    ]);

    const handleButtonUp = useCallback((button: GamepadButton) => {
      if (button === "lb" || button === "rb") {
        resizeModifierHeldRef.current = false;
      }
    }, []);

    const handleButtonDown = useCallback(
      (
        button: GamepadButton,
        pressedButtons?: readonly GamepadButton[],
      ) => {
        if (!open) return;

        if (button === "lb" || button === "rb") {
          resizeModifierHeldRef.current = true;
        }
        const resizeModActive =
          resizeModifierHeldRef.current ||
          Boolean(
            pressedButtons?.includes("lb") || pressedButtons?.includes("rb"),
          );

        const mode = viewModeRef.current;

        if (mode === "wheel") {
          switch (button) {
            case "dpad_right":
            case "dpad_down":
              updateSelectedIndex((prev) =>
                stepRadialSlotIndex(prev, 1, effectiveSlots.length),
              );
              return;
            case "dpad_left":
            case "dpad_up":
              updateSelectedIndex((prev) =>
                stepRadialSlotIndex(prev, -1, effectiveSlots.length),
              );
              return;
            case "a": {
              const idx = Math.min(
                Math.max(0, selectedIndexRef.current),
                Math.max(0, effectiveSlots.length - 1),
              );
              confirmWheelSlot(idx);
              return;
            }
            case "b":
              onClose();
              return;
            default:
              return;
          }
        }

        if (mode === "text_hooker") {
          const rows = submenuRowsRef.current;
          const idx = Math.min(
            Math.max(0, submenuRowIndexRef.current),
            Math.max(0, rows.length - 1),
          );
          const currentRow = rows[idx];

          switch (button) {
            case "dpad_up":
              updateSubmenuRowIndex((prev) =>
                stepRadialSlotIndex(prev, -1, rows.length),
              );
              return;
            case "dpad_down":
              updateSubmenuRowIndex((prev) =>
                stepRadialSlotIndex(prev, 1, rows.length),
              );
              return;
            case "dpad_left":
              if (currentRow && currentRow.kind !== "move_resize") {
                if (currentRow.kind === "thread" && hookThreads.length > 1) {
                  const activeIdx = hookThreads.findIndex((t) => t.active);
                  const nextIdx = stepRadialSlotIndex(
                    activeIdx >= 0 ? activeIdx : 0,
                    -1,
                    hookThreads.length,
                  );
                  onSelectHookThread?.(hookThreads[nextIdx].id);
                } else {
                  activateSubmenuRow(currentRow, -1);
                }
              }
              return;
            case "dpad_right":
              if (currentRow && currentRow.kind !== "move_resize") {
                if (currentRow.kind === "thread" && hookThreads.length > 1) {
                  const activeIdx = hookThreads.findIndex((t) => t.active);
                  const nextIdx = stepRadialSlotIndex(
                    activeIdx >= 0 ? activeIdx : 0,
                    1,
                    hookThreads.length,
                  );
                  onSelectHookThread?.(hookThreads[nextIdx].id);
                } else {
                  activateSubmenuRow(currentRow, 1);
                }
              }
              return;
            case "a":
              if (currentRow) {
                activateSubmenuRow(currentRow, 1);
              }
              return;
            case "b":
              updateViewMode("wheel");
              return;
            default:
              return;
          }
        }

        if (mode === "move_resize") {
          switch (button) {
            case "dpad_left":
              applyCardRectDelta(
                resizeModActive
                  ? { dw: -DPAD_RESIZE_STEP }
                  : { dx: -DPAD_MOVE_STEP },
              );
              return;
            case "dpad_right":
              applyCardRectDelta(
                resizeModActive
                  ? { dw: DPAD_RESIZE_STEP }
                  : { dx: DPAD_MOVE_STEP },
              );
              return;
            case "dpad_up":
              applyCardRectDelta(
                resizeModActive
                  ? { dh: -DPAD_RESIZE_STEP }
                  : { dy: -DPAD_MOVE_STEP },
              );
              return;
            case "dpad_down":
              applyCardRectDelta(
                resizeModActive
                  ? { dh: DPAD_RESIZE_STEP }
                  : { dy: DPAD_MOVE_STEP },
              );
              return;
            case "a":
              commitMoveResize();
              return;
            case "b":
              cancelMoveResize();
              return;
            default:
              return;
          }
        }
      },
      [
        activateSubmenuRow,
        applyCardRectDelta,
        cancelMoveResize,
        commitMoveResize,
        confirmWheelSlot,
        effectiveSlots.length,
        hookThreads,
        onClose,
        onSelectHookThread,
        open,
        updateSelectedIndex,
        updateSubmenuRowIndex,
        updateViewMode,
      ],
    );

    const handleGamepadEvent = useCallback(
      (event: RadialGamepadEventLike) => {
        if (!open) return;
        if (event.kind === "button_down" && event.button) {
          handleButtonDown(event.button, event.pressedButtons);
        } else if (event.kind === "button_up" && event.button) {
          handleButtonUp(event.button);
        } else if (event.kind === "stick_move" && event.leftStick) {
          handleStickMove(event.leftStick, event.rightStick);
        }
      },
      [handleButtonDown, handleButtonUp, handleStickMove, open],
    );

    useImperativeHandle(
      ref,
      () => ({
        handleButtonDown,
        handleButtonUp,
        handleStickMove,
        handleGamepadEvent,
        openTextHookerSubmenu: () => {
          updateSubmenuRowIndex(0);
          updateViewMode("text_hooker");
          onOpenTextHookerSubmenu?.();
        },
        returnToWheel: () => {
          updateViewMode("wheel");
        },
      }),
      [
        handleButtonDown,
        handleButtonUp,
        handleStickMove,
        handleGamepadEvent,
        onOpenTextHookerSubmenu,
        updateSubmenuRowIndex,
        updateViewMode,
      ],
    );

    // Keyboard parity while RadialMenu is open.
    useEffect(() => {
      if (!open) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.defaultPrevented) return;
        const pressed: GamepadButton[] = e.shiftKey ? ["lb"] : [];
        switch (e.key) {
          case "ArrowLeft":
            e.preventDefault();
            handleButtonDown("dpad_left", pressed);
            break;
          case "ArrowRight":
            e.preventDefault();
            handleButtonDown("dpad_right", pressed);
            break;
          case "ArrowUp":
            e.preventDefault();
            handleButtonDown("dpad_up", pressed);
            break;
          case "ArrowDown":
            e.preventDefault();
            handleButtonDown("dpad_down", pressed);
            break;
          case "Enter":
          case " ":
            e.preventDefault();
            handleButtonDown("a", pressed);
            break;
          case "Escape":
          case "Backspace":
            e.preventDefault();
            handleButtonDown("b", pressed);
            break;
          default:
            break;
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, handleButtonDown]);

    if (!open) return null;

    const baseInk = pickContrastInk(resolvedConfig.baseColor);
    const accentInk = pickContrastInk(resolvedConfig.accentColor);
    const activeSlotId = effectiveSlots[safeSelectedIndex] ?? effectiveSlots[0];
    const activeMeta = getRadialSlotMeta(activeSlotId);

    const themeVars = {
      "--radial-base-color": resolvedConfig.baseColor,
      "--radial-accent-color": resolvedConfig.accentColor,
      "--radial-opacity": String(resolvedConfig.opacity),
    } as CSSProperties;

    const stickMag = Math.hypot(liveLeftStick.x, liveLeftStick.y);
    const stickIndicator =
      stickMag >= deadzone
        ? {
            x: WHEEL_CX + (liveLeftStick.x / Math.max(1, stickMag)) * (R_INNER - 8),
            y: WHEEL_CY + (liveLeftStick.y / Math.max(1, stickMag)) * (R_INNER - 8),
          }
        : null;

    const getSlotStateBadge = (slotId: RadialSlotId): string | null => {
      if (slotId === "auto_ocr") return autoOcrEnabled ? "ON" : "OFF";
      if (slotId === "pause_game" || slotId === "pause_and_scan") {
        return lookupPaused ? "PAUSED" : null;
      }
      if (slotId === "pause_and_read_along") {
        if (readAlongActive) return "ACTIVE";
        return lookupPaused ? "PAUSED" : null;
      }
      if (slotId === "read_along") return readAlongActive ? "ACTIVE" : null;
      return null;
    };

    const activeStateBadge = getSlotStateBadge(activeSlotId);

    return (
      <div
        role="region"
        aria-label="Kyaru Radial Menu"
        data-radial-menu="true"
        data-radial-view={viewMode}
        data-overlay-hit="radial-menu"
        style={themeVars}
        onClick={(e) => {
          if (e.target === e.currentTarget && viewMode === "wheel") {
            onClose();
          }
        }}
        className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-black/35 backdrop-blur-[2px]"
      >
        {viewMode === "wheel" && (
          <div
            data-overlay-hit="radial-menu"
            data-radial-wheel="true"
            className="relative flex flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="relative"
              style={{ width: WHEEL_SIZE, height: WHEEL_SIZE }}
            >
              <svg
                width={WHEEL_SIZE}
                height={WHEEL_SIZE}
                viewBox={`0 0 ${WHEEL_SIZE} ${WHEEL_SIZE}`}
                aria-hidden="true"
                className="drop-shadow-2xl"
              >
                {effectiveSlots.map((slotId, idx) => {
                  const isSelected = idx === safeSelectedIndex;
                  const pathD = buildWedgePath(
                    WHEEL_CX,
                    WHEEL_CY,
                    R_INNER,
                    R_OUTER,
                    idx,
                    effectiveSlots.length,
                  );
                  return (
                    <path
                      key={slotId}
                      d={pathD}
                      data-radial-wedge={slotId}
                      data-selected={isSelected ? "true" : "false"}
                      fill={
                        isSelected
                          ? resolvedConfig.accentColor
                          : resolvedConfig.baseColor
                      }
                      fillOpacity={resolvedConfig.opacity}
                      stroke={
                        isSelected
                          ? resolvedConfig.accentColor
                          : "rgba(255,255,255,0.16)"
                      }
                      strokeWidth={isSelected ? 2.5 : 1.25}
                      className="transition-[fill,stroke] duration-100"
                    />
                  );
                })}

                {/* Center hub disc */}
                <circle
                  cx={WHEEL_CX}
                  cy={WHEEL_CY}
                  r={R_INNER - 4}
                  fill={resolvedConfig.baseColor}
                  fillOpacity={Math.min(1, resolvedConfig.opacity + 0.05)}
                  stroke={resolvedConfig.accentColor}
                  strokeWidth={2}
                />

                {stickIndicator && (
                  <circle
                    cx={stickIndicator.x}
                    cy={stickIndicator.y}
                    r={5}
                    fill={resolvedConfig.accentColor}
                  />
                )}
              </svg>

              {/* Interactive wedge buttons aligned to each wedge center */}
              <div
                role="menu"
                aria-label="Radial actions"
                className="pointer-events-none absolute inset-0"
              >
                {effectiveSlots.map((slotId, idx) => {
                  const isSelected = idx === safeSelectedIndex;
                  const meta = getRadialSlotMeta(slotId);
                  const stepDeg = 360 / Math.max(1, effectiveSlots.length);
                  const centerDeg = -90 + idx * stepDeg;
                  const pos = polarToCartesian(
                    WHEEL_CX,
                    WHEEL_CY,
                    R_LABEL,
                    centerDeg,
                  );
                  const shortcutBadge =
                    resolvedConfig.shortcuts?.[slotId]?.trim() || null;
                  const stateBadge = getSlotStateBadge(slotId);
                  const ink = isSelected ? accentInk : baseInk;

                  return (
                    <button
                      key={slotId}
                      type="button"
                      role="menuitem"
                      aria-label={meta.label}
                      data-overlay-hit="radial-menu"
                      data-radial-slot={slotId}
                      data-slot-index={idx}
                      data-selected={isSelected ? "true" : "false"}
                      onMouseEnter={() => updateSelectedIndex(idx)}
                      onFocus={() => updateSelectedIndex(idx)}
                      onClick={(e) => {
                        e.stopPropagation();
                        updateSelectedIndex(idx);
                        confirmWheelSlot(idx);
                      }}
                      style={{
                        left: `${pos.x}px`,
                        top: `${pos.y}px`,
                        color: ink,
                      }}
                      className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-1 text-center transition-transform duration-100 hover:scale-105 focus:outline-none cursor-pointer"
                    >
                      <span className="inline-flex items-center justify-center">
                        {renderSlotIcon(slotId, lookupPaused, "h-5 w-5")}
                      </span>
                      <span className="max-w-[82px] truncate text-[11px] font-bold leading-tight">
                        {meta.shortLabel}
                      </span>
                      {stateBadge && (
                        <span
                          data-radial-state-badge={slotId}
                          className="rounded-full bg-black/30 px-1.5 py-[1px] text-[9px] font-semibold tracking-wide"
                          style={{ color: ink }}
                        >
                          {stateBadge}
                        </span>
                      )}
                      {shortcutBadge && (
                        <kbd
                          data-radial-shortcut={slotId}
                          className="rounded bg-black/35 px-1.5 py-[1px] font-mono text-[9px] font-semibold"
                          style={{ color: ink }}
                        >
                          {shortcutBadge}
                        </kbd>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Center Hub Details */}
              <div
                data-radial-hub="true"
                style={{ color: baseInk }}
                className="pointer-events-none absolute left-1/2 top-1/2 flex h-[146px] w-[146px] -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center gap-1 px-3 text-center"
              >
                <span
                  className="inline-flex items-center justify-center rounded-full p-1.5"
                  style={{
                    backgroundColor: resolvedConfig.accentColor,
                    color: accentInk,
                  }}
                >
                  {renderSlotIcon(activeSlotId, lookupPaused, "h-4 w-4")}
                </span>
                <div
                  data-radial-hub-title="true"
                  className="text-xs font-bold leading-tight"
                >
                  {activeMeta.label}
                </div>
                <div
                  data-radial-hub-description="true"
                  className="line-clamp-2 text-[10px] leading-snug opacity-80"
                >
                  {activeMeta.description}
                </div>
                {activeStateBadge && (
                  <span
                    data-radial-hub-status="true"
                    className="rounded-full border border-current/25 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider"
                  >
                    {activeStateBadge}
                  </span>
                )}
              </div>
            </div>

            {/* Controller-family-matched footer hints */}
            <div
              data-overlay-hit="radial-menu"
              data-radial-legend="true"
              style={{
                backgroundColor: resolvedConfig.baseColor,
                opacity: resolvedConfig.opacity,
                color: baseInk,
              }}
              className="flex flex-wrap items-center justify-center gap-3 rounded-full border border-white/15 px-4 py-1.5 text-xs font-medium shadow-xl"
            >
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-bold">
                  {glyphs.leftStick}
                </kbd>
                <span>/</span>
                <kbd className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-bold">
                  {glyphs.dpad}
                </kbd>
                <span className="opacity-85">Aim</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd
                  data-glyph="confirm"
                  className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-bold"
                >
                  {glyphs.confirm}
                </kbd>
                <span className="opacity-85">Confirm</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd
                  data-glyph="cancel"
                  className="rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] font-bold"
                >
                  {glyphs.cancel}
                </kbd>
                <span className="opacity-85">Close</span>
              </span>
            </div>
          </div>
        )}

        {viewMode === "text_hooker" && (
          <div
            role="region"
            aria-label="Text Hooker Submenu"
            data-overlay-hit="radial-menu"
            data-texthooker-submenu="true"
            style={{
              backgroundColor: resolvedConfig.baseColor,
              opacity: resolvedConfig.opacity,
              color: baseInk,
              borderColor: resolvedConfig.accentColor,
            }}
            onClick={(e) => e.stopPropagation()}
            className="w-[min(520px,calc(100vw-2rem))] rounded-2xl border-2 p-4 shadow-2xl"
          >
            <div className="mb-3 flex items-center justify-between gap-2 border-b border-white/15 pb-2.5">
              <div className="flex items-center gap-2">
                <SlidersHorizontal
                  className="h-4 w-4"
                  style={{ color: resolvedConfig.accentColor }}
                />
                <h2 className="text-sm font-bold">Text Hooker Controls</h2>
              </div>
              <button
                type="button"
                data-overlay-hit="radial-menu"
                onClick={() => updateViewMode("wheel")}
                className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-xs font-semibold hover:bg-white/20 cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back</span>
                <kbd className="rounded bg-black/30 px-1 font-mono text-[10px]">
                  {glyphs.cancel}
                </kbd>
              </button>
            </div>

            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider opacity-70">
                Hook Threads
              </div>
              {hookThreads.length === 0 ? (
                <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-2 text-xs opacity-75">
                  No active hook threads detected.
                </div>
              ) : (
                <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                  {submenuRows.map((row, rowIdx) => {
                    if (row.kind !== "thread") return null;
                    const focused = rowIdx === safeSubmenuRowIndex;
                    return (
                      <button
                        key={row.id}
                        type="button"
                        data-overlay-hit="radial-menu"
                        data-submenu-row={row.id}
                        data-focused={focused ? "true" : "false"}
                        data-thread-active={row.thread.active ? "true" : "false"}
                        onMouseEnter={() => updateSubmenuRowIndex(rowIdx)}
                        onClick={() => {
                          updateSubmenuRowIndex(rowIdx);
                          onSelectHookThread?.(row.thread.id);
                        }}
                        style={
                          focused
                            ? {
                                backgroundColor: resolvedConfig.accentColor,
                                color: accentInk,
                              }
                            : undefined
                        }
                        className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition cursor-pointer ${
                          focused
                            ? "border-transparent font-bold"
                            : "border-white/10 bg-black/20 hover:bg-white/10"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-semibold">
                            {row.thread.label}
                          </div>
                          {row.thread.sample && (
                            <div className="truncate text-[11px] opacity-80" lang="ja">
                              {row.thread.sample}
                            </div>
                          )}
                        </div>
                        {row.thread.active && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-black/25 px-2 py-0.5 text-[10px] font-bold">
                            <Check className="h-3 w-3" />
                            Active
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="pt-1 text-[11px] font-semibold uppercase tracking-wider opacity-70">
                Hook Card Appearance & Position
              </div>

              {submenuRows.map((row, rowIdx) => {
                if (row.kind === "thread") return null;
                const focused = rowIdx === safeSubmenuRowIndex;

                let label = "";
                let valueLabel = "";
                let cycleable = false;

                if (row.kind === "show_card") {
                  label = "Card Visibility";
                  valueLabel = SHOW_CARD_LABELS[showCard];
                  cycleable = true;
                } else if (row.kind === "card_look") {
                  label = "Card Look";
                  valueLabel = CARD_LOOK_LABELS[cardLook];
                  cycleable = true;
                } else if (row.kind === "auto_align") {
                  label = "Auto-Align";
                  valueLabel = autoAlign ? "On" : "Off";
                  cycleable = true;
                } else if (row.kind === "move_resize") {
                  label = "Move / Resize Card";
                  valueLabel = `X ${Math.round(draftCardRect.x * 100)}% · Y ${Math.round(draftCardRect.y * 100)}% · W ${Math.round(draftCardRect.width * 100)}% · H ${Math.round(draftCardRect.height * 100)}%`;
                }

                return (
                  <div
                    key={row.id}
                    role="button"
                    tabIndex={0}
                    data-overlay-hit="radial-menu"
                    data-submenu-row={row.id}
                    data-focused={focused ? "true" : "false"}
                    onMouseEnter={() => updateSubmenuRowIndex(rowIdx)}
                    onClick={() => {
                      updateSubmenuRowIndex(rowIdx);
                      activateSubmenuRow(row, 1);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        updateSubmenuRowIndex(rowIdx);
                        activateSubmenuRow(row, 1);
                      }
                    }}
                    style={
                      focused
                        ? {
                            backgroundColor: resolvedConfig.accentColor,
                            color: accentInk,
                          }
                        : undefined
                    }
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition cursor-pointer ${
                      focused
                        ? "border-transparent font-bold"
                        : "border-white/10 bg-black/20 hover:bg-white/10"
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 font-semibold">
                      {row.kind === "move_resize" && (
                        <Move className="h-3.5 w-3.5" />
                      )}
                      <span>{label}</span>
                      {row.kind === "auto_align" &&
                        cardLook === "transparent" && (
                          <span className="rounded bg-black/20 px-1.5 py-0.5 text-[10px] font-medium opacity-80">
                            Locked on Transparent
                          </span>
                        )}
                    </span>

                    <div className="inline-flex items-center gap-1.5">
                      {cycleable && (
                        <button
                          type="button"
                          aria-label={`Previous ${label}`}
                          data-overlay-hit="radial-menu"
                          onClick={(e) => {
                            e.stopPropagation();
                            updateSubmenuRowIndex(rowIdx);
                            activateSubmenuRow(row, -1);
                          }}
                          className="rounded p-0.5 hover:bg-black/20 cursor-pointer"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <span
                        data-submenu-value={row.id}
                        className="font-mono text-[11px] font-bold"
                      >
                        {valueLabel}
                      </span>
                      {cycleable && (
                        <button
                          type="button"
                          aria-label={`Next ${label}`}
                          data-overlay-hit="radial-menu"
                          onClick={(e) => {
                            e.stopPropagation();
                            updateSubmenuRowIndex(rowIdx);
                            activateSubmenuRow(row, 1);
                          }}
                          className="rounded p-0.5 hover:bg-black/20 cursor-pointer"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/15 pt-2.5 text-[11px] opacity-85">
              <span>
                <kbd className="rounded bg-white/15 px-1 font-mono font-bold">
                  {glyphs.dpadVertical}
                </kbd>{" "}
                Move ·{" "}
                <kbd className="rounded bg-white/15 px-1 font-mono font-bold">
                  {glyphs.dpadHorizontal}
                </kbd>{" "}
                Cycle
              </span>
              <span>
                <kbd className="rounded bg-white/15 px-1 font-mono font-bold">
                  {glyphs.confirm}
                </kbd>{" "}
                Select ·{" "}
                <kbd className="rounded bg-white/15 px-1 font-mono font-bold">
                  {glyphs.cancel}
                </kbd>{" "}
                Wheel
              </span>
            </div>
          </div>
        )}

        {viewMode === "move_resize" && (
          <>
            {/* Live visual preview frame of the normalized Hook Card rect */}
            <div
              data-card-rect-preview="true"
              style={{
                left: `${draftCardRect.x * 100}%`,
                top: `${draftCardRect.y * 100}%`,
                width: `${draftCardRect.width * 100}%`,
                height: `${draftCardRect.height * 100}%`,
                borderColor: resolvedConfig.accentColor,
              }}
              className="pointer-events-none fixed rounded-xl border-2 border-dashed bg-white/10 shadow-lg"
            />

            <div
              role="region"
              aria-label="Move and Resize Hook Card"
              data-overlay-hit="radial-menu"
              data-move-resize-hud="true"
              style={{
                backgroundColor: resolvedConfig.baseColor,
                opacity: resolvedConfig.opacity,
                color: baseInk,
                borderColor: resolvedConfig.accentColor,
              }}
              onClick={(e) => e.stopPropagation()}
              className="relative z-10 w-[min(460px,calc(100vw-2rem))] rounded-2xl border-2 p-4 shadow-2xl"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Move
                    className="h-4 w-4"
                    style={{ color: resolvedConfig.accentColor }}
                  />
                  <h2 className="text-sm font-bold">Move / Resize Hook Card</h2>
                </div>
                <span
                  data-card-rect-readout="true"
                  className="rounded-lg bg-black/30 px-2 py-1 font-mono text-[11px] font-bold"
                >
                  X {Math.round(draftCardRect.x * 100)}% · Y{" "}
                  {Math.round(draftCardRect.y * 100)}% · W{" "}
                  {Math.round(draftCardRect.width * 100)}% · H{" "}
                  {Math.round(draftCardRect.height * 100)}%
                </span>
              </div>

              <div className="mb-3 grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded-xl border border-white/10 bg-black/20 px-2.5 py-2">
                  <div className="font-semibold opacity-75">Move Position</div>
                  <div className="mt-0.5 font-mono">
                    {glyphs.leftStick} / {glyphs.dpad}
                  </div>
                </div>
                <div className="rounded-xl border border-white/10 bg-black/20 px-2.5 py-2">
                  <div className="font-semibold opacity-75">Resize Bounds</div>
                  <div className="mt-0.5 font-mono">
                    {glyphs.rightStick} / {glyphs.buttons.lb} + {glyphs.dpad}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  data-overlay-hit="radial-menu"
                  onClick={cancelMoveResize}
                  className="inline-flex items-center gap-1 rounded-xl border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold hover:bg-white/20 cursor-pointer"
                >
                  <kbd className="rounded bg-black/30 px-1 font-mono text-[10px]">
                    {glyphs.cancel}
                  </kbd>
                  <span>Cancel</span>
                </button>
                <button
                  type="button"
                  data-overlay-hit="radial-menu"
                  onClick={commitMoveResize}
                  style={{
                    backgroundColor: resolvedConfig.accentColor,
                    color: accentInk,
                  }}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-bold shadow cursor-pointer"
                >
                  <kbd className="rounded bg-black/20 px-1 font-mono text-[10px]">
                    {glyphs.confirm}
                  </kbd>
                  <span>Save Position</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    );
  },
);
