import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HachidoriRuntimeProvider } from "../dictionary/embeddedRuntime";
import { createMockServices } from "../services/mock";
import { ThemeProvider } from "../theme/ThemeContext";
import { TelemetrySettingsModal } from "./TelemetrySettingsModal";

afterEach(() => {
  cleanup();
});

describe("TelemetrySettingsModal", () => {
  it("persists GSM Sync Preferences through TelemetryConfig (not localStorage)", async () => {
    const services = createMockServices();
    const updateSpy = vi.spyOn(services, "updateTelemetryConfig");
    const onClose = vi.fn();

    render(
      <ThemeProvider services={services}>
        <HachidoriRuntimeProvider services={services}>
          <TelemetrySettingsModal
            services={services}
            initialTab="gsm"
            onClose={onClose}
          />
        </HachidoriRuntimeProvider>
      </ThemeProvider>,
    );

    const freqSelect = (await screen.findByLabelText(/Frequency/i)) as HTMLSelectElement;
    expect(freqSelect.value).toBe("realtime");

    fireEvent.change(freqSelect, { target: { value: "5m" } });
    fireEvent.click(screen.getByLabelText(/Auto-sync/i));
    fireEvent.click(screen.getByLabelText(/Imported a CSV/i));
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          gsmAutoSync: false,
          gsmSyncFrequency: "5m",
          gsmExternalMedia: true,
          gsmSyncCovers: true,
          gsmImportedCsv: true,
        }),
      );
    });
  });

  it("consolidates AnkiConnect Mirror, Dictionary defaults, and Watch Mining settings in the Anki tab", async () => {
    const services = createMockServices();
    const updateAnkiSpy = vi.spyOn(services, "updateAnkiConfig");
    const updateDictSpy = vi.spyOn(services, "updateDictionaryConfig");
    const updateMiningSpy = vi.spyOn(services, "updateWatchMiningSettings");

    render(
      <ThemeProvider services={services}>
        <HachidoriRuntimeProvider services={services}>
          <TelemetrySettingsModal
            services={services}
            initialTab="anki"
            onClose={vi.fn()}
          />
        </HachidoriRuntimeProvider>
      </ThemeProvider>,
    );

    const deckFilterInput = await screen.findByLabelText(/Deck Filter/i);
    fireEvent.change(deckFilterInput, { target: { value: "Japanese::Core" } });
    fireEvent.change(screen.getByLabelText(/Default Deck/i), {
      target: { value: "Japanese::Mining" },
    });
    fireEvent.change(screen.getByLabelText(/Default Note Type/i), {
      target: { value: "Lapis" },
    });
    fireEvent.change(screen.getByLabelText(/Picture Field/i), {
      target: { value: "Picture" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Anki Settings/i }));

    await waitFor(() => {
      expect(updateAnkiSpy).toHaveBeenCalledWith(
        expect.objectContaining({ deckFilter: "Japanese::Core" }),
      );
      expect(updateDictSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ankiDeck: "Japanese::Mining",
          ankiModel: "Lapis",
        }),
      );
      expect(updateMiningSpy).toHaveBeenCalledWith(
        expect.objectContaining({ pictureField: "Picture" }),
      );
    });
  });

  it("hides MPV Plugins on Web runtime and closes via header X or Escape without footer Close buttons", async () => {
    const base = createMockServices();
    const webServices = { ...base, kind: "web" as const };
    const onClose = vi.fn();

    render(
      <ThemeProvider services={webServices}>
        <HachidoriRuntimeProvider services={webServices}>
          <TelemetrySettingsModal
            services={webServices}
            initialTab="appearance"
            onClose={onClose}
          />
        </HachidoriRuntimeProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByRole("button", { name: /^Theme$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /MPV Plugins/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Close$/i })).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
