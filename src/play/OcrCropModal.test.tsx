import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import { OcrCropModal } from "./OcrCropModal";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OcrCropModal pause lifecycle", () => {
  it("acquires crop_editor pause reason on open, surfaces non-fatal pause notices, and releases on close/unmount", async () => {
    const services = createMockServices();
    const base = await services.getPlayOverlayState();
    const setReasonSpy = vi
      .spyOn(services, "setPlayPauseReason")
      .mockImplementation(async (reason, active) => ({
        ...base,
        lookupPaused: active,
        pauseStatus: {
          paused: active,
          supported: true,
          targetPid: 4242,
          suspendedPids: active ? [4242] : [],
          activeReasons: active ? [reason] : [],
          notice: active
            ? "Elevated process cannot be paused without admin privileges."
            : null,
          recoveredPids: [],
          corkedAudio: active,
          pausedSinceMs: active ? Date.now() : null,
        },
      }));

    const source = {
      id: "window-1",
      kind: "window" as const,
      title: "Steins;Gate",
      appName: "steins_gate.exe",
      pid: 4242,
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      onScreen: true,
      backend: "hyprland",
    };

    const { rerender, unmount } = render(
      <OcrCropModal
        open
        services={services}
        source={source}
        initialCrop={null}
        initialBinarize={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(setReasonSpy).toHaveBeenCalledWith("crop_editor", true);
      expect(screen.getByTestId("ocr-crop-pause-notice").textContent).toContain(
        "Elevated process",
      );
    });

    // Closing the modal releases the crop_editor hold
    rerender(
      <OcrCropModal
        open={false}
        services={services}
        source={source}
        initialCrop={null}
        initialBinarize={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(setReasonSpy).toHaveBeenCalledWith("crop_editor", false);
    });

    // Reopening and unmounting also releases the crop_editor hold
    setReasonSpy.mockClear();
    rerender(
      <OcrCropModal
        open
        services={services}
        source={source}
        initialCrop={null}
        initialBinarize={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(setReasonSpy).toHaveBeenCalledWith("crop_editor", true);
    });

    unmount();
    expect(setReasonSpy).toHaveBeenCalledWith("crop_editor", false);
  });
});
