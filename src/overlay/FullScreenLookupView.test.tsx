import { createRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DictionaryPopupHandle } from "../dictionary/DictionaryPopup";
import { createMockServices } from "../services/mock";
import {
  FullScreenLookupView,
  type FullScreenFocusZone,
} from "./FullScreenLookupView";
import {
  createInitialWordNavState,
  createWordNav,
  stepUnit,
  type NavLine,
} from "./wordNav";

afterEach(() => {
  cleanup();
});

function makeLines(): NavLine[] {
  return [
    {
      id: "line-0",
      text: "製紙工場を見学した。",
      rect: { x: 80, y: 500, width: 420, height: 32 },
      vertical: false,
      source: "hook",
    },
    {
      id: "line-1",
      text: "羊皮紙を調べる。",
      rect: { x: 80, y: 550, width: 320, height: 32 },
      vertical: false,
      source: "hook",
    },
  ];
}

describe("FullScreenLookupView", () => {
  it("renders dimmed full-screen backdrop, highlighted steppable text, and unified Hachidori DictionaryPopup below", async () => {
    const services = createMockServices();
    const nav = createWordNav(makeLines());
    const navState = createInitialWordNavState(nav, "word");
    const onSelectCursor = vi.fn();

    render(
      <FullScreenLookupView
        services={services}
        nav={nav}
        navState={navState}
        gamepadFamily="steam_deck"
        focusZone="text"
        onSelectCursor={onSelectCursor}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", {
      name: "Full-Screen Dictionary Lookup",
    });
    expect(dialog.getAttribute("data-overlay-hit")).toBe("fullscreen-lookup");
    expect(dialog.getAttribute("data-fullscreen-focus-zone")).toBe("text");

    // Top text renders and highlights the active unit
    const activeUnitBtn = dialog.querySelector("[data-active-unit='true']");
    expect(activeUnitBtn?.textContent).toContain("製紙");

    // Unified Hachidori popup below loads definition for the active word
    expect(
      await screen.findByText("papermaking; paper manufacturing"),
    ).toBeTruthy();

    // Clicking a unit on line 2 notifies parent cursor selection
    const secondLineUnit = screen.getByRole("button", { name: /羊皮紙/ });
    fireEvent.click(secondLineUnit);
    expect(onSelectCursor).toHaveBeenCalledWith(1, 0);
  });

  it("supports controller focus transition, A-A quick mine, X audio, LB/RB entry switching, right-stick scroll, and View cheat sheet", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "製紙工場を見学した。",
      matchedLength: 2,
      entries: [
        {
          headword: "製紙",
          reading: "せいし",
          deinflectionTrace: [],
          tags: ["n"],
          pitchAccents: [{ dictionary: "Kanjium", positions: [0] }],
          frequencies: [{ dictionary: "JPDB", displayValue: "14,200" }],
          definitions: [
            {
              dictionary: "Jitendex.org",
              tags: ["noun"],
              glosses: ["papermaking; paper manufacturing"],
            },
          ],
        },
        {
          headword: "製紙工場",
          reading: "せいしこうじょう",
          deinflectionTrace: [],
          tags: ["n"],
          pitchAccents: [],
          frequencies: [],
          definitions: [
            {
              dictionary: "Jitendex.org",
              tags: ["noun"],
              glosses: ["paper mill"],
            },
          ],
        },
      ],
    });
    const mineSpy = vi.spyOn(services, "mineDictionaryEntry");
    const onPlayAudio = vi.fn();
    const popupRef = createRef<DictionaryPopupHandle>();

    const nav = createWordNav(makeLines());
    let navState = createInitialWordNavState(nav, "word");
    let focusZone: FullScreenFocusZone = "text";

    const { rerender } = render(
      <FullScreenLookupView
        services={services}
        nav={nav}
        navState={navState}
        gamepadFamily="playstation"
        focusZone={focusZone}
        popupRef={popupRef}
        workUid="work-bookworm"
        onPlayAudio={onPlayAudio}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("paper mill")).toBeTruthy();

    // First `A`: move focus from text to popup
    focusZone = "popup";
    rerender(
      <FullScreenLookupView
        services={services}
        nav={nav}
        navState={navState}
        gamepadFamily="playstation"
        focusZone={focusZone}
        popupRef={popupRef}
        workUid="work-bookworm"
        onPlayAudio={onPlayAudio}
        onClose={vi.fn()}
      />,
    );

    // RB switches to entry 2 (製紙工場)
    act(() => {
      popupRef.current?.switchEntry(1);
    });
    expect(screen.getByText("Entry 2 / 2")).toBeTruthy();

    // X plays pronunciation audio for entry 2
    await act(async () => {
      await popupRef.current?.playActiveAudio();
    });
    expect(onPlayAudio).toHaveBeenCalledWith(
      expect.objectContaining({ headword: "製紙工場" }),
      1,
    );

    // Second `A`: quick mines the active entry (entry 2)
    await act(async () => {
      await popupRef.current?.activateFocusedAction();
    });
    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          headword: "製紙工場",
          workUid: "work-bookworm",
        }),
      );
    });

    // Right-stick scrolls the definitions body
    const bodyEl = document.querySelector(
      "[data-dictionary-body='true']",
    ) as HTMLDivElement;
    expect(bodyEl).toBeTruthy();
    act(() => {
      popupRef.current?.scrollBody(120);
    });
    expect(bodyEl.scrollTop).toBe(120);

    // Toggling Controls cheat sheet displays PlayStation glyphs
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle controls cheat sheet" }),
    );
    const cheatSheet = screen.getByRole("dialog", {
      name: "Full-Screen Lookup Controls Cheat Sheet",
    });
    expect(cheatSheet.textContent).toContain("PlayStation");
    expect(cheatSheet.textContent).toContain("L1 / R1");

    // Stepping cursor updates the active highlight and refreshes lookup query
    navState = stepUnit(nav, navState, 1);
    rerender(
      <FullScreenLookupView
        services={services}
        nav={nav}
        navState={navState}
        gamepadFamily="playstation"
        focusZone="text"
        popupRef={popupRef}
        workUid="work-bookworm"
        onPlayAudio={onPlayAudio}
        onClose={vi.fn()}
      />,
    );
    expect(
      screen
        .getByRole("dialog", { name: "Full-Screen Dictionary Lookup" })
        .getAttribute("data-fullscreen-focus-zone"),
    ).toBe("text");
    expect(await screen.findByText("paper mill")).toBeTruthy();
  });
});
