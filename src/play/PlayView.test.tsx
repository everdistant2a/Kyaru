import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type {
  EngineDownloadProgressEvent,
  PlaySessionSnapshot,
} from "../services/types";
import { PlayView } from "./PlayView";

afterEach(() => {
  cleanup();
});

describe("PlayView", () => {
  it("renders the stat-free Play shelf and calls onTitleChange('Play')", async () => {
    const services = createMockServices();
    const onTitleChange = vi.fn();

    render(<PlayView services={services} onTitleChange={onTitleChange} />);

    expect(onTitleChange).toHaveBeenCalledWith("Play");

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Play" })).toBeTruthy();
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
      expect(screen.getByText("ペルソナ5 ザ・ロイヤル")).toBeTruthy();
    });

    expect(screen.getByText("Visual Novel")).toBeTruthy();
    expect(screen.getByText("Game")).toBeTruthy();
    expect(screen.queryByText(/CPH|chars\/hr|hours logged/i)).toBeNull();
  });

  it("opens Hook Engines modal, shows built-in engines, downloads VOCR6, and updates/resets Agent Scripts", async () => {
    const services = createMockServices();
    const installSpy = vi.spyOn(services, "installPlayEngine");
    const uninstallSpy = vi.spyOn(services, "uninstallPlayEngine");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Engines/i }));

    const dialog = await screen.findByRole("dialog", {
      name: /Hook Engine Manager/i,
    });

    await waitFor(() => {
      expect(
        within(dialog).getByText(
          /LunaHook and Frida Agent ship built-in; refresh community scripts or download optional local OCR models\./i,
        ),
      ).toBeTruthy();
      expect(within(dialog).getByText("LunaHook")).toBeTruthy();
      expect(
        within(dialog).getByText("Agent Scripts (0xDC00/scripts)"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("Frida (Native Agent Runtime)"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("Frida (Wine/Proton Agent Runtime)"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("VOCR6 (Visual Novel Local OCR)"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("MeikiOCR (Japanese Box Detector)"),
      ).toBeTruthy();
      expect(within(dialog).getByText("kyaru-hook-helper.exe")).toBeTruthy();
      expect(within(dialog).getByText("GPL-3.0")).toBeTruthy();
      expect(within(dialog).getAllByText("MIT").length).toBeGreaterThanOrEqual(
        3,
      );
    });

    const lunaCard = dialog.querySelector(
      '[data-engine-package="luna_hook"]',
    ) as HTMLElement;
    const scriptsCard = dialog.querySelector(
      '[data-engine-package="agent_scripts"]',
    ) as HTMLElement;
    const fridaNativeCard = dialog.querySelector(
      '[data-engine-package="frida_native"]',
    ) as HTMLElement;
    const fridaWineCard = dialog.querySelector(
      '[data-engine-package="frida_wine"]',
    ) as HTMLElement;
    const vocrCard = dialog.querySelector(
      '[data-engine-package="ocr_vocr6"]',
    ) as HTMLElement;
    const meikiCard = dialog.querySelector(
      '[data-engine-package="ocr_meiki"]',
    ) as HTMLElement;

    expect(within(lunaCard).getByText("Built-in")).toBeTruthy();
    expect(within(scriptsCard).getByText("Built-in")).toBeTruthy();
    expect(within(fridaNativeCard).getByText("Built-in")).toBeTruthy();
    expect(within(fridaWineCard).getByText("Built-in")).toBeTruthy();
    expect(within(lunaCard).queryByRole("button", { name: /Uninstall/i })).toBeNull();

    expect(within(vocrCard).getByText("Not installed")).toBeTruthy();
    expect(within(meikiCard).getByText("Not installed")).toBeTruthy();
    expect(within(meikiCard).getByRole("button", { name: /^Download$/i })).toBeTruthy();

    fireEvent.click(
      within(vocrCard).getByRole("button", { name: /^Download$/i }),
    );

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith("ocr_vocr6");
      expect(within(vocrCard).getByText("Updated override")).toBeTruthy();
      expect(
        within(vocrCard).getByRole("button", { name: /^Uninstall$/i }),
      ).toBeTruthy();
      expect(
        within(vocrCard).getByRole("button", { name: /^Reinstall Update$/i }),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(scriptsCard).getByRole("button", { name: /^Update Scripts$/i }),
    );

    await waitFor(() => {
      expect(installSpy).toHaveBeenCalledWith("agent_scripts");
      expect(within(scriptsCard).getByText("Updated override")).toBeTruthy();
      expect(
        within(scriptsCard).getByRole("button", {
          name: /^Reset to Built-in$/i,
        }),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(scriptsCard).getByRole("button", {
        name: /^Reset to Built-in$/i,
      }),
    );

    await waitFor(() => {
      expect(uninstallSpy).toHaveBeenCalledWith("agent_scripts");
      expect(within(scriptsCard).getByText("Built-in")).toBeTruthy();
      expect(
        within(scriptsCard).queryByRole("button", {
          name: /^Reset to Built-in$/i,
        }),
      ).toBeNull();
    });
  });

  it("supports non-blocking Cancel and modal dismiss during an in-flight engine download", async () => {
    const services = createMockServices();
    let progressCb: ((ev: EngineDownloadProgressEvent) => void) | null = null;
    let rejectInstall!: (reason?: unknown) => void;

    vi.spyOn(services, "installPlayEngine").mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectInstall = reject;
        }),
    );
    const cancelSpy = vi
      .spyOn(services, "cancelPlayEngineInstall")
      .mockResolvedValue(true);
    services.subscribePlayEngineProgress = vi.fn((cb) => {
      progressCb = cb;
      return () => {
        if (progressCb === cb) {
          progressCb = null;
        }
      };
    });

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Engines/i }));

    const dialog = await screen.findByRole("dialog", {
      name: /Hook Engine Manager/i,
    });

    await waitFor(() => {
      expect(
        dialog.querySelector('[data-engine-package="ocr_vocr6"]'),
      ).toBeTruthy();
    });

    const vocrCard = dialog.querySelector(
      '[data-engine-package="ocr_vocr6"]',
    ) as HTMLElement;

    fireEvent.click(
      within(vocrCard).getByRole("button", { name: /^Download$/i }),
    );

    await waitFor(() => {
      expect(
        within(vocrCard).getByRole("button", { name: /^Cancel$/i }),
      ).toBeTruthy();
    });

    act(() => {
      progressCb?.({
        packageId: "ocr_vocr6",
        phase: "downloading",
        downloadedBytes: 5 * 1024 * 1024,
        totalBytes: 10 * 1024 * 1024,
        message: null,
      });
    });

    await waitFor(() => {
      expect(
        within(vocrCard).getByText("5.0 MB / 10.0 MB (50%)"),
      ).toBeTruthy();
    });

    const cancelBtn = within(vocrCard).getByRole("button", {
      name: /^Cancel$/i,
    }) as HTMLButtonElement;
    const doneBtn = within(dialog).getByRole("button", {
      name: /^Done$/i,
    }) as HTMLButtonElement;
    const closeBtn = within(dialog).getByRole("button", {
      name: /Close hook engines modal/i,
    }) as HTMLButtonElement;

    expect(cancelBtn.disabled).toBe(false);
    expect(doneBtn.disabled).toBe(false);
    expect(closeBtn.disabled).toBe(false);

    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(doneBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Hook Engine Manager/i }),
      ).toBeNull();
    });

    // Cleanly settle the mocked in-flight promise after modal dismiss.
    await act(async () => {
      rejectInstall(new Error("Download cancelled"));
    });
  });

  it("starts a hook session in HookWorkbench, filters likely-noise threads, and renders ingested Japanese dialogue", async () => {
    const services = createMockServices();

    const baseStart = services.startPlayHookSession.bind(services);
    vi.spyOn(services, "startPlayHookSession").mockImplementation(
      async (input) => {
        const snap = await baseStart(input);
        const enriched: PlaySessionSnapshot = {
          ...snap,
          preloadedModules: ["TextractorHook.dll"],
          signatureAutoSaved: true,
          threads: [
            ...snap.threads,
            {
              key: "4242:noise:9999:0",
              pid: 4242,
              name: "GetGlyphOutlineA",
              hookcode: "HA-4@9999",
              ctxLow16: 0x9999,
              ctx2Low16: 0,
              latestText: "0001_debug_ui_frame",
              sampleCount: 12,
              likelyNoise: true,
              hasJapanese: false,
              updatedAtMs: Date.now(),
            },
          ],
        };
        return enriched;
      },
    );

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    // Click Play / Hook on STEINS;GATE card
    const sgCard = document.querySelector(
      '[data-play-work-uid="work-steinsgate"]',
    ) as HTMLElement;
    fireEvent.click(
      within(sgCard).getByRole("button", { name: /Play \/ Hook/i }),
    );

    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    // Expand Advanced / Manual Attach
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Advanced \/ Manual Attach/i,
      }),
    );

    // Wait for running process list to load
    await waitFor(() => {
      expect(within(workbench).getByText(/SubaHibi\.exe/i)).toBeTruthy();
    });

    // Attach / Start session
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Attach \/ Start/i }),
    );

    await waitFor(() => {
      expect(within(workbench).getByText("Auto-saved")).toBeTruthy();
      expect(within(workbench).getByText(/TextractorHook\.dll/)).toBeTruthy();
    });

    // Open expandable thread selector in HookControls
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );

    await waitFor(() => {
      expect(within(workbench).getByText("Dialogue")).toBeTruthy();
    });

    // Noise thread is hidden by default
    expect(within(workbench).queryByText("GetGlyphOutlineA")).toBeNull();
    expect(within(workbench).getByText(/\(\+1\)/)).toBeTruthy();

    // Toggle "Show all" on
    fireEvent.click(within(workbench).getByLabelText(/Show all/i));
    expect(within(workbench).getByText("GetGlyphOutlineA")).toBeTruthy();

    // Ingest a Japanese dialogue line
    const ingestInput = within(workbench).getByLabelText(
      /Test \/ External Dialogue Line/i,
    );
    const dialogueLine = "「エル・プサイ・コングルゥ……やはり機関の陰謀か。」";
    fireEvent.change(ingestInput, { target: { value: dialogueLine } });
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Ingest Line/i }),
    );

    await waitFor(() => {
      expect(within(workbench).getByText(dialogueLine)).toBeTruthy();
    });
  });

  it("starts an OCR Mode session with a visual capture window and ingests an OCR observation line", async () => {
    const services = createMockServices();
    const startSpy = vi.spyOn(services, "startPlayHookSession");
    const ingestOcrSpy = vi.spyOn(services, "ingestPlayOcrObservation");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    const sgCard = document.querySelector(
      '[data-play-work-uid="work-steinsgate"]',
    ) as HTMLElement;
    fireEvent.click(
      within(sgCard).getByRole("button", { name: /Play \/ Hook/i }),
    );

    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    // Wait for CaptureSourcePicker to populate Windows & Displays
    const ryujinxCard = (await waitFor(() => {
      const el = workbench.querySelector(
        '[data-capture-source-id="wayland-ext:window:0x5150:5150"]',
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    })) as HTMLElement;

    fireEvent.click(ryujinxCard);

    // Toggle Binarize inside CapturePreviewPanel
    const previewPanel = within(workbench).getByLabelText(/Capture Preview/i);
    fireEvent.click(
      within(previewPanel).getByLabelText(/Binarize text for OCR/i),
    );

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Start OCR Mode/i }),
    );

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          engine: "ocr",
          captureSourceId: "wayland-ext:window:0x5150:5150",
          ocrBinarize: true,
        }),
      );
      expect(
        within(workbench).getByText(
          /OCR Mode active \(wayland-ext:window:0x5150:5150\)/i,
        ),
      ).toBeTruthy();
    });

    // Open Advanced / Manual Attach to feed a test OCR observation line
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Advanced \/ Manual Attach/i,
      }),
    );

    const ocrInput = within(workbench).getByLabelText(
      /Test \/ OCR Observation Line/i,
    );
    const ocrLine = "「これが選択の結果だというのか……」";
    fireEvent.change(ocrInput, { target: { value: ocrLine } });
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Ingest OCR Line/i }),
    );

    await waitFor(() => {
      expect(ingestOcrSpy).toHaveBeenCalledWith([
        expect.objectContaining({ text: ocrLine }),
      ]);
      expect(within(workbench).getByText(ocrLine)).toBeTruthy();
      expect(within(workbench).getByText("kyaru:ocr")).toBeTruthy();
    });
  });

  it("triggers Auto-Pick Thread and renders the OCR Witness Vouched badge and note", async () => {
    const services = createMockServices();
    const autoPickSpy = vi.spyOn(services, "autoPickPlayHookThread");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    const sgCard = document.querySelector(
      '[data-play-work-uid="work-steinsgate"]',
    ) as HTMLElement;
    fireEvent.click(
      within(sgCard).getByRole("button", { name: /Play \/ Hook/i }),
    );

    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    // Wait for CaptureSourcePicker to auto-select the first window
    await waitFor(() => {
      expect(
        workbench.querySelector(
          '[data-capture-source-id="wayland-ext:window:0x4242:4242"]',
        ),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Start Text Hook/i }),
    );

    const autoPickBtn = await within(workbench).findByRole("button", {
      name: /Auto-Pick Thread/i,
    });
    fireEvent.click(autoPickBtn);

    await waitFor(() => {
      expect(autoPickSpy).toHaveBeenCalled();
      expect(
        within(workbench).getByText("OCR Witness Vouched"),
      ).toBeTruthy();
      expect(
        within(workbench).getByText(/Auto-picked thread 4242:main:1234:0/i),
      ).toBeTruthy();
    });
  });

  it("creates and binds a new game with OCR Mode crop region and binarize option, displays the badge, and allows unbinding", async () => {
    const services = createMockServices();
    const saveSpy = vi.spyOn(services, "savePlayGameProfile");
    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Add Game/i }));
    const dialog = await screen.findByRole("dialog", {
      name: /Add Game to Play Shelf/i,
    });

    fireEvent.change(within(dialog).getByLabelText(/Game Title/i), {
      target: { value: "素晴らしき日々" },
    });
    fireEvent.change(within(dialog).getByLabelText(/Executable Path/i), {
      target: { value: "/games/SubaHibi/BGI.exe" },
    });
    fireEvent.change(within(dialog).getByLabelText(/Preferred Hook Engine/i), {
      target: { value: "ocr" },
    });

    expect(
      within(dialog).getByText(/OCR Dialogue Crop \(Normalized 0–1\)/i),
    ).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/Crop Y/i), {
      target: { value: "0.72" },
    });
    fireEvent.click(within(dialog).getByLabelText(/Binarize text for OCR/i));

    fireEvent.click(within(dialog).getByRole("button", { name: /Add Game/i }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          preferredEngine: "ocr",
          ocrBinarize: true,
          ocrRegionNorm: {
            x: 0.05,
            y: 0.72,
            width: 0.9,
            height: 0.28,
          },
        }),
      );
      expect(screen.getByText("素晴らしき日々")).toBeTruthy();
    });

    const newCard = document.querySelectorAll("[data-play-work-uid]");
    const subahibiCard = Array.from(newCard).find((el) =>
      el.textContent?.includes("素晴らしき日々"),
    ) as HTMLElement;
    expect(subahibiCard).toBeTruthy();
    expect(within(subahibiCard).getByText("OCR Mode")).toBeTruthy();

    // Unbind profile
    fireEvent.click(
      within(subahibiCard).getByRole("button", { name: /Unbind/i }),
    );

    await waitFor(() => {
      expect(within(subahibiCard).getByText("Unbound")).toBeTruthy();
    });
  });

  it("opens Play Overlay, switches Floating Card vs In-Place Aligned, toggles Game ↔ Lookup and Auto-pause on lookup", async () => {
    const services = createMockServices();
    const toggleOverlaySpy = vi.spyOn(services, "togglePlayOverlay");
    const updateConfigSpy = vi.spyOn(services, "updatePlayOverlayConfig");
    const alignSpy = vi.spyOn(services, "alignPlayOverlayOcr");
    const lookupPauseSpy = vi.spyOn(services, "setPlayLookupPause");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    const sgCard = document.querySelector(
      '[data-play-work-uid="work-steinsgate"]',
    ) as HTMLElement;
    fireEvent.click(
      within(sgCard).getByRole("button", { name: /Play \/ Hook/i }),
    );

    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });
    await waitFor(() => {
      expect(
        workbench.querySelector(
          '[data-capture-source-id="wayland-ext:window:0x4242:4242"]',
        ),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Start Text Hook/i }),
    );

    await waitFor(() => {
      expect(within(workbench).getByText(/Attached via luna/i)).toBeTruthy();
    });

    // Open Advanced / Manual Attach to ingest a Japanese dialogue line
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Advanced \/ Manual Attach/i,
      }),
    );

    const ingestInput = within(workbench).getByLabelText(
      /Test \/ External Dialogue Line/i,
    );
    const dialogueLine = "今日は本当にいい天気だね";
    fireEvent.change(ingestInput, { target: { value: dialogueLine } });
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Ingest Line/i }),
    );
    await waitFor(() => {
      expect(within(workbench).getByText(dialogueLine)).toBeTruthy();
    });

    // Open Play Overlay
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Show Overlay/i }),
    );

    const overlay = await within(workbench).findByRole("region", {
      name: /Play Overlay/i,
    });
    expect(toggleOverlaySpy).toHaveBeenCalledWith(undefined);
    expect(within(overlay).getByText("Kyaru — Overlay")).toBeTruthy();
    expect(within(overlay).getByText("hyprland")).toBeTruthy();
    expect(
      overlay.querySelector('[data-overlay-mode="floating_card"]'),
    ).toBeTruthy();

    // Toggle Auto-pause on lookup
    fireEvent.click(
      within(overlay).getByLabelText(/Auto-pause on lookup/i),
    );
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith({
        autoPauseOnLookup: true,
      });
    });

    // Clicking a Japanese segment in Floating Card triggers lookup pause & inline lookup trigger
    const floatingCard = overlay.querySelector(
      '[data-overlay-mode="floating_card"]',
    ) as HTMLElement;
    const clickableSeg = within(floatingCard).getAllByRole("button")[0];
    fireEvent.click(clickableSeg);

    await waitFor(() => {
      expect(lookupPauseSpy).toHaveBeenCalledWith(true);
      expect(
        within(overlay).getByRole("region", {
          name: /Overlay Lookup Trigger/i,
        }),
      ).toBeTruthy();
    });

    // Toggle Gamepad Mode (Game Mode -> Lookup Mode)
    fireEvent.click(
      within(overlay).getByRole("button", { name: /Game Mode/i }),
    );
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith({ gamepadMode: "lookup" });
      expect(
        within(overlay).getByRole("button", { name: /Lookup Mode/i }),
      ).toBeTruthy();
      expect(
        within(workbench).getByRole("button", {
          name: /Game ↔ Lookup: Lookup/i,
        }),
      ).toBeTruthy();
    });

    // Switch to In-Place Aligned and trigger Align with OCR
    fireEvent.click(
      within(overlay).getByRole("button", { name: /In-Place Aligned/i }),
    );
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith({
        mode: "in_place_aligned",
      });
      expect(
        overlay.querySelector('[data-overlay-mode="in_place_aligned"]'),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(overlay).getByRole("button", { name: /Align with OCR/i }),
    );
    await waitFor(() => {
      expect(alignSpy).toHaveBeenCalled();
      const alignedStage = overlay.querySelector(
        '[data-overlay-mode="in_place_aligned"]',
      ) as HTMLElement;
      expect(within(alignedStage).getByText(dialogueLine)).toBeTruthy();
    });
  });

  it("mines a line from the snapshot ring via the per-line Mine button and Shift+M and shows confirmation toast", async () => {
    const services = createMockServices();
    const mineSpy = vi.spyOn(services, "minePlayLine");
    const listSnapshotsSpy = vi.spyOn(services, "listPlayLineSnapshots");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    const sgCard = document.querySelector(
      '[data-play-work-uid="work-steinsgate"]',
    ) as HTMLElement;
    fireEvent.click(
      within(sgCard).getByRole("button", { name: /Play \/ Hook/i }),
    );

    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });
    await waitFor(() => {
      expect(
        workbench.querySelector(
          '[data-capture-source-id="wayland-ext:window:0x4242:4242"]',
        ),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Start Text Hook/i }),
    );
    await waitFor(() => {
      expect(within(workbench).getByText(/Attached via luna/i)).toBeTruthy();
    });

    // Open Advanced / Manual Attach to ingest two lines
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Advanced \/ Manual Attach/i,
      }),
    );

    const ingestInput = within(workbench).getByLabelText(
      /Test \/ External Dialogue Line/i,
    );
    const firstLine = "「これが選択の結果だというのか」";
    fireEvent.change(ingestInput, { target: { value: firstLine } });
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Ingest Line/i }),
    );
    await waitFor(() => {
      expect(within(workbench).getByText(firstLine)).toBeTruthy();
    });
    await new Promise((resolve) => setTimeout(resolve, 2));

    const secondLine = "「世界線が変動した……！」";
    fireEvent.change(ingestInput, { target: { value: secondLine } });
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Ingest Line/i }),
    );
    await waitFor(() => {
      expect(within(workbench).getByText(secondLine)).toBeTruthy();
      expect(listSnapshotsSpy).toHaveBeenCalledWith(20);
    });

    // Mine the first line specifically via its per-line Mine button
    const firstLineCard = workbench.querySelectorAll("[data-play-line-id]");
    const targetCard = Array.from(firstLineCard).find((el) =>
      el.textContent?.includes(firstLine),
    ) as HTMLElement;
    expect(targetCard).toBeTruthy();
    const targetLineId = targetCard.getAttribute("data-play-line-id");
    expect(targetLineId).toBeTruthy();

    fireEvent.click(
      within(targetCard).getByRole("button", { name: /^Mine line/i }),
    );

    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith({ lineId: targetLineId });
      const toast = within(workbench).getByRole("status", {
        name: /Mined line confirmation/i,
      });
      expect(within(toast).getByText(firstLine)).toBeTruthy();
      expect(within(toast).getByText(/Audio/i)).toBeTruthy();
    });

    // Open overlay and press Shift+M while not focused in an input
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Show Overlay/i }),
    );
    await within(workbench).findByRole("region", { name: /Play Overlay/i });
    (document.activeElement as HTMLElement | null)?.blur?.();

    fireEvent.keyDown(window, { key: "M", shiftKey: true });

    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith({});
      const toast = within(workbench).getByRole("status", {
        name: /Mined line confirmation/i,
      });
      expect(within(toast).getByText(secondLine)).toBeTruthy();
    });
  });

  it("renders Windows & Displays with probed Agent/LunaHook/OCR badges in CaptureSourcePicker and captures a preview frame", async () => {
    const services = createMockServices();
    const captureSpy = vi.spyOn(services, "capturePlaySourceFrame");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    const picker = within(workbench).getByLabelText(/Capture Source Picker/i);

    await waitFor(() => {
      expect(within(picker).getByText("wayland-ext")).toBeTruthy();
      expect(within(picker).getByText("Granted")).toBeTruthy();
      expect(
        picker.querySelector('[data-capture-section="windows"]'),
      ).toBeTruthy();
      expect(
        picker.querySelector('[data-capture-section="displays"]'),
      ).toBeTruthy();
      expect(
        within(picker).getByText("SubaHibi — Wonderful Everyday"),
      ).toBeTruthy();
      expect(within(picker).getByText("1280×720")).toBeTruthy();
      expect(within(picker).getByText("LunaHook ready")).toBeTruthy();
      expect(within(picker).getByText("Agent: Tsukihime")).toBeTruthy();
      expect(within(picker).getByText("DP-1")).toBeTruthy();
      expect(within(picker).getByText("OCR only")).toBeTruthy();
    });

    // Select the Ryujinx window
    const ryujinxCard = picker.querySelector(
      '[data-capture-source-id="wayland-ext:window:0x5150:5150"]',
    ) as HTMLElement;
    fireEvent.click(ryujinxCard);

    expect(ryujinxCard.getAttribute("aria-pressed")).toBe("true");

    // Capture a preview frame and check dimensions & latency
    const previewPanel = within(workbench).getByLabelText(/Capture Preview/i);
    fireEvent.click(
      within(previewPanel).getByRole("button", { name: /Capture Frame/i }),
    );

    await waitFor(() => {
      expect(captureSpy).toHaveBeenCalledWith({
        sourceId: "wayland-ext:window:0x5150:5150",
        crop: null,
        binarize: false,
      });
      expect(within(previewPanel).getByText("Frame: 1280×720")).toBeTruthy();
      expect(within(previewPanel).getByText("Latency: 4.2 ms")).toBeTruthy();
    });

    // Test Reset Full Frame & VN Dialogue Preset
    fireEvent.click(
      within(previewPanel).getByRole("button", { name: /Reset Full Frame/i }),
    );
    expect(
      within(previewPanel).getByText(/Crop: x=0\.00 y=0\.00 w=1\.00 h=1\.00/),
    ).toBeTruthy();

    fireEvent.click(
      within(previewPanel).getByRole("button", {
        name: /VN Dialogue Preset/i,
      }),
    );
    expect(
      within(previewPanel).getByText(/Crop: x=0\.05 y=0\.68 w=0\.90 h=0\.28/),
    ).toBeTruthy();
  });

  it("starts window-first text hook via startPlayHookFromSource, switches Agent/LunaHook, and selects Automatic vs Manual threads in HookControls", async () => {
    const services = createMockServices();
    const startFromSourceSpy = vi.spyOn(services, "startPlayHookFromSource");
    const selectOptionalSpy = vi.spyOn(
      services,
      "selectPlayHookThreadOptional",
    );

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    const sgCard = document.querySelector(
      '[data-play-work-uid="work-steinsgate"]',
    ) as HTMLElement;
    fireEvent.click(
      within(sgCard).getByRole("button", { name: /Play \/ Hook/i }),
    );

    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    // Select Ryujinx (which has both Agent script and LunaHook available)
    const ryujinxCard = (await waitFor(() => {
      const el = workbench.querySelector(
        '[data-capture-source-id="wayland-ext:window:0x5150:5150"]',
      );
      expect(el).toBeTruthy();
      return el as HTMLElement;
    })) as HTMLElement;
    fireEvent.click(ryujinxCard);

    // Click Start Text Hook
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Start Text Hook/i }),
    );

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x5150:5150",
        "work-steinsgate",
        null,
      );
      const hookControls = within(workbench).getByLabelText(
        /Texthooker Controls/i,
      );
      expect(within(hookControls).getByText("Agent: Tsukihime")).toBeTruthy();
      expect(
        hookControls.querySelector('[data-hook-status-tone="green"]'),
      ).toBeTruthy();
    });

    // One-click switch to LunaHook
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Switch to LunaHook/i }),
    );

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x5150:5150",
        "work-steinsgate",
        "luna",
      );
    });

    // Open thread selector and pick Automatic (null)
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );

    const listbox = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    fireEvent.click(within(listbox).getByRole("option", { name: /Automatic/i }));

    await waitFor(() => {
      expect(selectOptionalSpy).toHaveBeenCalledWith(null);
      expect(within(workbench).getByText("Thread: Automatic")).toBeTruthy();
    });

    // Pick manual thread again
    fireEvent.click(
      within(listbox).getByRole("option", { name: /Agent Script/i }),
    );
    await waitFor(() => {
      expect(selectOptionalSpy).toHaveBeenCalledWith("agent:script");
    });
  });

  it("opens HookProcessDialog, overrides custom hook process, and re-probes targets", async () => {
    const services = createMockServices();
    const setCustomSpy = vi.spyOn(services, "setPlayCustomHookProcess");
    const probeSpy = vi.spyOn(services, "probePlayHookTargets");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    await waitFor(() => {
      expect(
        workbench.querySelector(
          '[data-capture-source-id="wayland-ext:window:0x4242:4242"]',
        ),
      ).toBeTruthy();
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Custom process…/i }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Custom Hook Process/i,
    });

    const procRow = (await waitFor(() => {
      const el = dialog.querySelector('[data-hook-process-pid="4242"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    })) as HTMLElement;

    expect(within(procRow).getByText("32-bit")).toBeTruthy();
    expect(within(procRow).getByText("Wine")).toBeTruthy();

    const initialProbeCalls = probeSpy.mock.calls.length;
    fireEvent.click(
      within(procRow).getByRole("button", { name: /Use Process/i }),
    );

    await waitFor(() => {
      expect(setCustomSpy).toHaveBeenCalledWith("subahibi.exe", "subahibi.exe");
      expect(probeSpy.mock.calls.length).toBeGreaterThan(initialProbeCalls);
      expect(
        within(workbench).getByText(/LunaHook ready via subahibi\.exe/i),
      ).toBeTruthy();
    });
  });

  it("opens ReplacementsModal, adds/edits a rule with live preview, and saves rules", async () => {
    const services = createMockServices();
    const saveSpy = vi.spyOn(services, "savePlayTextReplacements");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Replacements/i }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Text Replacements/i,
    });

    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: /Add Rule/i }),
      ).toBeTruthy();
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /Add Rule/i }));

    const patternInput = within(dialog).getByLabelText(/^Pattern$/i);
    const replacementInput = within(dialog).getByLabelText(/^Replacement$/i);
    fireEvent.change(patternInput, { target: { value: "（仮）" } });
    fireEvent.change(replacementInput, { target: { value: "" } });

    const testOutput = dialog.querySelector(
      '[data-replacement-test-output="true"]',
    ) as HTMLElement;
    expect(testOutput.textContent).not.toContain("（仮）");

    fireEvent.click(within(dialog).getByRole("button", { name: /Save Rules/i }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith([
        expect.objectContaining({
          pattern: "（仮）",
          replacement: "",
          isRegex: false,
          enabled: true,
        }),
      ]);
      expect(
        screen.queryByRole("dialog", { name: /Text Replacements/i }),
      ).toBeNull();
    });
  });
});
