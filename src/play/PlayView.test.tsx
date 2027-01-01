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

async function chooseSourceInModal(
  workbench: HTMLElement,
  sourceId: string,
): Promise<void> {
  const chooseBtn =
    within(workbench).queryByRole("button", { name: /Choose a source/i }) ??
    within(workbench).getByRole("button", { name: /Change source/i });
  fireEvent.click(chooseBtn);

  const dialog = await screen.findByRole("dialog", {
    name: /Choose a source/i,
  });

  const card = (await waitFor(() => {
    const el = dialog.querySelector(`[data-capture-source-id="${sourceId}"]`);
    expect(el).toBeTruthy();
    return el as HTMLElement;
  })) as HTMLElement;

  fireEvent.click(card);

  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: /Choose a source/i })).toBeNull();
  });
}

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

  it("opens Hook Engines modal, shows built-in texthook engines without OCR packages, and updates/resets Agent Scripts", async () => {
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
          /LunaHook and Frida Agent ship built-in; refresh community scripts or manage texthook runtimes\./i,
        ),
      ).toBeTruthy();
      expect(within(dialog).getByText("LunaHook")).toBeTruthy();
      expect(within(dialog).getByText("Textractor")).toBeTruthy();
      expect(
        within(dialog).getByText("Agent Scripts (0xDC00/scripts)"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("Frida (Native Agent Runtime)"),
      ).toBeTruthy();
      expect(
        within(dialog).getByText("Frida (Wine/Proton Agent Runtime)"),
      ).toBeTruthy();
      expect(within(dialog).getByText("kimochi-hookd-x64.exe")).toBeTruthy();
      expect(within(dialog).getAllByText("GPL-3.0").length).toBe(2);
      expect(within(dialog).getByText("MIT")).toBeTruthy();
      expect(
        within(dialog).getAllByText("wxWindows Library Licence 3.1").length,
      ).toBe(2);
    });

    // OCR packages live canonically in OCR Model Menu / OCR Settings, not Hook Engines
    expect(dialog.querySelector('[data-engine-package="ocr_vocr6"]')).toBeNull();
    expect(dialog.querySelector('[data-engine-package="ocr_meiki"]')).toBeNull();
    expect(dialog.querySelector('[data-engine-package="ocr_paddle"]')).toBeNull();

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

    expect(within(lunaCard).getByText("Built-in")).toBeTruthy();
    expect(within(scriptsCard).getByText("Built-in")).toBeTruthy();
    expect(within(fridaNativeCard).getByText("Built-in")).toBeTruthy();
    expect(within(fridaWineCard).getByText("Built-in")).toBeTruthy();
    expect(
      within(lunaCard).queryByRole("button", { name: /Uninstall/i }),
    ).toBeNull();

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
        dialog.querySelector('[data-engine-package="agent_scripts"]'),
      ).toBeTruthy();
    });

    const scriptsCard = dialog.querySelector(
      '[data-engine-package="agent_scripts"]',
    ) as HTMLElement;

    fireEvent.click(
      within(scriptsCard).getByRole("button", { name: /^Update Scripts$/i }),
    );

    await waitFor(() => {
      expect(
        within(scriptsCard).getByRole("button", { name: /^Cancel$/i }),
      ).toBeTruthy();
    });

    act(() => {
      progressCb?.({
        packageId: "agent_scripts",
        phase: "downloading",
        downloadedBytes: 5 * 1024 * 1024,
        totalBytes: 10 * 1024 * 1024,
        message: null,
      });
    });

    await waitFor(() => {
      expect(
        within(scriptsCard).getByText("5.0 MB / 10.0 MB (50%)"),
      ).toBeTruthy();
    });

    const cancelBtn = within(scriptsCard).getByRole("button", {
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

    await act(async () => {
      rejectInstall(new Error("Download cancelled"));
    });
  });

  it("opens SourcePickerModal via 'Choose a source', selects a window, switches Text selector to Hook, and filters likely-noise threads in HookControls", async () => {
    const services = createMockServices();
    const baseStartFromSource = services.startPlayHookFromSource.bind(services);
    const startFromSourceSpy = vi.spyOn(services, "startPlayHookFromSource");

    startFromSourceSpy.mockImplementation(
      async (sourceId, workUid, engineOverride) => {
        const snap = await baseStartFromSource(
          sourceId,
          workUid,
          engineOverride,
        );
        return {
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
        } satisfies PlaySessionSnapshot;
      },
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

    await chooseSourceInModal(
      workbench,
      "wayland-ext:window:0x4242:4242",
    );

    // Switch Text selector to Hook -> immediately starts hook
    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x4242:4242",
        "work-steinsgate",
        null,
      );
      expect(within(workbench).getByText("Auto-saved")).toBeTruthy();
      expect(within(workbench).getByText(/TextractorHook\.dll/)).toBeTruthy();
    });

    // Open Kimochi single-line Hooked Text menu (HookControls)
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );

    const listbox = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    expect(within(listbox).getByText(/LunaHook → Automatic/i)).toBeTruthy();
    expect(within(listbox).getByText("Detected text")).toBeTruthy();
    expect(within(listbox).getByText("Dialogue")).toBeTruthy();

    // Noise thread hidden by default
    expect(within(listbox).queryByText("GetGlyphOutlineA")).toBeNull();
    expect(within(listbox).getByText(/\(\+1\)/)).toBeTruthy();

    // Toggle "Show all" on
    fireEvent.click(within(listbox).getByLabelText(/Show all/i));
    expect(within(listbox).getByText("GetGlyphOutlineA")).toBeTruthy();

    // Expand Tools / Manual H-Code & Test Line to ingest a Japanese dialogue line
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Tools \/ Manual H-Code & Test Line/i,
      }),
    );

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

  it("shows inline 'This window can't be hooked' → 'Choose the game…' flow opening HookProcessDialog and re-probing", async () => {
    const services = createMockServices();
    const customMap = new Map<string, string>();
    const startFromSourceSpy = vi.spyOn(services, "startPlayHookFromSource");

    vi.spyOn(services, "setPlayCustomHookProcess").mockImplementation(
      async (windowApp, targetProgram) => {
        const key = windowApp.trim().toLowerCase();
        if (targetProgram) {
          customMap.set(key, targetProgram);
        } else {
          customMap.delete(key);
        }
      },
    );

    vi.spyOn(services, "probePlayHookTargets").mockImplementation(
      async (sourceIds) => {
        const out: Record<
          string,
          Awaited<ReturnType<typeof services.probePlayHookTargets>>[string]
        > = {};
        for (const sid of sourceIds) {
          if (sid.includes("4242")) {
            const linked = customMap.get("subahibi.exe");
            out[sid] = linked
              ? {
                  sourceId: sid,
                  hookable: true,
                  pid: 4242,
                  bits: 32,
                  exe: linked,
                  emulator: false,
                  reason: null,
                  agent: null,
                  via: { app: linked, auto: false },
                }
              : {
                  sourceId: sid,
                  hookable: false,
                  pid: null,
                  bits: null,
                  exe: "gamescope",
                  emulator: false,
                  reason:
                    "Compositor did not disclose a PID; choose a Custom Hook Process.",
                  agent: null,
                  via: null,
                };
          } else {
            out[sid] = {
              sourceId: sid,
              hookable: false,
              pid: null,
              bits: null,
              exe: null,
              emulator: false,
              reason: "Display source cannot be text-hooked (use OCR).",
              agent: null,
              via: null,
            };
          }
        }
        return out;
      },
    );

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    await chooseSourceInModal(
      workbench,
      "wayland-ext:window:0x4242:4242",
    );

    // Select Hook on an unhookable wrapper window -> shows inline Kimochi callout
    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    await waitFor(() => {
      expect(
        within(workbench).getByText("This window can't be hooked"),
      ).toBeTruthy();
    });
    expect(startFromSourceSpy).not.toHaveBeenCalled();

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Choose the game…/i }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Custom Hook Process/i,
    });

    const procRow = (await waitFor(() => {
      const el = dialog.querySelector('[data-hook-process-pid="4242"]');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    })) as HTMLElement;

    fireEvent.click(
      within(procRow).getByRole("button", { name: /Use Process/i }),
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Custom Hook Process/i }),
      ).toBeNull();
      expect(
        within(workbench).queryByText("This window can't be hooked"),
      ).toBeNull();
      expect(within(workbench).getByText(/via subahibi\.exe/i)).toBeTruthy();
      expect(startFromSourceSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x4242:4242",
        null,
        null,
      );
    });
  });

  it("opens SourcePickerModal, selects Ryujinx, toggles Crop preview, and starts OCR Mode", async () => {
    const services = createMockServices();
    const startSpy = vi.spyOn(services, "startPlayHookSession");
    const captureSpy = vi.spyOn(services, "capturePlaySourceFrame");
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

    // Open SourcePickerModal and inspect Windows & Displays badges
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Choose a source/i }),
    );
    const pickerDialog = await screen.findByRole("dialog", {
      name: /Choose a source/i,
    });

    await waitFor(() => {
      expect(within(pickerDialog).getByText("wayland-ext")).toBeTruthy();
      expect(within(pickerDialog).getByText("Granted")).toBeTruthy();
      expect(
        pickerDialog.querySelector('[data-capture-section="windows"]'),
      ).toBeTruthy();
      expect(
        pickerDialog.querySelector('[data-capture-section="displays"]'),
      ).toBeTruthy();
      expect(within(pickerDialog).getByText("LunaHook ready")).toBeTruthy();
      expect(within(pickerDialog).getByText("Agent: Tsukihime")).toBeTruthy();
      expect(within(pickerDialog).getByText("DP-1")).toBeTruthy();
      expect(within(pickerDialog).getByText("OCR only")).toBeTruthy();
    });

    const ryujinxCard = pickerDialog.querySelector(
      '[data-capture-source-id="wayland-ext:window:0x5150:5150"]',
    ) as HTMLElement;
    fireEvent.click(ryujinxCard);

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /Choose a source/i }),
      ).toBeNull();
    });

    // Open OcrCropModal via Set OCR crop area…
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Set OCR crop area…/i }),
    );
    const cropDialog = await screen.findByRole("dialog", {
      name: /OCR Crop Area/i,
    });

    await waitFor(() => {
      expect(captureSpy).toHaveBeenCalledWith({
        sourceId: "wayland-ext:window:0x5150:5150",
        crop: null,
        binarize: false,
      });
      expect(within(cropDialog).getByText("Window: 1280 × 720 px")).toBeTruthy();
    });

    fireEvent.click(
      within(cropDialog).getByRole("button", { name: /^VN Dialogue$/i }),
    );
    expect(
      cropDialog.querySelector('[data-crop-dimensions="true"]')?.textContent,
    ).toBe("1152 × 202 px");

    fireEvent.click(within(cropDialog).getByLabelText(/^Binarize$/i));
    fireEvent.click(
      within(cropDialog).getByRole("button", { name: /Apply Crop/i }),
    );

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /OCR Crop Area/i })).toBeNull();
      expect(
        within(workbench).getByText("Custom crop · 90% × 28%"),
      ).toBeTruthy();
    });

    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^OCR$/i }));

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

    // Open Tools footer to ingest a test OCR observation line
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Tools \/ Manual H-Code & Test Line/i,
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
      expect(within(workbench).getByText(/kyaru:ocr/)).toBeTruthy();
    });
  });

  it("switches Agent Script vs LunaHook Automatic and Detected text in HookControls", async () => {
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

    await chooseSourceInModal(
      workbench,
      "wayland-ext:window:0x5150:5150",
    );

    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x5150:5150",
        "work-steinsgate",
        null,
      );
      const hookControls = within(workbench).getByLabelText(
        /Texthooker Controls/i,
      );
      expect(within(hookControls).getByText("Agent Script")).toBeTruthy();
      expect(
        hookControls.querySelector('[data-hook-status-tone="green"]'),
      ).toBeTruthy();
    });

    // Open HookControls menu and switch to LunaHook -> Automatic
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );

    const listbox = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    fireEvent.click(
      within(listbox).getByRole("option", { name: /LunaHook → Automatic/i }),
    );

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x5150:5150",
        "work-steinsgate",
        "luna",
      );
    });

    // Re-open HookControls and pick Detected text thread then Automatic
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );
    const listbox2 = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    fireEvent.click(
      within(listbox2).getByRole("option", {
        name: /Agent Script\s+月姫のテストテキストです/i,
      }),
    );
    await waitFor(() => {
      expect(selectOptionalSpy).toHaveBeenCalledWith("agent:script");
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );
    const listbox3 = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    fireEvent.click(
      within(listbox3).getByRole("option", { name: /LunaHook → Automatic/i }),
    );
    await waitFor(() => {
      expect(selectOptionalSpy).toHaveBeenCalledWith(null);
      expect(within(workbench).getByText("Automatic")).toBeTruthy();
    });
  });

  it("opens TexthookerSettingsModal, adjusts Line delay / Repeated characters / Transparent card look (locking Auto align), and saves via savePlayTexthookerSettings", async () => {
    const services = createMockServices();
    const saveSettingsSpy = vi.spyOn(services, "savePlayTexthookerSettings");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    await chooseSourceInModal(workbench, "wayland-ext:window:0x4242:4242");
    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    // Open Text Hooker settings from Options Card
    const optionsCard = await within(workbench).findByLabelText(/Options Card/i);
    fireEvent.click(
      within(optionsCard).getByRole("button", {
        name: /Text Hooker settings…/i,
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: /^Defaults$/i }),
    );

    await waitFor(() => {
      expect(within(dialog).getByLabelText(/Line delay/i)).toBeTruthy();
    });

    // Uncheck Auto align first to reveal Text size
    const autoAlignCheckbox = within(dialog).getByLabelText(
      /Auto align/i,
    ) as HTMLInputElement;
    expect(autoAlignCheckbox.checked).toBe(true);
    fireEvent.click(autoAlignCheckbox);
    expect(within(dialog).getByLabelText(/Text size/i)).toBeTruthy();

    // Switch Card look to Transparent -> locks Auto align ON and hides Text size & Opacity
    fireEvent.change(within(dialog).getByLabelText(/Card look/i), {
      target: { value: "transparent" },
    });

    expect((within(dialog).getByLabelText(/Auto align/i) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText(/Auto align/i) as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).queryByLabelText(/Text size/i)).toBeNull();
    expect(within(dialog).queryByLabelText(/Background opacity/i)).toBeNull();

    // Adjust Line delay & Repeated characters
    fireEvent.change(within(dialog).getByLabelText(/Line delay/i), {
      target: { value: "250" },
    });
    expect(within(dialog).getByText("250 ms")).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText(/Repeated characters/i), {
      target: { value: "fixed_2" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(saveSettingsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          defaults: expect.objectContaining({
            cardLook: "transparent",
            autoAlign: true,
            lineDelayMs: 250,
            repeatedCharacters: "fixed_2",
          }),
        }),
      );
      expect(
        screen.queryByRole("dialog", { name: /Text Hooker Settings/i }),
      ).toBeNull();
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

    fireEvent.click(
      within(subahibiCard).getByRole("button", { name: /Unbind/i }),
    );

    await waitFor(() => {
      expect(within(subahibiCard).getByText("Unbound")).toBeTruthy();
    });
  });

  it("opens Play Overlay, toggles Overlay & Gamepad from Overlay Card, switches Floating Card vs In-Place Aligned, and triggers Auto-pause on lookup", async () => {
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

    await chooseSourceInModal(
      workbench,
      "wayland-ext:window:0x4242:4242",
    );

    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    await waitFor(() => {
      expect(within(workbench).getByText(/Attached via luna/i)).toBeTruthy();
    });

    // Open Tools footer to ingest a Japanese dialogue line
    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Tools \/ Manual H-Code & Test Line/i,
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

    // Toggle Overlay & Gamepad from Overlay Card
    const overlayCard = within(workbench).getByLabelText(/^Overlay Card$/i);
    fireEvent.click(
      within(overlayCard).getByRole("button", { name: /Show Overlay/i }),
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

    fireEvent.click(
      within(overlay).getByLabelText(/Auto-pause on lookup/i),
    );
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith({
        autoPauseOnLookup: true,
      });
    });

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

    // Toggle Gamepad Mode from Overlay Card
    fireEvent.click(
      within(overlayCard).getByRole("button", { name: /Game ↔ Lookup/i }),
    );
    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith({ gamepadMode: "lookup" });
      expect(
        within(overlayCard).getByRole("button", {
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

    await chooseSourceInModal(
      workbench,
      "wayland-ext:window:0x4242:4242",
    );

    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));
    await waitFor(() => {
      expect(within(workbench).getByText(/Attached via luna/i)).toBeTruthy();
    });

    fireEvent.click(
      within(workbench).getByRole("button", {
        name: /Tools \/ Manual H-Code & Test Line/i,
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

    // Shift+M mines the latest line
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

  it("opens Processing Pipeline from Text Hooker settings (with no Replacements button in sidebar), toggles builtin and custom rules, reorders, and saves via savePlayTextReplacements", async () => {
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

    await chooseSourceInModal(workbench, "wayland-ext:window:0x4242:4242");

    // No Replacements button in OCR Controls sidebar
    expect(
      within(workbench).queryByRole("button", { name: /Replacements/i }),
    ).toBeNull();

    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    const optionsCard = await within(workbench).findByLabelText(
      /Options Card/i,
    );
    // No Replacements button in Options Card sidebar
    expect(
      within(optionsCard).queryByRole("button", { name: /Replacements/i }),
    ).toBeNull();

    fireEvent.click(
      within(optionsCard).getByRole("button", {
        name: /Text Hooker settings…/i,
      }),
    );

    const settingsDialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });
    fireEvent.click(
      within(settingsDialog).getByRole("button", { name: /^Defaults$/i }),
    );

    const pipelineRow = await waitFor(() => {
      const row = settingsDialog.querySelector(
        '[data-processing-pipeline-row="true"]',
      );
      expect(row).toBeTruthy();
      return row as HTMLElement;
    });
    fireEvent.click(
      within(pipelineRow).getByRole("button", { name: /Edit…/i }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Processing Pipeline/i,
    });

    await waitFor(() => {
      expect(within(dialog).getByText("0 of 14 enabled")).toBeTruthy();
    });
    expect(dialog.querySelectorAll("[data-pipeline-step]")).toHaveLength(14);

    // Toggle Remove Angle Brackets / HTML on
    const angleCheckbox = within(dialog).getByRole("checkbox", {
      name: /Remove Angle Brackets \/ HTML/i,
    }) as HTMLInputElement;
    fireEvent.click(angleCheckbox);
    expect(angleCheckbox.checked).toBe(true);
    expect(within(dialog).getByText("1 of 14 enabled")).toBeTruthy();

    const testOutput = dialog.querySelector(
      '[data-replacement-test-output="true"]',
    ) as HTMLElement;
    expect(testOutput.textContent).not.toContain("<ruby>");
    expect(testOutput.textContent).toContain("（仮）");

    // Expand String Replacement gear editor and add a custom rule
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /Configure String Replacement rules/i,
      }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Add Rule/i }));

    const patternInput = within(dialog).getByLabelText(/^Pattern$/i);
    const replacementInput = within(dialog).getByLabelText(/^Replacement$/i);
    fireEvent.change(patternInput, { target: { value: "（仮）" } });
    fireEvent.change(replacementInput, { target: { value: "" } });

    expect(within(dialog).getByText("2 of 14 enabled")).toBeTruthy();
    expect(testOutput.textContent).not.toContain("（仮）");

    // Reorder Remove Angle Brackets / HTML up above Remove Curly Braces / Script Tags
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /Move Remove Angle Brackets \/ HTML up/i,
      }),
    );

    fireEvent.click(within(dialog).getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      const savedRules = saveSpy.mock.calls[0][0];
      expect(savedRules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pattern: "（仮）",
            replacement: "",
            isRegex: false,
            enabled: true,
            builtin: null,
          }),
          expect.objectContaining({
            builtin: "remove_angle_brackets",
            enabled: true,
          }),
        ]),
      );
      const angleIdx = savedRules.findIndex(
        (r) => r.builtin === "remove_angle_brackets",
      );
      const curlyIdx = savedRules.findIndex(
        (r) => r.builtin === "remove_curly_braces",
      );
      expect(angleIdx).toBeGreaterThan(-1);
      expect(curlyIdx).toBeGreaterThan(-1);
      expect(angleIdx).toBeLessThan(curlyIdx);

      expect(
        screen.queryByRole("dialog", { name: /Processing Pipeline/i }),
      ).toBeNull();
    });
  });

  it("remembers Text mode per appKey, auto-hooks on re-select, and manages per-game Hook codes & Forget thread in TexthookerSettingsModal", async () => {
    const services = createMockServices();
    const startFromSourceSpy = vi.spyOn(services, "startPlayHookFromSource");
    const insertHcodeSpy = vi.spyOn(services, "insertPlayManualHcode");
    const selectOptionalSpy = vi.spyOn(
      services,
      "selectPlayHookThreadOptional",
    );
    const saveSettingsSpy = vi.spyOn(services, "savePlayTexthookerSettings");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    // Pick SubaHibi and switch Text -> Hook (remembered as textMode: "hook" for subahibi.exe)
    await chooseSourceInModal(workbench, "wayland-ext:window:0x4242:4242");
    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledTimes(1);
    });

    // Pin thread manually so per-game rememberedThreadKey is populated
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );
    const listbox = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    fireEvent.click(within(listbox).getByRole("option", { name: /Dialogue/i }));

    await waitFor(() => {
      expect(selectOptionalSpy).toHaveBeenCalledWith("4242:main:1234:0");
    });

    // Switch to DP-1 then switch back to SubaHibi -> should auto-hook because remembered textMode is "hook"
    await chooseSourceInModal(workbench, "wayland-ext:display:DP-1");
    await chooseSourceInModal(workbench, "wayland-ext:window:0x4242:4242");

    await waitFor(() => {
      expect(startFromSourceSpy).toHaveBeenCalledTimes(2);
    });

    // Open Hook settings… from the HookControls popover -> opens directly to subahibi.exe
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );
    const settingsListbox = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    fireEvent.click(
      within(settingsListbox).getByRole("button", {
        name: /Hook settings…/i,
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });

    await waitFor(() => {
      expect(within(dialog).getByText("4242:main:1234:0")).toBeTruthy();
    });

    // Add persistent hook code (also injects into active session)
    fireEvent.change(within(dialog).getByLabelText(/Add hook code/i), {
      target: { value: "HS-4@1234:subahibi.exe" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Add$/i }));

    await waitFor(() => {
      expect(insertHcodeSpy).toHaveBeenCalledWith("HS-4@1234:subahibi.exe");
      expect(within(dialog).getByText("HS-4@1234:subahibi.exe")).toBeTruthy();
    });

    // Forget remembered thread
    fireEvent.click(within(dialog).getByRole("button", { name: /^Forget$/i }));
    await waitFor(() => {
      expect(selectOptionalSpy).toHaveBeenCalledWith(null);
      expect(
        within(dialog).getByText(/Automatic \(not pinned\)/i),
      ).toBeTruthy();
    });

    // Save per-game changes
    fireEvent.click(within(dialog).getByRole("button", { name: /^Save$/i }));
    await waitFor(() => {
      expect(saveSettingsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          perGame: expect.objectContaining({
            "subahibi.exe": expect.objectContaining({
              rememberedThreadKey: null,
              hookCodes: ["HS-4@1234:subahibi.exe"],
            }),
          }),
        }),
      );
    });
  });

  it("displays Google Lens as the default OCR model in the sidebar OcrModelMenu and downloads/selects a local model via model_store", async () => {
    const services = createMockServices();
    const downloadModelSpy = vi.spyOn(services, "startPlayOcrModelDownload");
    const saveOcrSpy = vi.spyOn(services, "savePlayOcrSettings");
    const titleSpy = vi.spyOn(services, "setWindowTitle");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
      expect(titleSpy).toHaveBeenCalledWith("Play");
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    const modelTrigger = await waitFor(() => {
      const btn = within(workbench).getByRole("button", { name: /^OCR model$/i });
      expect(within(btn).getByText("Google Lens")).toBeTruthy();
      expect(within(btn).getByText("Online")).toBeTruthy();
      return btn;
    });

    fireEvent.click(modelTrigger);

    const listbox = await within(workbench).findByRole("listbox", {
      name: /OCR models/i,
    });
    expect(within(listbox).getByText(/PaddleOCR/i)).toBeTruthy();
    expect(within(listbox).getByText("MeikiOCR")).toBeTruthy();
    expect(within(listbox).getByText("Manga OCR")).toBeTruthy();
    expect(within(listbox).getByText("VOCR6")).toBeTruthy();
    expect(within(listbox).getByText("Chrome Screen AI")).toBeTruthy();
    expect(within(listbox).getByText("Windows only")).toBeTruthy();
    expect(within(listbox).getByText("macOS only")).toBeTruthy();
    expect(within(listbox).getByText("ONNX Runtime")).toBeTruthy();

    // Clicking uninstalled VOCR6 downloads it via model_store (auto-provisioning ONNX Runtime) and switches activeEngine to vocr6
    fireEvent.click(within(listbox).getByRole("option", { name: /VOCR6/i }));

    await waitFor(() => {
      expect(downloadModelSpy).toHaveBeenCalledWith("vocr");
      expect(saveOcrSpy).toHaveBeenCalledWith(
        expect.objectContaining({ activeEngine: "vocr6" }),
      );
      const updatedTrigger = within(workbench).getByRole("button", {
        name: /^OCR model$/i,
      });
      expect(within(updatedTrigger).getByText("VOCR6")).toBeTruthy();
      expect(within(updatedTrigger).getByText("Local")).toBeTruthy();
    });
  });

  it("sets and clears per-source OCR crop via OcrCropModal, shows thumbnail highlight, and stays enabled while Auto OCR is active", async () => {
    const services = createMockServices();
    const setCropSpy = vi.spyOn(services, "setPlaySourceCrop");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    await chooseSourceInModal(workbench, "wayland-ext:window:0x5150:5150");

    // Enable Auto OCR first and verify Set OCR crop area… remains enabled
    const autoBtn = within(workbench).getByRole("button", {
      name: /Auto OCR/i,
    });
    fireEvent.click(autoBtn);

    await waitFor(() => {
      expect(within(workbench).getByText("Watching")).toBeTruthy();
    });

    const cropBtn = within(workbench).getByRole("button", {
      name: /Set OCR crop area…/i,
    }) as HTMLButtonElement;
    expect(cropBtn.disabled).toBe(false);
    expect(within(workbench).getByText("Full window")).toBeTruthy();

    fireEvent.click(cropBtn);
    const cropDialog = await screen.findByRole("dialog", {
      name: /OCR Crop Area/i,
    });

    fireEvent.click(
      within(cropDialog).getByRole("button", { name: /^Subtitles$/i }),
    );
    fireEvent.click(
      within(cropDialog).getByRole("button", { name: /Apply Crop/i }),
    );

    await waitFor(() => {
      expect(setCropSpy).toHaveBeenCalledWith("ryujinx", {
        x: 0.1,
        y: 0.78,
        width: 0.8,
        height: 0.18,
      });
      expect(
        within(workbench).getByText("Custom crop · 80% × 18%"),
      ).toBeTruthy();
      expect(
        workbench.querySelector('[data-source-crop-highlight="true"]'),
      ).toBeTruthy();
    });

    // Clear crop from sidebar Crop area row
    const cropRow = workbench.querySelector(
      '[data-crop-area-row="true"]',
    ) as HTMLElement;
    fireEvent.click(
      within(cropRow).getByRole("button", { name: /^Clear$/i }),
    );

    await waitFor(() => {
      expect(setCropSpy).toHaveBeenCalledWith("ryujinx", null);
      expect(within(workbench).getByText("Full window")).toBeTruthy();
      expect(
        workbench.querySelector('[data-source-crop-highlight="true"]'),
      ).toBeNull();
    });
  });

  it("triggers Scan via button and Shift+F8, and toggles Auto OCR to switch Scan into Force rescan", async () => {
    const services = createMockServices();
    const scanSpy = vi.spyOn(services, "scanPlayOcr");
    const autoOcrSpy = vi.spyOn(services, "setPlayAutoOcr");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    await chooseSourceInModal(workbench, "wayland-ext:window:0x5150:5150");

    // Click Scan button
    fireEvent.click(within(workbench).getByRole("button", { name: /^Scan/i }));

    await waitFor(() => {
      expect(scanSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x5150:5150",
        false,
      );
      expect(
        within(workbench).getByText("放課後に図書館へ行こう。"),
      ).toBeTruthy();
    });

    // Toggle Auto OCR On -> Scan switches to Force rescan
    fireEvent.click(within(workbench).getByRole("button", { name: /Auto OCR/i }));

    await waitFor(() => {
      expect(autoOcrSpy).toHaveBeenCalledWith(
        true,
        "wayland-ext:window:0x5150:5150",
      );
      expect(
        within(workbench).getByRole("button", { name: /Force rescan/i }),
      ).toBeTruthy();
    });

    // Global Shift+F8 triggers force rescan while Auto OCR is active
    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(window, { key: "F8", shiftKey: true });

    await waitFor(() => {
      expect(scanSpy).toHaveBeenCalledWith(
        "wayland-ext:window:0x5150:5150",
        true,
      );
      expect(
        within(workbench).getByText(
          "今日もいい天気だね。放課後に図書館へ行こう。",
        ),
      ).toBeTruthy();
    });
  });

  it("opens OCR Settings modal from OcrModelMenu and persists furigana and polling settings via savePlayOcrSettings", async () => {
    const services = createMockServices();
    const saveOcrSpy = vi.spyOn(services, "savePlayOcrSettings");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    fireEvent.click(
      within(workbench).getByRole("button", { name: /^OCR model$/i }),
    );
    const listbox = await within(workbench).findByRole("listbox", {
      name: /OCR models/i,
    });
    fireEvent.click(
      within(listbox).getByRole("button", { name: /OCR settings…/i }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: /OCR Settings/i,
    });

    await waitFor(() => {
      expect(
        dialog.querySelector('[data-ocr-settings-engine="google_lens"]'),
      ).toBeTruthy();
      expect(
        dialog.querySelector('[data-ocr-settings-engine="paddle_ocr"]'),
      ).toBeTruthy();
      expect(
        dialog.querySelector('[data-ocr-settings-engine="meiki_ocr"]'),
      ).toBeTruthy();
      expect(
        dialog.querySelector('[data-ocr-settings-engine="vocr6"]'),
      ).toBeTruthy();
      expect(
        dialog.querySelector('[data-ocr-settings-engine="one_ocr"]'),
      ).toBeTruthy();
    });

    fireEvent.change(
      within(dialog).getByLabelText(/Watch the screen with/i),
      { target: { value: "dhash" } },
    );
    fireEvent.change(within(dialog).getByLabelText(/Settle after/i), {
      target: { value: "3" },
    });
    fireEvent.change(
      within(dialog).getByLabelText(/Furigana filter strength/i),
      { target: { value: "5" } },
    );
    fireEvent.click(
      within(dialog).getByLabelText(/Group text into regions/i),
    );

    await waitFor(() => {
      expect(saveOcrSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          autoOcrWatcher: "dhash",
          settleReadings: 3,
          furiganaStrength: 5,
          groupTextRegions: true,
        }),
      );
    });
  });

  it("renders mode-aware sidebar cards, puts Choose process… & Hook settings… inside HookControls popover, and toggles Overlay options", async () => {
    const services = createMockServices();

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    await chooseSourceInModal(workbench, "wayland-ext:window:0x4242:4242");

    // In OCR mode: OCR Controls (Crop area + Scan + Auto OCR + OcrModelMenu) is shown,
    // Options Card (OCR other text) is hidden, and Overlay options defaults collapsed.
    expect(within(workbench).getByLabelText(/^OCR Controls$/i)).toBeTruthy();
    expect(workbench.querySelector('[data-crop-area-row="true"]')).toBeTruthy();
    expect(within(workbench).queryByLabelText(/^Options Card$/i)).toBeNull();
    expect(within(workbench).queryByLabelText(/OCR other text/i)).toBeNull();
    expect(within(workbench).getAllByRole("button", { name: /^OCR model$/i })).toHaveLength(1);

    const overlayCard = within(workbench).getByLabelText(/^Overlay Card$/i);
    const overlayToggleOcr = within(overlayCard).getByRole("button", {
      name: /Overlay options/i,
    });
    expect(overlayToggleOcr.getAttribute("aria-expanded")).toBe("false");
    expect(within(overlayCard).queryByLabelText(/Overlay card look/i)).toBeNull();

    fireEvent.click(overlayToggleOcr);
    expect(overlayToggleOcr.getAttribute("aria-expanded")).toBe("true");
    expect(within(overlayCard).getByLabelText(/Overlay card look/i)).toBeTruthy();

    // Switch Text to Hook -> single-line HookControls (no loose Choose process… / Settings… pills),
    // replaces OCR Controls Crop area card with Options Card (OCR other text, Auto OCR, Show in log, Scan, OcrModelMenu, Text Hooker settings…),
    // and defaults Overlay options to expanded.
    const textGroup = within(workbench).getByRole("group", {
      name: /Text source mode/i,
    });
    fireEvent.click(within(textGroup).getByRole("button", { name: /^Hook$/i }));

    await waitFor(() => {
      expect(within(workbench).queryByLabelText(/^OCR Controls$/i)).toBeNull();
      expect(workbench.querySelector('[data-crop-area-row="true"]')).toBeNull();
      expect(within(workbench).getByLabelText(/^Options Card$/i)).toBeTruthy();
    });

    // No loose Choose process… / Settings… buttons before opening HookControls popover
    expect(
      within(workbench).queryByRole("button", { name: /^Choose process…$/i }),
    ).toBeNull();
    expect(
      within(workbench).queryByRole("button", { name: /^Settings…$/i }),
    ).toBeNull();

    const optionsCard = within(workbench).getByLabelText(/^Options Card$/i);
    expect(within(optionsCard).getByLabelText(/OCR other text/i)).toBeTruthy();
    expect(within(optionsCard).getByLabelText(/^Auto OCR$/i)).toBeTruthy();
    expect(within(optionsCard).getByLabelText(/Show in log/i)).toBeTruthy();
    expect(within(optionsCard).getByRole("button", { name: /^Scan/i })).toBeTruthy();
    expect(within(optionsCard).getByRole("button", { name: /^OCR model$/i })).toBeTruthy();
    expect(
      within(optionsCard).getByRole("button", { name: /Text Hooker settings…/i }),
    ).toBeTruthy();
    expect(
      within(optionsCard).queryByRole("button", { name: /Replacements/i }),
    ).toBeNull();
    expect(within(workbench).getAllByRole("button", { name: /^OCR model$/i })).toHaveLength(1);

    const overlayToggleHook = within(overlayCard).getByRole("button", {
      name: /Overlay options/i,
    });
    expect(overlayToggleHook.getAttribute("aria-expanded")).toBe("true");
    expect(within(overlayCard).getByLabelText(/Overlay card look/i)).toBeTruthy();

    // Open HookControls popover -> Choose process… & Hook settings… live inside the footer
    fireEvent.click(
      within(workbench).getByRole("button", { name: /Select hook thread/i }),
    );
    const hookListbox = await within(workbench).findByRole("listbox", {
      name: /Hook Threads/i,
    });
    expect(
      within(hookListbox).getByRole("button", { name: /Choose process…/i }),
    ).toBeTruthy();
    expect(
      within(hookListbox).getByRole("button", { name: /Hook settings…/i }),
    ).toBeTruthy();

    // Clicking Choose process… closes the popover and opens Custom Hook Process dialog
    fireEvent.click(
      within(hookListbox).getByRole("button", { name: /Choose process…/i }),
    );
    expect(
      within(workbench).queryByRole("listbox", { name: /Hook Threads/i }),
    ).toBeNull();
    const processDialog = await screen.findByRole("dialog", {
      name: /Custom Hook Process/i,
    });
    fireEvent.click(
      within(processDialog).getByRole("button", { name: /^Close$/i }),
    );

    // Switch Text back to OCR -> restores Crop area + Scan / Auto OCR + OcrModelMenu card
    fireEvent.click(within(textGroup).getByRole("button", { name: /^OCR$/i }));

    await waitFor(() => {
      expect(within(workbench).queryByLabelText(/^Options Card$/i)).toBeNull();
      expect(within(workbench).getByLabelText(/^OCR Controls$/i)).toBeTruthy();
      expect(workbench.querySelector('[data-crop-area-row="true"]')).toBeTruthy();
      expect(
        within(workbench).getByRole("button", { name: /Auto OCR/i }),
      ).toBeTruthy();
      expect(within(workbench).getByRole("button", { name: /^OCR model$/i })).toBeTruthy();
      expect(
        within(overlayCard)
          .getByRole("button", { name: /Overlay options/i })
          .getAttribute("aria-expanded"),
      ).toBe("false");
    });
  });

  it("opens unified Hachidori DictionaryPopup on hooked lines and sets Hyprland-safe Kyaru — Play / Kyaru — Overlay titles", async () => {
    const services = createMockServices();
    const titleSpy = vi.spyOn(services, "setWindowTitle");

    render(<PlayView services={services} />);

    await waitFor(() => {
      expect(screen.getByText("STEINS;GATE")).toBeTruthy();
      expect(titleSpy).toHaveBeenCalledWith("Play");
      expect(document.title).toBe("Kyaru — Play");
    });

    fireEvent.click(screen.getByRole("button", { name: /Hook Workbench/i }));
    const workbench = await screen.findByRole("region", {
      name: /Hook Workbench/i,
    });

    // Ingest a hooked line and open Hachidori DictionaryPopup on it
    const lineText = "運命石の扉の選択だ";
    await services.ingestPlayHookText(lineText, "luna:main");

    const lookupBtn = await within(workbench).findByRole("button", {
      name: new RegExp(`Lookup line ${lineText}`),
    });
    fireEvent.click(lookupBtn);

    await waitFor(() => {
      expect(
        within(workbench).getByRole("region", {
          name: /Texthooker Dictionary Lookup/i,
        }),
      ).toBeTruthy();
    });

    // Verify Overlay title invariant
    await services.setWindowTitle("Overlay");
    expect(document.title).toBe("Kyaru — Overlay");
  });
});


