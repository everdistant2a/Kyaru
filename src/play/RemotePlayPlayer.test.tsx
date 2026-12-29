import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type { PlayLineEvent } from "../services/types";
import { PlayView } from "./PlayView";
import { RemotePlayPlayer } from "./RemotePlayPlayer";

afterEach(() => {
  cleanup();
});

describe("RemotePlayPlayer & VirtualGamepad", () => {
  it("starts a remote play session, displays WebRTC transport and encoder badge, and switches to TLS-WS H.264 Fallback", async () => {
    const services = createMockServices();
    const startSpy = vi.spyOn(services, "startRemotePlaySession");
    const fallbackSpy = vi.spyOn(services, "fallbackRemotePlayToTlsWs");
    const stopSpy = vi.spyOn(services, "stopRemotePlaySession");
    const onClose = vi.fn();

    render(
      <RemotePlayPlayer
        services={services}
        workUid="work-steinsgate"
        workTitle="STEINS;GATE"
        recentLines={[]}
        onClose={onClose}
      />,
    );

    const player = await screen.findByRole("region", { name: /Remote Play/i });

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workUid: "work-steinsgate",
          workTitle: "STEINS;GATE",
          preferredTransport: "webrtc",
          quality: "balanced_720p60",
          inputPolicy: "window_only",
        }),
      );
      expect(
        within(player).getByTestId("remote-connection-status").textContent,
      ).toMatch(/Connected/i);
      expect(
        within(player).getByTestId("remote-transport-badge").textContent,
      ).toMatch(/WebRTC/i);
      expect(
        within(player).getByTestId("remote-encoder-badge").textContent,
      ).toMatch(/h264_vaapi/i);
    });

    // Change quality & input policy
    fireEvent.change(within(player).getByLabelText(/Stream Quality/i), {
      target: { value: "high_1080p60" },
    });
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({ quality: "high_1080p60" }),
      );
      expect(
        within(player).getByTestId("remote-encoder-badge").textContent,
      ).toMatch(/1920×1080@60/);
    });

    fireEvent.change(within(player).getByLabelText(/Input Policy/i), {
      target: { value: "bring_to_front" },
    });
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({ inputPolicy: "bring_to_front" }),
      );
    });

    // Trigger manual TLS-WS H.264 fallback
    fireEvent.click(
      within(player).getByRole("button", {
        name: /Switch to TLS-WS Fallback/i,
      }),
    );

    await waitFor(() => {
      expect(fallbackSpy).toHaveBeenCalledWith("Manual fallback");
      expect(
        within(player).getByTestId("remote-transport-badge").textContent,
      ).toMatch(/TLS-WS H\.264 Fallback/i);
      expect(within(player).getByText(/Manual fallback/i)).toBeTruthy();
    });

    // Stop & Close stops the session and invokes onClose
    fireEvent.click(
      within(player).getByRole("button", { name: /Stop & Close/i }),
    );
    await waitFor(() => {
      expect(stopSpy).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("toggles Direct Touch vs Trackpad, dispatches viewport taps and VirtualGamepad Advance/D-Pad inputs, and increments inputEventsReceived", async () => {
    const services = createMockServices();
    const inputSpy = vi.spyOn(services, "sendRemotePlayInput");

    render(
      <RemotePlayPlayer
        services={services}
        workUid="work-steinsgate"
        workTitle="STEINS;GATE"
        recentLines={[]}
        onClose={() => {}}
      />,
    );

    const player = await screen.findByRole("region", { name: /Remote Play/i });

    await waitFor(() => {
      expect(
        within(player).getByTestId("remote-input-counter").textContent,
      ).toMatch(/Inputs received:\s*0/);
    });

    const viewport = within(player).getByTestId("remote-video-viewport");
    expect(viewport.getAttribute("data-touch-mode")).toBe("direct_touch");

    // Tap viewport in Direct Touch + Game mode
    fireEvent.click(viewport);
    await waitFor(() => {
      expect(inputSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "tap",
          button: "left",
        }),
      );
      expect(
        within(player).getByTestId("remote-input-counter").textContent,
      ).toMatch(/Inputs received:\s*1/);
    });

    // Toggle to Trackpad mode
    fireEvent.click(within(player).getByRole("button", { name: /Trackpad/i }));
    expect(viewport.getAttribute("data-touch-mode")).toBe("trackpad");
    expect(within(player).getByTestId("remote-trackpad-cursor")).toBeTruthy();

    // Tap in Trackpad mode
    fireEvent.click(viewport);
    await waitFor(() => {
      expect(
        within(player).getByTestId("remote-input-counter").textContent,
      ).toMatch(/Inputs received:\s*2/);
    });

    // Switch back to Direct Touch
    fireEvent.click(
      within(player).getByRole("button", { name: /Direct Touch/i }),
    );
    expect(viewport.getAttribute("data-touch-mode")).toBe("direct_touch");

    // VirtualGamepad Advance button
    const gamepad = within(player).getByRole("region", {
      name: /Virtual Gamepad/i,
    });
    fireEvent.click(within(gamepad).getByRole("button", { name: /Advance/i }));

    await waitFor(() => {
      expect(inputSpy).toHaveBeenCalledWith({ kind: "advance_line" });
      expect(
        within(player).getByTestId("remote-input-counter").textContent,
      ).toMatch(/Inputs received:\s*3/);
    });

    // D-Pad Up pointer down / pointer up sends down: true and down: false
    const dpadUp = within(gamepad).getByRole("button", { name: /D-Pad Up/i });
    fireEvent.pointerDown(dpadUp);
    fireEvent.pointerUp(dpadUp);

    await waitFor(() => {
      expect(inputSpy).toHaveBeenCalledWith({
        kind: "gamepad_button",
        button: "dpad_up",
        down: true,
      });
      expect(inputSpy).toHaveBeenCalledWith({
        kind: "gamepad_button",
        button: "dpad_up",
        down: false,
      });
      expect(
        within(player).getByTestId("remote-input-counter").textContent,
      ).toMatch(/Inputs received:\s*5/);
    });
  });

  it("toggles Game Mode ↔ Lookup Mode, collapses VirtualGamepad, looks up segmented words, and mines a line to the host with confirmation toast", async () => {
    const services = createMockServices();
    await services.startPlayHookSession({
      workUid: "work-steinsgate",
      engine: "websocket",
    });
    const ingested = await services.ingestPlayHookText(
      "「エル・プサイ・コングルゥ……やはり機関の陰謀か。」",
      "remote:main:1",
    );
    expect(ingested).toBeTruthy();

    const recentLines: PlayLineEvent[] = ingested ? [ingested] : [];
    const mineSpy = vi.spyOn(services, "minePlayLine");
    const inputSpy = vi.spyOn(services, "sendRemotePlayInput");

    render(
      <RemotePlayPlayer
        services={services}
        workUid="work-steinsgate"
        workTitle="STEINS;GATE"
        recentLines={recentLines}
        onClose={() => {}}
      />,
    );

    const player = await screen.findByRole("region", { name: /Remote Play/i });
    const gamepad = await within(player).findByRole("region", {
      name: /Virtual Gamepad/i,
    });

    // Toggle Game Mode -> Lookup Mode in VirtualGamepad
    const modeChip = within(gamepad).getByRole("button", {
      name: /Game Mode/i,
    });
    fireEvent.click(modeChip);

    expect(
      within(gamepad).getByRole("button", { name: /Lookup Mode/i }),
    ).toBeTruthy();

    // Tapping viewport while in Lookup Mode does NOT send tap to host
    const viewport = within(player).getByTestId("remote-video-viewport");
    expect(viewport.getAttribute("data-gamepad-mode")).toBe("lookup");
    fireEvent.click(viewport);
    expect(inputSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "tap" }),
    );

    // Click a Japanese segment in the Interactive Dialogue Rail to open DictionaryPopup
    const rail = within(player).getByRole("complementary", {
      name: /Interactive Dialogue Rail/i,
    });
    const lineCard = rail.querySelector(
      `[data-remote-line-id="${recentLines[0].lineId}"]`,
    ) as HTMLElement;
    expect(lineCard).toBeTruthy();

    const segmentButtons = within(lineCard)
      .getAllByRole("button")
      .filter((btn) => !btn.textContent?.includes("Mine to Host"));
    expect(segmentButtons.length).toBeGreaterThan(0);
    fireEvent.click(segmentButtons[0]);

    await waitFor(() => {
      expect(within(rail).getByText(/Lookup:/i)).toBeTruthy();
    });

    // Mine specifically from the Interactive Dialogue Rail ("Mine to Host")
    fireEvent.click(
      within(lineCard).getByRole("button", { name: /Mine to Host/i }),
    );

    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith({
        lineId: recentLines[0].lineId,
      });
      const toast = within(player).getByRole("status", {
        name: /Mined line confirmation/i,
      });
      expect(within(toast).getByText(recentLines[0].text)).toBeTruthy();
    });

    // VirtualGamepad Mine button calls minePlayLine({})
    fireEvent.click(within(gamepad).getByRole("button", { name: /^Mine$/i }));
    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith({});
    });

    // Collapse & re-expand VirtualGamepad
    fireEvent.click(
      within(player).getByRole("button", { name: /Hide Gamepad/i }),
    );
    expect(
      within(player).queryByRole("region", { name: /Virtual Gamepad/i }),
    ).toBeNull();

    fireEvent.click(
      within(player).getByRole("button", { name: /Show Gamepad/i }),
    );
    expect(
      within(player).getByRole("region", { name: /Virtual Gamepad/i }),
    ).toBeTruthy();
  });

  it("opens RemotePlayPlayer from PlayView header toolbar while keeping Play stat-free and window title 'Play'", async () => {
    const services = createMockServices();
    const onTitleChange = vi.fn();

    render(<PlayView services={services} onTitleChange={onTitleChange} />);

    expect(onTitleChange).toHaveBeenCalledWith("Play");

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Remote Play/i }));

    const player = await screen.findByRole("region", { name: /Remote Play/i });
    await waitFor(() => {
      expect(
        within(player).getByTestId("remote-transport-badge").textContent,
      ).toMatch(/WebRTC/i);
    });

    expect(screen.queryByText(/CPH|chars\/hr|hours logged/i)).toBeNull();
  });
});
