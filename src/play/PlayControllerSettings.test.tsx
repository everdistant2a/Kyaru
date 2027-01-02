import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import type { PlayGamepadEvent } from "../services/types";
import { PlayControllerSettings } from "./PlayControllerSettings";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PlayControllerSettings", () => {
  it("renders live button-test readout, auto-detected family glyphs, live stick/button events, and family override", async () => {
    const services = createMockServices();
    let gamepadListener: ((ev: PlayGamepadEvent) => void) | null = null;

    services.getPlayGamepadStatus = vi.fn().mockResolvedValue({
      supported: true,
      running: true,
      devices: [
        {
          id: "hid-dualsense-1",
          name: "DualSense Wireless Controller",
          vendorId: 0x054c,
          productId: 0x0ce6,
          family: "playstation",
          backend: "evdev",
          connected: true,
        },
      ],
      activeFamily: "playstation",
      pressedButtons: [],
      leftStick: { x: 0, y: 0 },
      rightStick: { x: 0, y: 0 },
      lastEventAtMs: null,
    });
    services.subscribePlayGamepad = vi.fn((cb) => {
      gamepadListener = cb;
      return () => {
        if (gamepadListener === cb) gamepadListener = null;
      };
    });

    render(<PlayControllerSettings services={services} />);

    await waitFor(() => {
      expect(
        screen.getByTestId("gamepad-connection-summary").textContent,
      ).toContain("DualSense Wireless Controller");
    });

    const badge = screen.getByTestId("gamepad-family-badge");
    expect(badge.getAttribute("data-active-family")).toBe("playstation");
    expect(badge.textContent).toBe("PlayStation");
    expect(screen.getByTestId("gamepad-btn-a").textContent).toBe("✕");
    expect(screen.getByTestId("gamepad-btn-a").getAttribute("data-pressed")).toBe(
      "false",
    );

    // Emit live button press + stick movement from backend
    act(() => {
      gamepadListener?.({
        kind: "button_down",
        deviceId: "hid-dualsense-1",
        deviceName: "DualSense Wireless Controller",
        family: "playstation",
        button: "a",
        pressedButtons: ["a", "touchpad"],
        leftStick: { x: 0.75, y: -0.5 },
        rightStick: { x: -0.25, y: 0.8 },
        lookupHeld: false,
        timestampMs: 123456,
      });
    });

    expect(screen.getByTestId("gamepad-btn-a").getAttribute("data-pressed")).toBe(
      "true",
    );
    expect(
      screen.getByTestId("gamepad-btn-touchpad").getAttribute("data-pressed"),
    ).toBe("true");
    expect(screen.getByTestId("gamepad-left-stick").textContent).toContain(
      "X 0.75 · Y -0.50",
    );
    expect(screen.getByTestId("gamepad-right-stick").textContent).toContain(
      "X -0.25 · Y 0.80",
    );

    // Override family to Steam Deck and verify persistence + glyph update
    fireEvent.change(screen.getByLabelText("Controller family override"), {
      target: { value: "steam_deck" },
    });

    expect(badge.getAttribute("data-active-family")).toBe("steam_deck");
    expect(badge.textContent).toBe("Steam Deck");
    expect(screen.getByTestId("gamepad-btn-a").textContent).toBe("A");
    expect(screen.getByTestId("gamepad-btn-touchpad").textContent).toBe(
      "Trackpad",
    );

    await waitFor(async () => {
      const persisted = await services.getPlayOverlayState();
      expect(persisted.config.gamepad?.familyOverride).toBe("steam_deck");
    });
  });

  it("persists menu chord, Steam Deck button, keyboard fallback, lookup button, scan-after-press, and gameModeStyle", async () => {
    const services = createMockServices();
    render(<PlayControllerSettings services={services} />);

    await waitFor(() => {
      expect(screen.getByLabelText("Game Mode style")).toBeTruthy();
    });

    // Switch Game Mode style to fullscreen and hide Read-Along bar
    fireEvent.change(screen.getByLabelText("Game Mode style"), {
      target: { value: "fullscreen" },
    });
    fireEvent.click(screen.getByLabelText("Show Read-Along bar"));

    // Change chord to LB + RB, Steam Deck button to L4, keyboard fallback to Ctrl+F9
    fireEvent.change(screen.getByLabelText("Menu chord primary button"), {
      target: { value: "lb" },
    });
    fireEvent.change(screen.getByLabelText("Menu chord secondary button"), {
      target: { value: "rb" },
    });
    expect(screen.getByTestId("gamepad-chord-preview").textContent).toBe(
      "LB + RB",
    );

    fireEvent.change(screen.getByLabelText("Steam Deck menu button"), {
      target: { value: "l4" },
    });
    fireEvent.change(screen.getByLabelText("Keyboard menu fallback"), {
      target: { value: "Ctrl+F9" },
    });

    // Set lookup hold button to L4
    fireEvent.change(screen.getByLabelText("Lookup gamepad button"), {
      target: { value: "l4" },
    });

    // Enable scan-after-button-press, pick X trigger, set delay to 600ms
    fireEvent.click(screen.getByLabelText("Scan after button press"));
    fireEvent.change(screen.getByLabelText("Scan trigger button"), {
      target: { value: "x" },
    });
    fireEvent.change(screen.getByLabelText("Scan after press delay"), {
      target: { value: "600" },
    });
    expect(screen.getByTestId("scan-delay-label").textContent).toBe("600ms");

    await waitFor(async () => {
      const persisted = await services.getPlayOverlayState();
      expect(persisted.config.gameModeStyle).toBe("fullscreen");
      expect(persisted.config.showReadAlongBar).toBe(false);
      expect(persisted.config.gamepad?.menuChord).toEqual(["lb", "rb"]);
      expect(persisted.config.gamepad?.steamDeckMenuButton).toBe("l4");
      expect(persisted.config.gamepad?.keyboardFallback).toBe("Ctrl+F9");
      expect(persisted.config.gamepad?.lookupGamepadButton).toBe("l4");
      expect(persisted.config.gamepad?.scanAfterButtonPress).toBe(true);
      expect(persisted.config.gamepad?.scanTriggerButton).toBe("x");
      expect(persisted.config.gamepad?.scanAfterDelayMs).toBe(600);
    });
  });

  it("reorders, removes, adds radial slots (max 8), edits shortcuts, and persists base/accent color and opacity", async () => {
    const services = createMockServices();
    render(<PlayControllerSettings services={services} />);

    const slotList = await screen.findByRole("list", {
      name: "Radial menu slots",
    });

    // Default has 8 slots, so Add button is disabled until one is removed
    const addButton = screen.getByRole("button", { name: "Add slot" });
    expect((addButton as HTMLButtonElement).disabled).toBe(true);

    // Move "Read-Along" (index 1) up to index 0
    fireEvent.click(screen.getByRole("button", { name: "Move Read-Along up" }));
    let rows = within(slotList).getAllByRole("listitem");
    expect(rows[0].getAttribute("data-testid")).toBe(
      "radial-slot-row-read_along",
    );
    expect(rows[1].getAttribute("data-testid")).toBe("radial-slot-row-scan");

    // Remove "Auto OCR" slot so we have 7 slots and can add "Text Hooker"
    fireEvent.click(screen.getByRole("button", { name: "Remove Auto OCR" }));
    rows = within(slotList).getAllByRole("listitem");
    expect(rows).toHaveLength(7);

    // Select Text Hooker and add it
    fireEvent.change(screen.getByLabelText("Add radial menu slot"), {
      target: { value: "text_hooker" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add slot" }));
    rows = within(slotList).getAllByRole("listitem");
    expect(rows).toHaveLength(8);
    expect(rows[7].getAttribute("data-testid")).toBe(
      "radial-slot-row-text_hooker",
    );

    // Edit shortcut, base color, accent color, and opacity
    fireEvent.change(screen.getByLabelText("Shortcut for Scan OCR"), {
      target: { value: "LB+X" },
    });
    fireEvent.change(screen.getByLabelText("Radial base color"), {
      target: { value: "#112233" },
    });
    fireEvent.change(screen.getByLabelText("Radial accent color"), {
      target: { value: "#22d3ee" },
    });
    fireEvent.change(screen.getByLabelText("Radial menu opacity"), {
      target: { value: "75" },
    });
    expect(screen.getByTestId("radial-opacity-label").textContent).toBe("75%");

    await waitFor(async () => {
      const persisted = await services.getPlayOverlayState();
      expect(persisted.config.radialMenu?.slots[0]).toBe("read_along");
      expect(persisted.config.radialMenu?.slots[1]).toBe("scan");
      expect(persisted.config.radialMenu?.slots).toContain("text_hooker");
      expect(persisted.config.radialMenu?.slots).not.toContain("auto_ocr");
      expect(persisted.config.radialMenu?.shortcuts?.scan).toBe("LB+X");
      expect(persisted.config.radialMenu?.baseColor).toBe("#112233");
      expect(persisted.config.radialMenu?.accentColor).toBe("#22d3ee");
      expect(persisted.config.radialMenu?.opacity).toBeCloseTo(0.75, 2);
    });
  });

  it("renders the Resume paused game escape hatch when paused or when stale PIDs were recovered, and invokes force-resume", async () => {
    const services = createMockServices();
    vi.spyOn(services, "getPlayPauseStatus").mockResolvedValue({
      paused: true,
      supported: true,
      targetPid: 4242,
      suspendedPids: [4242, 4243],
      activeReasons: ["manual", "lookup"],
      notice: null,
      recoveredPids: [],
      corkedAudio: true,
      pausedSinceMs: 1_700_000_000_000,
    });
    const resumeSpy = vi.spyOn(services, "resumePausedGame");

    render(<PlayControllerSettings services={services} />);

    const banner = await screen.findByTestId("play-pause-escape-hatch");
    expect(banner.textContent).toContain("Game paused");
    expect(banner.textContent).toContain("Manual");
    expect(banner.textContent).toContain("Lookup");
    expect(banner.textContent).toContain("Audio corked");
    expect(banner.textContent).toContain("4242, 4243");

    fireEvent.click(
      screen.getByRole("button", { name: "Resume paused game" }),
    );
    await waitFor(() => {
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("play-pause-escape-hatch")).toBeNull();
    });

    cleanup();

    // Startup crash-recovery case: paused=false but recoveredPids + non-fatal notice present
    const servicesRecovered = createMockServices();
    vi.spyOn(servicesRecovered, "getPlayPauseStatus").mockResolvedValue({
      paused: false,
      supported: true,
      targetPid: null,
      suspendedPids: [],
      activeReasons: [],
      notice: "Recovered 2 processes suspended before an unexpected exit.",
      recoveredPids: [7701, 7702],
      corkedAudio: false,
      pausedSinceMs: null,
    });
    const resumeRecoveredSpy = vi.spyOn(servicesRecovered, "resumePausedGame");

    render(<PlayControllerSettings services={servicesRecovered} />);

    const recoveredBanner = await screen.findByTestId(
      "play-pause-escape-hatch",
    );
    expect(recoveredBanner.textContent).toContain("7701, 7702");
    expect(screen.getByTestId("play-pause-notice").textContent).toContain(
      "Recovered 2 processes",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Resume paused game" }),
    );
    await waitFor(() => {
      expect(resumeRecoveredSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("persists auto-pause toggle and pause_and_scan / pause_and_read_along shortcuts without duplicating inputs when added to the wheel", async () => {
    const services = createMockServices();
    render(<PlayControllerSettings services={services} />);

    const autoPauseCheckbox = await screen.findByLabelText(
      "Auto-pause game on lookup",
    );
    fireEvent.click(autoPauseCheckbox);

    // Pause & Scan and Pause & Read-Along shortcuts are editable even when not yet in the 8-slot wheel
    const pauseScanInput = screen.getByLabelText("Shortcut for Pause & Scan");
    const pauseReadInput = screen.getByLabelText(
      "Shortcut for Pause & Read-Along",
    );
    fireEvent.change(pauseScanInput, { target: { value: "Ctrl+Shift+F11" } });
    fireEvent.change(pauseReadInput, { target: { value: "LB+Y" } });

    // Remove one wheel slot and add Pause & Scan -> shortcut input moves into wheel without duplicating
    fireEvent.click(screen.getByRole("button", { name: "Remove Auto OCR" }));
    fireEvent.change(screen.getByLabelText("Add radial menu slot"), {
      target: { value: "pause_and_scan" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add slot" }));

    expect(
      screen.getAllByLabelText("Shortcut for Pause & Scan"),
    ).toHaveLength(1);
    expect(screen.queryByTestId("pause-shortcut-row-pause_and_scan")).toBeNull();

    await waitFor(async () => {
      const persisted = await services.getPlayOverlayState();
      expect(persisted.config.autoPauseOnLookup).toBe(true);
      expect(persisted.config.radialMenu?.slots).toContain("pause_and_scan");
      expect(persisted.config.radialMenu?.shortcuts?.pause_and_scan).toBe(
        "Ctrl+Shift+F11",
      );
      expect(persisted.config.radialMenu?.shortcuts?.pause_and_read_along).toBe(
        "LB+Y",
      );
    });
  });
});
