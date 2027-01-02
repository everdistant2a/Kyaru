import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createMockServices } from "../services/mock";
import type { AppServices, OverlayConfig } from "../services/types";
import { HookWorkbench } from "./HookWorkbench";
import { OverlayAppearanceSettings } from "./OverlayAppearanceSettings";

function renderAppearance(options?: {
  services?: AppServices;
  config?: Partial<OverlayConfig> | null;
}) {
  const services = options?.services ?? createMockServices();
  const utils = render(
    <OverlayAppearanceSettings
      services={services}
      config={options?.config}
    />,
  );
  const stage = screen.getByTestId("overlay-appearance-preview");
  const dictCard = screen.getByTestId("overlay-preview-dictionary");
  return { ...utils, services, stage, dictCard };
}

describe("OverlayAppearanceSettings", () => {
  it("updates preview stage attributes and CSS custom properties live as appearance controls change", async () => {
    const { services, stage, dictCard } = renderAppearance();

    expect(stage.getAttribute("data-ocr-look")).toBe("theme");
    expect(stage.getAttribute("data-outline-word")).toBe("true");
    expect(stage.getAttribute("data-highlight-off")).toBe("false");
    expect(stage.getAttribute("data-debug-overlay")).toBe("false");
    expect(stage.style.getPropertyValue("--kyaru-highlight-color")).toBe(
      "#facc15",
    );
    expect(stage.style.getPropertyValue("--kyaru-highlight-opacity")).toBe(
      "0.32",
    );
    expect(stage.style.getPropertyValue("--kyaru-dict-opacity")).toBe("0.96");
    expect(dictCard.style.opacity).toBe("0.96");

    // Verify sample boxes carry shared overlay-text.css classes and blend surface vars
    const boxes = stage.querySelectorAll(".kyaru-ocr-box");
    expect(boxes.length).toBe(2);
    const dialogueBox = Array.from(boxes).find(
      (b) => b.getAttribute("data-tone") === "light",
    ) as HTMLElement;
    expect(dialogueBox).toBeTruthy();
    expect(dialogueBox.getAttribute("data-orientation")).toBe("horizontal");
    expect(dialogueBox.style.getPropertyValue("--surface-top")).toBe("#2c3e58");
    expect(dialogueBox.style.getPropertyValue("--surface-bottom")).toBe(
      "#182232",
    );

    // Switch OCR look -> Blend, then Transparent (immediate synchronous DOM reaction)
    fireEvent.change(screen.getByLabelText("OCR look"), {
      target: { value: "blend" },
    });
    expect(stage.getAttribute("data-ocr-look")).toBe("blend");

    fireEvent.change(screen.getByLabelText("OCR look"), {
      target: { value: "transparent" },
    });
    expect(stage.getAttribute("data-ocr-look")).toBe("transparent");

    // Highlight color preset & custom color picker
    fireEvent.click(
      screen.getByRole("button", { name: "Highlight preset Sky" }),
    );
    expect(stage.style.getPropertyValue("--kyaru-highlight-color")).toBe(
      "#38bdf8",
    );

    fireEvent.change(screen.getByLabelText("Highlight color"), {
      target: { value: "#ff44aa" },
    });
    expect(stage.style.getPropertyValue("--kyaru-highlight-color")).toBe(
      "#ff44aa",
    );

    // Highlight opacity -> 0% ("Off", data-highlight-off="true"), then 65%
    fireEvent.change(screen.getByLabelText("Highlight opacity"), {
      target: { value: "0" },
    });
    expect(stage.getAttribute("data-highlight-off")).toBe("true");
    expect(stage.style.getPropertyValue("--kyaru-highlight-opacity")).toBe("0");
    expect(screen.getByTestId("highlight-opacity-label").textContent).toBe(
      "Off",
    );

    fireEvent.change(screen.getByLabelText("Highlight opacity"), {
      target: { value: "65" },
    });
    expect(stage.getAttribute("data-highlight-off")).toBe("false");
    expect(stage.style.getPropertyValue("--kyaru-highlight-opacity")).toBe(
      "0.65",
    );
    expect(screen.getByTestId("highlight-opacity-label").textContent).toBe(
      "65%",
    );

    // Outline looked-up word toggle
    fireEvent.click(screen.getByLabelText("Outline looked-up word"));
    expect(stage.getAttribute("data-outline-word")).toBe("false");

    // Dictionary opacity slider
    fireEvent.change(screen.getByLabelText("Dictionary opacity"), {
      target: { value: "45" },
    });
    expect(stage.style.getPropertyValue("--kyaru-dict-opacity")).toBe("0.45");
    expect(dictCard.style.opacity).toBe("0.45");
    expect(screen.getByTestId("dictionary-opacity-label").textContent).toBe(
      "45%",
    );

    // Group text regions & Debug overlay boxes checkboxes
    fireEvent.click(screen.getByLabelText("Group text regions"));
    fireEvent.click(screen.getByLabelText("Debug overlay boxes"));
    expect(stage.getAttribute("data-debug-overlay")).toBe("true");

    await waitFor(async () => {
      const persisted = await services.getPlayOverlayState();
      expect(persisted.config.ocrLook).toBe("transparent");
      expect(persisted.config.highlightColor).toBe("#ff44aa");
      expect(persisted.config.highlightOpacity).toBeCloseTo(0.65, 2);
      expect(persisted.config.outlineLookedUpWord).toBe(false);
      expect(persisted.config.dictionaryOpacity).toBeCloseTo(0.45, 2);
      expect(persisted.config.groupTextRegions).toBe(true);
      expect(persisted.config.debugOverlay).toBe(true);
    });
  });

  it("switches the matched .kyaru-ocr-match span and mini dictionary entry when clicking or hovering sample words", async () => {
    const { services, stage, dictCard } = renderAppearance();
    await waitFor(async () => {
      const snap = await services.getPlayOverlayState();
      expect(snap.config.ocrLook).toBe("theme");
    });

    // Default active word is 図書館
    const initialMatches = stage.querySelectorAll(".kyaru-ocr-match");
    expect(initialMatches.length).toBe(1);
    expect(initialMatches[0].textContent).toBe("図書館");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-headword").textContent,
    ).toBe("図書館");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-reading").textContent,
    ).toBe("としょかん");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-gloss").textContent,
    ).toBe("library");

    // Click another word in the dialogue line
    fireEvent.click(within(stage).getByRole("button", { name: "物語" }));
    const clickedMatches = stage.querySelectorAll(".kyaru-ocr-match");
    expect(clickedMatches.length).toBe(1);
    expect(clickedMatches[0].textContent).toBe("物語");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-headword").textContent,
    ).toBe("物語");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-reading").textContent,
    ).toBe("ものがたり");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-gloss").textContent,
    ).toBe("tale; story; legend");

    // Hover an inflected verb -> highlights surface and previews dictionary lemma
    fireEvent.mouseEnter(within(stage).getByRole("button", { name: "読んだ" }));
    const hoveredMatches = stage.querySelectorAll(".kyaru-ocr-match");
    expect(hoveredMatches.length).toBe(1);
    expect(hoveredMatches[0].textContent).toBe("読んだ");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-headword").textContent,
    ).toBe("読む");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-reading").textContent,
    ).toBe("よむ");

    // Click the secondary blend chip word
    fireEvent.click(within(stage).getByRole("button", { name: "栞" }));
    const chipMatches = stage.querySelectorAll(".kyaru-ocr-match");
    expect(chipMatches.length).toBe(1);
    expect(chipMatches[0].textContent).toBe("栞");
    expect(
      within(dictCard).getByTestId("overlay-preview-dict-headword").textContent,
    ).toBe("栞");
  });

  it("keeps ocrLook and cardLook independent inside HookWorkbench Overlay options", async () => {
    const services = createMockServices();
    const initialSession = await services.startPlayHookSession({
      engine: "luna",
      pid: 4242,
    });

    render(
      <HookWorkbench
        services={services}
        snapshot={initialSession}
        shelfGames={[]}
        onSnapshotChange={() => {}}
      />,
    );

    const overlayCard = await screen.findByLabelText(/^Overlay Card$/i);
    const cardLookSelect = (await within(overlayCard).findByLabelText(
      "Overlay card look",
    )) as HTMLSelectElement;
    const ocrLookSelect = within(overlayCard).getByLabelText(
      "OCR look",
    ) as HTMLSelectElement;
    const autoAlignCheckbox = within(overlayCard).getByLabelText(
      "Overlay auto align",
    ) as HTMLInputElement;

    // Set Floating Hook cardLook to "dark" and disable autoAlign
    fireEvent.change(cardLookSelect, { target: { value: "dark" } });
    fireEvent.click(autoAlignCheckbox);

    await waitFor(async () => {
      const state = await services.getPlayOverlayState();
      expect(state.config.cardLook).toBe("dark");
      expect(state.config.autoAlign).toBe(false);
    });

    // Change OCR look to "transparent" -> must NOT overwrite cardLook or lock Hook card autoAlign
    fireEvent.change(ocrLookSelect, { target: { value: "transparent" } });

    await waitFor(async () => {
      const state = await services.getPlayOverlayState();
      expect(state.config.ocrLook).toBe("transparent");
      expect(state.config.cardLook).toBe("dark");
      expect(state.config.autoAlign).toBe(false);
      expect(state.config.clickThrough).toBe(true);
    });
    expect(cardLookSelect.value).toBe("dark");
    expect(ocrLookSelect.value).toBe("transparent");

    // Change Hook cardLook to "transparent" while OCR look is changed to "blend"
    fireEvent.change(cardLookSelect, { target: { value: "transparent" } });
    fireEvent.change(ocrLookSelect, { target: { value: "blend" } });

    await waitFor(async () => {
      const state = await services.getPlayOverlayState();
      expect(state.config.cardLook).toBe("transparent");
      expect(state.config.ocrLook).toBe("blend");
      expect(state.config.autoAlign).toBe(true);
      expect(state.config.mode).toBe("in_place_aligned");
    });
    expect(cardLookSelect.value).toBe("transparent");
    expect(ocrLookSelect.value).toBe("blend");
  });
});
