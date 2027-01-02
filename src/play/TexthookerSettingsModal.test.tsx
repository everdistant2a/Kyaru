import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import type {
  AppServices,
  CardLook,
  PerGameTexthookerSettings,
  PlaySessionSnapshot,
  TexthookerSettingsSnapshot,
} from "../services/types";
import { HookWorkbench } from "./HookWorkbench";
import { TexthookerSettingsModal } from "./TexthookerSettingsModal";

const EMPTY_SESSION: PlaySessionSnapshot = {
  generation: 0,
  phase: "idle",
  workUid: null,
  workTitle: null,
  engine: null,
  pid: null,
  selectedThreadKey: null,
  threads: [],
  recentLines: [],
  preloadedModules: [],
  statusMessage: null,
  lastError: null,
  signatureAutoSaved: false,
  captureSourceId: null,
  ocrRegionNorm: null,
  ocrBinarize: false,
  witnessVouchedAtMs: null,
  witnessMissedClicks: 0,
  autoPickNote: null,
  selectedBy: null,
  matchedAgent: null,
};

function makePerGame(
  overrides: Partial<PerGameTexthookerSettings> & {
    appKey: string;
    displayName: string;
  },
): PerGameTexthookerSettings {
  return {
    textMode: "hook",
    customHookProcess: null,
    rememberedThreadKey: null,
    hookCodes: [],
    replacements: [],
    overrides: {},
    cardRectNorm: null,
    ...overrides,
  };
}

async function makeSeededServices(
  perGame: Record<string, PerGameTexthookerSettings> = {},
): Promise<AppServices> {
  const services = createMockServices();
  const base = await services.getPlayTexthookerSettings();
  const seeded: TexthookerSettingsSnapshot = {
    defaults: { ...base.defaults },
    perGame,
  };
  await services.savePlayTexthookerSettings(seeded);
  return services;
}

describe("TexthookerSettingsModal", () => {
  it("updates the static Hook Card preview live across all 5 card looks, opacity, auto-align, text size, and speaker separation", async () => {
    const services = await makeSeededServices();
    render(
      <TexthookerSettingsModal
        open={true}
        services={services}
        onClose={() => {}}
      />,
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });
    const stage = await within(dialog).findByTestId(
      "hook-card-appearance-preview",
    );
    const card = within(stage).getByTestId("hook-card-preview-card");
    const textEl = within(stage).getByTestId("hook-card-preview-text");

    expect(stage.classList.contains("hook-card-preview")).toBe(true);
    expect(card.classList.contains("hook-card")).toBe(true);
    expect(textEl.classList.contains("hook-card-text")).toBe(true);
    expect(textEl.querySelector(".hook-card-row")).toBeTruthy();
    expect(textEl.querySelector(".hook-card-match")).toBeTruthy();

    // Default speaker separation is ON -> .hook-card-speaker precedes .hook-card-text in DOM order
    const initialSpeaker = within(card).getByTestId(
      "hook-card-preview-speaker",
    );
    expect(initialSpeaker.classList.contains("hook-card-speaker")).toBe(true);
    expect(
      Boolean(
        initialSpeaker.compareDocumentPosition(textEl) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    expect(textEl.textContent).not.toContain("紅莉栖");

    // Verify all 5 card looks update data-card-look & look-specific tokens
    const lookCases: Array<{
      look: CardLook;
      expectTone: "light" | "dark";
      expectBlendSurface?: boolean;
      expectTransparent?: boolean;
    }> = [
      { look: "theme", expectTone: "light" },
      { look: "light", expectTone: "light" },
      { look: "dark", expectTone: "light" },
      { look: "blend", expectTone: "light", expectBlendSurface: true },
      { look: "transparent", expectTone: "light", expectTransparent: true },
    ];

    const lookSelect = within(dialog).getByLabelText("Card look");
    for (const c of lookCases) {
      fireEvent.change(lookSelect, { target: { value: c.look } });
      expect(card.getAttribute("data-card-look")).toBe(c.look);
      expect(card.getAttribute("data-tone")).toBe(c.expectTone);

      if (c.expectBlendSurface) {
        expect(card.style.getPropertyValue("--surface-top")).toBe("#2c3e58");
        expect(card.style.getPropertyValue("--surface-bottom")).toBe("#182232");
      }

      if (c.expectTransparent) {
        expect(card.getAttribute("data-auto-align")).toBe("true");
        expect(
          within(stage).getByTestId("hook-card-preview-game-underlay"),
        ).toBeTruthy();
        expect(
          within(stage).getByTestId("hook-card-preview-status").textContent,
        ).toContain("Game text visible underneath");
        expect(
          (within(dialog).getByLabelText("Auto align") as HTMLInputElement)
            .disabled,
        ).toBe(true);
        expect(within(dialog).queryByLabelText("Background opacity")).toBeNull();
        expect(within(dialog).queryByLabelText("Text size")).toBeNull();
      }
    }

    // Switch back to Dark and update background opacity
    fireEvent.change(lookSelect, { target: { value: "dark" } });
    fireEvent.change(within(dialog).getByLabelText("Background opacity"), {
      target: { value: "65" },
    });
    expect(stage.style.getPropertyValue("--kyaru-hook-card-opacity")).toBe(
      "0.65",
    );
    expect(card.style.getPropertyValue("--kyaru-hook-card-opacity")).toBe(
      "0.65",
    );

    // Disable Auto align -> preview exposes text size stepping
    const autoAlignCheckbox = within(dialog).getByLabelText(
      "Auto align",
    ) as HTMLInputElement;
    fireEvent.click(autoAlignCheckbox);
    expect(card.getAttribute("data-auto-align")).toBe("false");

    const textSizeCases: Array<{
      value: "small" | "medium" | "large" | "larger";
      px: string;
    }> = [
      { value: "small", px: "18px" },
      { value: "medium", px: "24px" },
      { value: "large", px: "32px" },
      { value: "larger", px: "42px" },
    ];
    const textSizeSelect = within(dialog).getByLabelText("Text size");
    for (const c of textSizeCases) {
      fireEvent.change(textSizeSelect, { target: { value: c.value } });
      expect(textEl.style.fontSize).toBe(c.px);
    }

    // Re-enable Auto align -> snaps back to auto-aligned preview sizing
    fireEvent.click(autoAlignCheckbox);
    expect(card.getAttribute("data-auto-align")).toBe("true");
    expect(textEl.style.fontSize).toBe("18px");

    // Toggle Separate speaker names OFF -> speaker badge disappears and speaker folds into dialogue text
    const speakerCheckbox = within(dialog).getByLabelText(
      "Separate speaker names",
    ) as HTMLInputElement;
    fireEvent.click(speakerCheckbox);
    expect(within(card).queryByTestId("hook-card-preview-speaker")).toBeNull();
    expect(textEl.textContent).toContain("紅莉栖");

    // Toggle back ON -> speaker badge returns
    fireEvent.click(speakerCheckbox);
    expect(within(card).getByTestId("hook-card-preview-speaker")).toBeTruthy();
    expect(textEl.textContent).not.toContain("紅莉栖");
  });

  it("displays per-game Card position and resets custom cardRectNorm to null on Save", async () => {
    const customRect = { x: 0.12, y: 0.7, width: 0.68, height: 0.18 };
    const services = await makeSeededServices({
      "subahibi.exe": makePerGame({
        appKey: "subahibi.exe",
        displayName: "SubaHibi",
        cardRectNorm: customRect,
        overrides: {
          autoAlign: false,
          cardRectNorm: customRect,
          keepFlag: true,
        },
      }),
      "steinsgate.exe": makePerGame({
        appKey: "steinsgate.exe",
        displayName: "STEINS;GATE",
        cardRectNorm: null,
      }),
    });
    const saveSpy = vi.spyOn(services, "savePlayTexthookerSettings");
    const onClose = vi.fn();

    render(
      <TexthookerSettingsModal
        open={true}
        services={services}
        initialSelectedAppKey="subahibi.exe"
        onClose={onClose}
      />,
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });
    const posSection = await within(dialog).findByTestId(
      "per-game-card-position",
    );
    expect(
      within(posSection).getByTestId("per-game-card-position-value")
        .textContent,
    ).toBe("Custom (12%, 70% · 68% × 18%)");

    const resetBtn = within(posSection).getByRole("button", {
      name: /^Reset$/i,
    }) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    // Inspect game without custom cardRectNorm -> Automatic (default) & disabled Reset
    fireEvent.click(
      within(dialog).getByRole("button", { name: /STEINS;GATE/i }),
    );
    const sgPosSection = within(dialog).getByTestId("per-game-card-position");
    expect(
      within(sgPosSection).getByTestId("per-game-card-position-value")
        .textContent,
    ).toBe("Automatic (default)");
    expect(
      (
        within(sgPosSection).getByRole("button", {
          name: /^Reset$/i,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Switch back to SubaHibi, click Reset, and Save
    fireEvent.click(within(dialog).getByRole("button", { name: /SubaHibi/i }));
    const subaPosSection = within(dialog).getByTestId("per-game-card-position");
    const subaResetBtn = within(subaPosSection).getByRole("button", {
      name: /^Reset$/i,
    }) as HTMLButtonElement;
    fireEvent.click(subaResetBtn);

    expect(
      within(subaPosSection).getByTestId("per-game-card-position-value")
        .textContent,
    ).toBe("Automatic (default)");
    expect(subaResetBtn.disabled).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
    const savedArg = saveSpy.mock.calls[0][0];
    expect(savedArg.perGame["subahibi.exe"].cardRectNorm).toBeNull();
    expect(savedArg.perGame["subahibi.exe"].overrides).toEqual({
      keepFlag: true,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clears per-game cardRectNorm to null when clicking Reset to defaults", async () => {
    const services = await makeSeededServices({
      "subahibi.exe": makePerGame({
        appKey: "subahibi.exe",
        displayName: "SubaHibi",
        cardRectNorm: { x: 0.15, y: 0.65, width: 0.7, height: 0.2 },
        overrides: { autoAlign: false },
      }),
    });
    const saveSpy = vi.spyOn(services, "savePlayTexthookerSettings");

    render(
      <TexthookerSettingsModal
        open={true}
        services={services}
        initialSelectedAppKey="subahibi.exe"
        onClose={() => {}}
      />,
    );

    const dialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });
    await within(dialog).findByTestId("per-game-card-position");

    fireEvent.click(
      within(dialog).getByRole("button", { name: /Reset to defaults/i }),
    );
    expect(
      within(dialog).getByTestId("per-game-card-position-value").textContent,
    ).toBe("Automatic (default)");

    fireEvent.click(within(dialog).getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
    expect(saveSpy.mock.calls[0][0].perGame["subahibi.exe"].cardRectNorm).toBeNull();
    expect(saveSpy.mock.calls[0][0].perGame["subahibi.exe"].overrides).toEqual({});
  });

  it("opens TexthookerSettingsModal pre-selected to appKey when HookWorkbench receives subscribePlayOpenTexthookerSettings", async () => {
    const services = await makeSeededServices({
      "subahibi.exe": makePerGame({
        appKey: "subahibi.exe",
        displayName: "SubaHibi",
        cardRectNorm: { x: 0.1, y: 0.72, width: 0.75, height: 0.16 },
      }),
    });

    render(
      <HookWorkbench
        services={services}
        snapshot={EMPTY_SESSION}
        shelfGames={[]}
        onSnapshotChange={() => {}}
      />,
    );

    expect(
      screen.queryByRole("dialog", { name: /Text Hooker Settings/i }),
    ).toBeNull();

    // Simulate clicking "Text Hooker Settings…" in the overlay Hook Card overflow menu
    await act(async () => {
      await services.openPlayTexthookerSettings?.("subahibi.exe");
    });

    const dialog = await screen.findByRole("dialog", {
      name: /Text Hooker Settings/i,
    });
    const posValue = await within(dialog).findByTestId(
      "per-game-card-position-value",
    );
    expect(posValue.textContent).toBe("Custom (10%, 72% · 75% × 16%)");

    // Re-triggering with null switches the open modal to Defaults
    await act(async () => {
      await services.openPlayTexthookerSettings?.(null);
    });

    expect(
      await within(dialog).findByTestId("hook-card-appearance-preview"),
    ).toBeTruthy();
  });
});
