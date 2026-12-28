import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import { AnkiSettingsPanel } from "./AnkiSettingsPanel";
import { detectAnkiFieldMapping } from "./ankiPresets";

afterEach(() => {
  cleanup();
});

describe("ankiPresets.detectAnkiFieldMapping", () => {
  it("recognizes Lapis/Kiku and Senren field layouts even when renamed", () => {
    const lapis = detectAnkiFieldMapping([
      "Expression",
      "Sentence",
      "SentenceAudio",
      "Picture",
      "MiscInfo",
      "PreviousSentence",
    ]);
    expect(lapis).toMatchObject({
      presetId: "lapis_kiku",
      wordField: "Expression",
      sentenceField: "Sentence",
      sentenceAudioField: "SentenceAudio",
      pictureField: "Picture",
      sourceField: "MiscInfo",
      previousSentenceField: "PreviousSentence",
    });

    const senren = detectAnkiFieldMapping([
      "word",
      "sentence",
      "sentenceAudio",
      "picture",
      "miscInfo",
    ]);
    expect(senren).toMatchObject({
      presetId: "senren",
      wordField: "word",
      sentenceField: "sentence",
      sentenceAudioField: "sentenceAudio",
      pictureField: "picture",
      sourceField: "miscInfo",
    });
  });
});

describe("AnkiSettingsPanel", () => {
  it("tests AnkiConnect, detects Lapis fields, applies preset, and saves extended policies/tags/apiKey", async () => {
    const services = createMockServices();
    const updateAnkiSpy = vi.spyOn(services, "updateAnkiConfig");
    const updateMiningSpy = vi.spyOn(services, "updateWatchMiningSettings");

    render(<AnkiSettingsPanel services={services} />);

    // Live inspect runs quietly on mount and populates connection badge
    await waitFor(() => {
      expect(screen.getByText(/v6 · 3 decks/i)).toBeTruthy();
    });

    // Click Test Connection explicitly and verify feedback notice
    fireEvent.click(screen.getByRole("button", { name: /Test Connection/i }));
    await waitFor(() => {
      expect(screen.getByText(/Connected to AnkiConnect v6/i)).toBeTruthy();
    });

    // Fill API key
    fireEvent.change(screen.getByPlaceholderText("Leave blank if unset"), {
      target: { value: "secret-anki-key" },
    });

    // Select Lapis as Default Note Type -> triggers auto-detection banner
    fireEvent.change(screen.getByLabelText(/Default Note Type/i), {
      target: { value: "Lapis" },
    });

    const applyBtn = await screen.findByRole("button", {
      name: /Apply Detected Fields/i,
    });
    fireEvent.click(applyBtn);

    expect(
      (screen.getByLabelText("Picture Field") as HTMLInputElement).value,
    ).toBe("Picture");
    expect(
      (screen.getByLabelText("Source / Work Title Field") as HTMLInputElement)
        .value,
    ).toBe("MiscInfo");

    // Change Picture write mode to overwrite, Sentence write mode to append
    fireEvent.change(screen.getByLabelText("Picture write mode"), {
      target: { value: "overwrite" },
    });
    fireEvent.change(screen.getByLabelText("Sentence write mode"), {
      target: { value: "append" },
    });

    // Configure tags + auto-browse
    fireEvent.change(screen.getByPlaceholderText("e.g. Kyaru"), {
      target: { value: "Kyaru" },
    });
    fireEvent.change(screen.getByPlaceholderText("e.g. immersion, anime"), {
      target: { value: "anime, mining" },
    });
    fireEvent.click(screen.getByLabelText(/Add work\/show title as tag/i));
    fireEvent.click(
      screen.getByLabelText(/Open note in Anki Browser after mining/i),
    );

    // Save
    fireEvent.click(screen.getByRole("button", { name: /Save Anki Settings/i }));

    await waitFor(() => {
      expect(screen.getByText(/Anki & mining settings saved\./i)).toBeTruthy();
    });

    expect(updateAnkiSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "secret-anki-key",
      }),
    );
    expect(updateMiningSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pictureField: "Picture",
        sentenceAudioField: "SentenceAudio",
        sentenceField: "Sentence",
        sourceField: "MiscInfo",
        previousSentenceField: "PreviousSentence",
        picturePolicy: { enabled: true, mode: "overwrite" },
        sentencePolicy: { enabled: true, mode: "append" },
        addWorkTag: true,
        parentTag: "Kyaru",
        customTags: ["anime", "mining"],
        openInAnkiBrowserAfterMine: true,
      }),
    );
  });

  it("configures per-media Anki profiles (Novels, Manga, Video) with media-appropriate controls and saves overrides", async () => {
    const services = createMockServices();
    const updateMiningSpy = vi.spyOn(services, "updateWatchMiningSettings");

    render(<AnkiSettingsPanel services={services} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Novels/i })).toBeTruthy();
    });

    // Switch to Novels -> shows Book Cover option, hides cue audio & Animated AVIF
    fireEvent.click(screen.getByRole("tab", { name: /Novels/i }));
    expect(screen.getByLabelText("novel picture mode")).toBeTruthy();
    expect(screen.queryByLabelText("video audio capture")).toBeNull();
    fireEvent.change(screen.getByLabelText("novel deck override"), {
      target: { value: "Japanese::Reading" },
    });
    fireEvent.change(screen.getByLabelText("novel picture mode"), {
      target: { value: "cover" },
    });
    fireEvent.change(screen.getByLabelText("novel extra tags"), {
      target: { value: "novel" },
    });

    // Switch to Manga -> shows Current Page WebP option, hides cue audio
    fireEvent.click(screen.getByRole("tab", { name: /Manga/i }));
    expect(screen.getByLabelText("manga picture mode")).toBeTruthy();
    expect(screen.queryByLabelText("video audio capture")).toBeNull();
    fireEvent.change(screen.getByLabelText("manga picture mode"), {
      target: { value: "webp" },
    });
    fireEvent.change(screen.getByLabelText("manga extra tags"), {
      target: { value: "manga" },
    });

    // Switch to Video & Anime -> shows Animated AVIF + cue audio controls
    fireEvent.click(screen.getByRole("tab", { name: /Video & Anime/i }));
    fireEvent.change(screen.getByLabelText("video picture mode"), {
      target: { value: "animated_avif" },
    });
    expect(screen.getByLabelText("video audio capture")).toBeTruthy();
    expect(screen.getByText(/Animated AVIF FPS/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Save Anki Settings/i }));

    await waitFor(() => {
      expect(screen.getByText(/Anki & mining settings saved\./i)).toBeTruthy();
    });

    expect(updateMiningSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaProfiles: expect.objectContaining({
          novel: expect.objectContaining({
            deckName: "Japanese::Reading",
            screenshotMode: "cover",
            extraTags: ["novel"],
          }),
          manga: expect.objectContaining({
            screenshotMode: "webp",
            extraTags: ["manga"],
          }),
          video: expect.objectContaining({
            screenshotMode: "animated_avif",
          }),
        }),
      }),
    );
  });
});
