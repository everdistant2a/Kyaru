import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import { EpubImportModal } from "./EpubImportModal";

afterEach(() => {
  cleanup();
});

describe("Mokuro Catalog importer inside Import Manga", () => {
  it("switches to Mokuro Catalog, filters series, selects a volume, and imports it", async () => {
    const services = createMockServices();
    const snap = await services.getLibrarySnapshot();
    const onImported = vi.fn();

    render(
      <EpubImportModal
        services={services}
        existingWorks={snap.works}
        mode="manga"
        onImported={onImported}
        onClose={() => {}}
      />,
    );

    // Switch to Mokuro Catalog tab
    fireEvent.click(screen.getByRole("button", { name: /Mokuro Catalog/i }));

    // Catalog loads seeded series
    expect(await screen.findByText("葬送のフリーレン")).toBeTruthy();

    // Filter by English / Romaji query
    const searchInput = screen.getByPlaceholderText(
      /Search title, genre, or tag/i,
    );
    fireEvent.change(searchInput, { target: { value: "Frieren" } });
    expect(screen.getByText("葬送のフリーレン")).toBeTruthy();
    expect(screen.queryByText("ぼっち・ざ・ろっく!")).toBeNull();

    // Click series to open volume picker
    fireEvent.click(screen.getByText("葬送のフリーレン"));
    expect(await screen.findByText("Sousou no Frieren 01")).toBeTruthy();

    // Select volume 1 and import
    const vol1Checkbox = screen.getByLabelText(/Sousou no Frieren 01/i);
    fireEvent.click(vol1Checkbox);
    fireEvent.click(
      screen.getByRole("button", { name: /Download & Import \(1\)/i }),
    );

    await waitFor(() => {
      expect(onImported).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Imported")).toBeTruthy();
  });

  it("resolves a pasted direct .cbz URL and imports it", async () => {
    const services = createMockServices();
    const snap = await services.getLibrarySnapshot();
    const onImported = vi.fn();

    render(
      <EpubImportModal
        services={services}
        existingWorks={snap.works}
        mode="manga"
        onImported={onImported}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Mokuro Catalog/i }));
    await screen.findByText("葬送のフリーレン");

    const urlInput = screen.getByPlaceholderText(/mokuro\.moe\/catalog#Series/i);
    fireEvent.change(urlInput, {
      target: {
        value:
          "https://reader.mokuro.app/#/upload?cbz=https%3A%2F%2Fmokuro.moe%2Fmokuro-reader%2FYotsuba%2FYotsuba%252002.cbz",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /Open URL/i }));

    expect(await screen.findByText("Direct Volume URL Ready")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Download & Import/i }));

    await waitFor(() => {
      expect(onImported).toHaveBeenCalledTimes(1);
    });
  });

  it("filters catalog series by multi-select genre pills (Comedy, Drama, Music) and All/Clear reset", async () => {
    const services = createMockServices();
    const snap = await services.getLibrarySnapshot();

    render(
      <EpubImportModal
        services={services}
        existingWorks={snap.works}
        mode="manga"
        onImported={() => {}}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Mokuro Catalog/i }));
    await screen.findByText("葬送のフリーレン");

    // Click Comedy pill -> keeps Yotsubato & Bocchi, hides Frieren
    fireEvent.click(screen.getByRole("button", { name: /^Comedy\b/i }));
    expect(screen.getByText("よつばと!")).toBeTruthy();
    expect(screen.getByText("ぼっち・ざ・ろっく!")).toBeTruthy();
    expect(screen.queryByText("葬送のフリーレン")).toBeNull();

    // Add Music pill -> narrows to Bocchi only (AND filter)
    fireEvent.click(screen.getByRole("button", { name: /^Music\b/i }));
    expect(screen.getByText("ぼっち・ざ・ろっく!")).toBeTruthy();
    expect(screen.queryByText("よつばと!")).toBeNull();

    // All pill resets genre filter back to full catalog
    fireEvent.click(screen.getByRole("button", { name: /^All\b/i }));
    expect(screen.getByText("葬送のフリーレン")).toBeTruthy();
    expect(screen.getByText("よつばと!")).toBeTruthy();

    // Click Drama pill -> narrows to Frieren only
    fireEvent.click(screen.getByRole("button", { name: /^Drama\b/i }));
    expect(screen.getByText("葬送のフリーレン")).toBeTruthy();
    expect(screen.queryByText("よつばと!")).toBeNull();
    expect(screen.queryByText("ぼっち・ざ・ろっく!")).toBeNull();

    // Duplicate "Clear tags" button is absent; toggling Drama or clicking All restores all series
    expect(screen.queryByRole("button", { name: /Clear tags/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^All\b/i }));
    expect(screen.getByText("よつばと!")).toBeTruthy();
    expect(screen.getByText("ぼっち・ざ・ろっく!")).toBeTruthy();
  });

  it("matches genres, communityTags, and edition tags in the search input and renders card genre labels", async () => {
    const services = createMockServices();
    const snap = await services.getLibrarySnapshot();

    render(
      <EpubImportModal
        services={services}
        existingWorks={snap.works}
        mode="manga"
        onImported={() => {}}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Mokuro Catalog/i }));
    const frierenCard = await screen.findByRole("button", {
      name: "葬送のフリーレン",
    });
    expect(frierenCard.textContent).toContain("Adventure");
    expect(frierenCard.textContent).toContain("Drama");
    expect(frierenCard.textContent).toContain("Fantasy");

    const searchInput = screen.getByPlaceholderText(
      /Search title, genre, or tag/i,
    );

    // Search by communityTag ("seinen") -> matches Bocchi only
    fireEvent.change(searchInput, { target: { value: "seinen" } });
    expect(screen.getByText("ぼっち・ざ・ろっく!")).toBeTruthy();
    expect(screen.queryByText("よつばと!")).toBeNull();
    expect(screen.queryByText("葬送のフリーレン")).toBeNull();

    // Search by communityTag ("iyashikei") -> matches Yotsubato only
    fireEvent.change(searchInput, { target: { value: "iyashikei" } });
    expect(screen.getByText("よつばと!")).toBeTruthy();
    expect(screen.queryByText("ぼっち・ざ・ろっく!")).toBeNull();

    // Search by genre ("drama") -> matches Frieren only
    fireEvent.change(searchInput, { target: { value: "drama" } });
    expect(screen.getByText("葬送のフリーレン")).toBeTruthy();
    expect(screen.queryByText("よつばと!")).toBeNull();

    // Search by edition tag ("hd scan") -> matches Frieren only
    fireEvent.change(searchInput, { target: { value: "hd scan" } });
    expect(screen.getByText("葬送のフリーレン")).toBeTruthy();
    expect(screen.queryByText("ぼっち・ざ・ろっく!")).toBeNull();
  });
});
