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
import { createMockServices } from "../services/mock";
import type { DictionaryLookupResponse } from "../services/types";
import {
  DictionaryPopup,
  extractJapaneseLookupAtPoint,
  extractJapaneseQueryFromOffset,
  type DictionaryPopupHandle,
} from "./DictionaryPopup";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const JAPANESE_GLOSS_RESPONSE: DictionaryLookupResponse = {
  query: "製紙",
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
          dictionary: "大辞林",
          tags: ["名詞"],
          glosses: [
            "紙を作ること。製紙工場で使われる。",
            "papermaking; paper manufacturing",
          ],
        },
      ],
    },
  ],
};

describe("DictionaryPopup (Hachidori Relay Bridge)", () => {
  it("looks up a term, renders pitch/frequency/glosses, mines to Anki, and emits lookup telemetry on close", async () => {
    const services = createMockServices();
    const breakSpy = vi.spyOn(services, "ingestBreakEvent");
    const lookupSpy = vi.spyOn(services, "ingestLookupEvent");
    const mineSpy = vi.spyOn(services, "mineDictionaryEntry");
    const onClose = vi.fn();

    const { unmount } = render(
      <DictionaryPopup
        services={services}
        context={{
          query: "製紙",
          sentence: "製紙工場を見学した。",
          workUid: "work-bookworm",
          anchor: { x: 120, y: 120 },
        }}
        onClose={onClose}
      />,
    );

    // Emits lookup_open on mount
    expect(breakSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "lookup_open", workUid: "work-bookworm" }),
    );

    // Renders dictionary definition, reading, pitch accent, and frequency
    expect(await screen.findByText("papermaking; paper manufacturing")).toBeTruthy();
    expect(screen.getByText("せいし")).toBeTruthy();
    expect(screen.getByText("[0]")).toBeTruthy();
    expect(screen.getByText(/JPDB: 14,200/i)).toBeTruthy();

    // 1-click Mine to Anki
    fireEvent.click(screen.getByRole("button", { name: /Mine to Anki/i }));
    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          headword: "製紙",
          reading: "せいし",
          sentence: "製紙工場を見学した。",
          workUid: "work-bookworm",
        }),
      );
    });
    expect(await screen.findByText("Mined")).toBeTruthy();

    // Unmounting emits LookupEvent + lookup_close
    unmount();
    expect(lookupSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        headword: "製紙",
        reading: "せいし",
        contextSentence: "製紙工場を見学した。",
        workUid: "work-bookworm",
      }),
    );
    expect(breakSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "lookup_close", workUid: "work-bookworm" }),
    );
  });

  it("queries Kyaru Connect Host first in prefer_host mode and falls back to Host in auto_fallback mode when local returns 0 entries", async () => {
    const services = createMockServices();
    await services.pairConnectWithUri({
      pairingUri:
        "kyaru://pair?v=1&h=host-dict&n=DictHost&fp=00112233&k=t.s&a=https%3A%2F%2F192.168.1.42%3A19640",
    });
    await services.updateConnectConfig({ dictionaryMode: "prefer_host" });

    const hostSpy = vi.spyOn(services, "lookupConnectHostDictionary");
    const localSpy = vi.spyOn(services, "lookupDictionaryTerms");

    const { unmount } = render(
      <DictionaryPopup
        services={services}
        context={{ query: "図書館" }}
        onClose={vi.fn()}
        recordTelemetry={false}
      />,
    );

    expect(
      await screen.findByText(/Remote definition from Kyaru Connect Host/i),
    ).toBeTruthy();
    expect(hostSpy).toHaveBeenCalledWith("図書館", undefined);
    expect(localSpy).not.toHaveBeenCalled();
    unmount();

    // Switch to auto_fallback and make local return 0 entries -> automatically falls back to Host
    await services.updateConnectConfig({ dictionaryMode: "auto_fallback" });
    hostSpy.mockClear();
    localSpy.mockResolvedValueOnce({
      query: "図書館",
      matchedLength: 0,
      entries: [],
    });

    render(
      <DictionaryPopup
        services={services}
        context={{ query: "図書館" }}
        onClose={vi.fn()}
        recordTelemetry={false}
      />,
    );

    expect(
      await screen.findByText(/Remote definition from Kyaru Connect Host/i),
    ).toBeTruthy();
    expect(localSpy).toHaveBeenCalledTimes(1);
    expect(hostSpy).toHaveBeenCalledWith("図書館", undefined);
  });

  it("preserves backward compatibility across EPUB (novel), Manga, and Watch (video) reader contexts", async () => {
    const cases = [
      {
        name: "EPUB novel",
        mediaKind: "novel" as const,
        unitUid: "unit-epub-1",
        sourceTitle: "本好きの下剋上 1",
        extra: {},
        expectedMine: {
          mediaKind: "novel",
          unitUid: "unit-epub-1",
          sourceTitle: "本好きの下剋上 1",
          screenshotDataUrl: null,
          audioDataUrl: null,
        },
      },
      {
        name: "Manga with lazy screenshot",
        mediaKind: "manga" as const,
        unitUid: "unit-manga-1",
        sourceTitle: "よつばと! 1",
        extra: {
          captureScreenshot: vi.fn().mockResolvedValue("data:image/webp;base64,MANGA"),
        },
        expectedMine: {
          mediaKind: "manga",
          unitUid: "unit-manga-1",
          sourceTitle: "よつばと! 1",
          screenshotDataUrl: "data:image/webp;base64,MANGA",
          audioDataUrl: null,
        },
      },
      {
        name: "Watch video with frame & audio",
        mediaKind: "video" as const,
        unitUid: "unit-video-1",
        sourceTitle: "葬送のフリーレン EP01",
        extra: {
          screenshotDataUrl: "data:image/webp;base64,VIDEO",
          audioDataUrl: "data:audio/mpeg;base64,AUDIO",
          pictureField: "Picture",
          sentenceAudioField: "SentenceAudio",
        },
        expectedMine: {
          mediaKind: "video",
          unitUid: "unit-video-1",
          sourceTitle: "葬送のフリーレン EP01",
          screenshotDataUrl: "data:image/webp;base64,VIDEO",
          audioDataUrl: "data:audio/mpeg;base64,AUDIO",
          pictureField: "Picture",
          sentenceAudioField: "SentenceAudio",
        },
      },
    ];

    for (const c of cases) {
      const services = createMockServices();
      const mineSpy = vi.spyOn(services, "mineDictionaryEntry");
      const lookupSpy = vi.spyOn(services, "ingestLookupEvent");
      const breakSpy = vi.spyOn(services, "ingestBreakEvent");

      const { unmount } = render(
        <DictionaryPopup
          services={services}
          inline
          context={{
            query: "製紙",
            sentence: "製紙工場を見学した。",
            workUid: "work-1",
            unitUid: c.unitUid,
            sourceTitle: c.sourceTitle,
            mediaKind: c.mediaKind,
            ...c.extra,
          }}
          onClose={vi.fn()}
        />,
      );

      expect(await screen.findByText("papermaking; paper manufacturing")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Mine to Anki/i }));

      await waitFor(() => {
        expect(mineSpy).toHaveBeenCalledWith(expect.objectContaining(c.expectedMine));
      });
      expect(await screen.findByText("Mined")).toBeTruthy();

      unmount();
      expect(breakSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "lookup_open", workUid: "work-1" }),
      );
      expect(breakSpy).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "lookup_close", workUid: "work-1" }),
      );
      expect(lookupSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          workUid: "work-1",
          unitUid: c.unitUid,
          headword: "製紙",
        }),
      );
      expect(lookupSpy.mock.calls[0][0]).not.toHaveProperty("source");
      cleanup();
    }
  });

  it("dismisses on Escape and outside click in floating mode, but not in inline mode", async () => {
    const services = createMockServices();
    const onCloseFloating = vi.fn();

    const { unmount } = render(
      <div>
        <button type="button">Outside target</button>
        <DictionaryPopup
          services={services}
          recordTelemetry={false}
          context={{ query: "製紙", anchor: { x: 100, y: 100 } }}
          onClose={onCloseFloating}
        />
      </div>,
    );

    expect(await screen.findByText("papermaking; paper manufacturing")).toBeTruthy();

    // Clicking inside does not close
    fireEvent.mouseDown(screen.getByText("papermaking; paper manufacturing"));
    expect(onCloseFloating).not.toHaveBeenCalled();

    // Clicking outside closes
    fireEvent.mouseDown(screen.getByText("Outside target"));
    expect(onCloseFloating).toHaveBeenCalledTimes(1);

    // Pressing Escape closes
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseFloating).toHaveBeenCalledTimes(2);
    unmount();

    const onCloseInline = vi.fn();
    render(
      <div>
        <button type="button">Outside target</button>
        <DictionaryPopup
          services={services}
          inline
          recordTelemetry={false}
          context={{ query: "製紙" }}
          onClose={onCloseInline}
        />
      </div>,
    );

    expect(await screen.findByText("papermaking; paper manufacturing")).toBeTruthy();
    fireEvent.mouseDown(screen.getByText("Outside target"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseInline).not.toHaveBeenCalled();
  });

  it("forwards context.source and dwellMs to ingestLookupEvent and notifies onLookupResult", async () => {
    const services = createMockServices();
    const lookupSpy = vi.spyOn(services, "ingestLookupEvent");
    const onLookupResult = vi.fn();

    const { unmount } = render(
      <DictionaryPopup
        services={services}
        inline
        context={{
          query: "製紙",
          sentence: "製紙工場を見学した。",
          workUid: "work-vn-1",
          source: "kyaru:play_overlay",
        }}
        onLookupResult={onLookupResult}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("papermaking; paper manufacturing")).toBeTruthy();
    expect(onLookupResult).toHaveBeenCalledTimes(1);
    expect(onLookupResult).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "製紙",
        matchedLength: 2,
      }),
    );

    unmount();
    expect(lookupSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        workUid: "work-vn-1",
        headword: "製紙",
        reading: "せいし",
        contextSentence: "製紙工場を見学した。",
        source: "kyaru:play_overlay",
        dwellMs: expect.any(Number),
      }),
    );
    expect(lookupSpy.mock.calls[0][0].dwellMs).toBeGreaterThanOrEqual(0);
  });

  it("supports custom mineAction override, custom mineButtonLabel, error recovery, and void success", async () => {
    const services = createMockServices();
    const defaultMineSpy = vi.spyOn(services, "mineDictionaryEntry");
    const mineAction = vi
      .fn()
      .mockRejectedValueOnce(new Error("AnkiConnect offline"))
      .mockResolvedValueOnce(undefined);

    render(
      <DictionaryPopup
        services={services}
        inline
        recordTelemetry={false}
        context={{ query: "製紙", sentence: "製紙工場を見学した。" }}
        mineButtonLabel="Mine"
        mineAction={mineAction}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("papermaking; paper manufacturing")).toBeTruthy();

    // First click rejects -> displays error, stays unmined
    fireEvent.click(screen.getByRole("button", { name: /^Mine$/ }));
    expect(await screen.findByText("AnkiConnect offline")).toBeTruthy();
    expect(screen.queryByText("Mined")).toBeNull();
    expect(defaultMineSpy).not.toHaveBeenCalled();

    // Second click resolves with void -> clears error and marks as Mined
    fireEvent.click(screen.getByRole("button", { name: /^Mine$/ }));
    expect(await screen.findByText("Mined")).toBeTruthy();
    expect(screen.queryByText("AnkiConnect offline")).toBeNull();

    expect(mineAction).toHaveBeenCalledTimes(2);
    expect(mineAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ headword: "製紙", reading: "せいし" }),
      0,
      {
        glossary: "[Jitendex.org]\n1. papermaking; paper manufacturing",
        pitchAccent: "Kanjium: [0]",
      },
    );
    expect(defaultMineSpy).not.toHaveBeenCalled();
  });

  it("triggers nested lookup on Japanese glosses via Shift+click and lookup-key+hover while ignoring English glosses and plain clicks", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      JAPANESE_GLOSS_RESPONSE,
    );
    const onNestedLookup = vi.fn();
    const onParentClick = vi.fn();

    render(
      <div onClick={onParentClick}>
        <DictionaryPopup
          services={services}
          inline
          recordTelemetry={false}
          context={{ query: "製紙" }}
          onNestedLookup={onNestedLookup}
          nestedLookupKey="alt"
          nestedHoverDelayMs={25}
          onClose={vi.fn()}
        />
      </div>,
    );

    const jpGloss = await screen.findByText("紙を作ること。製紙工場で使われる。");
    const enGloss = screen.getByText("papermaking; paper manufacturing");

    // Plain click (no modifier) does NOT trigger nested lookup and bubbles to parent
    fireEvent.click(jpGloss, { clientX: 240, clientY: 180 });
    expect(onNestedLookup).not.toHaveBeenCalled();
    expect(onParentClick).toHaveBeenCalledTimes(1);

    // Shift+click on English gloss does NOT trigger nested lookup
    fireEvent.click(enGloss, { shiftKey: true, clientX: 240, clientY: 200 });
    expect(onNestedLookup).not.toHaveBeenCalled();

    // Stub caretRangeFromPoint to verify exact character offset inside Japanese gloss
    const textNode = jpGloss.firstChild as Text;
    const stubRange = {
      startContainer: textNode,
      startOffset: 7, // starts at "製紙工場で使われる"
      getBoundingClientRect: () => ({
        left: 260,
        top: 190,
        width: 48,
        height: 16,
      }),
    } as unknown as Range;
    Object.defineProperty(document, "caretRangeFromPoint", {
      configurable: true,
      value: vi.fn(() => stubRange),
    });

    try {
      onParentClick.mockClear();
      // Shift+click triggers immediately with byHover: false and stops propagation
      fireEvent.click(jpGloss, { shiftKey: true, clientX: 265, clientY: 195 });
      expect(onNestedLookup).toHaveBeenCalledTimes(1);
      expect(onNestedLookup).toHaveBeenLastCalledWith({
        query: "製紙工場で使われる",
        sentence: "製紙工場で使われる。",
        anchorRect: { x: 260, y: 190, width: 48, height: 16 },
        byHover: false,
      });
      // Parent click was NOT invoked because Shift+click stopped propagation
      expect(onParentClick).not.toHaveBeenCalled();

      // Leave and hover with configured lookupKey ("alt") -> triggers after nestedHoverDelayMs with byHover: true
      fireEvent.mouseLeave(jpGloss);
      fireEvent.mouseMove(jpGloss, { altKey: true, clientX: 265, clientY: 195 });
      expect(onNestedLookup).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(onNestedLookup).toHaveBeenCalledTimes(2);
      });
      expect(onNestedLookup).toHaveBeenLastCalledWith({
        query: "製紙工場で使われる",
        sentence: "製紙工場で使われる。",
        anchorRect: { x: 260, y: 190, width: 48, height: 16 },
        byHover: true,
      });
    } finally {
      Reflect.deleteProperty(document, "caretRangeFromPoint");
    }
  });

  it("triggers nested hover lookup when external nestedLookupKeyHeld is true without DOM shiftKey", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue(
      JAPANESE_GLOSS_RESPONSE,
    );
    const onNestedLookup = vi.fn();

    render(
      <DictionaryPopup
        services={services}
        inline
        recordTelemetry={false}
        context={{ query: "製紙" }}
        onNestedLookup={onNestedLookup}
        nestedLookupKeyHeld
        nestedHoverDelayMs={20}
        onClose={vi.fn()}
      />,
    );

    const jpGloss = await screen.findByText("紙を作ること。製紙工場で使われる。");
    fireEvent.mouseMove(jpGloss, { clientX: 150, clientY: 220 });

    await waitFor(() => {
      expect(onNestedLookup).toHaveBeenCalledTimes(1);
    });
    expect(onNestedLookup).toHaveBeenCalledWith({
      query: "紙を作ること",
      sentence: "紙を作ること。",
      anchorRect: { x: 150, y: 220, width: 16, height: 18 },
      byHover: true,
    });
  });

  it("supports controller-driven quick mining (A, A), Anki browse, D-pad action focus, X audio, LB/RB entry switching, and right-stick scroll", async () => {
    const services = createMockServices();
    vi.spyOn(services, "lookupDictionaryTerms").mockResolvedValue({
      query: "製紙",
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
          headword: "静止",
          reading: "せいし",
          deinflectionTrace: [],
          tags: ["n", "vs"],
          pitchAccents: [{ dictionary: "Kanjium", positions: [0] }],
          frequencies: [],
          definitions: [
            {
              dictionary: "Jitendex.org",
              tags: ["noun"],
              glosses: ["stillness; repose; standing still"],
            },
          ],
        },
      ],
    });
    const mineSpy = vi.spyOn(services, "mineDictionaryEntry");
    const browseSpy = vi.spyOn(services, "browseAnkiNote");
    const onPlayAudio = vi.fn();
    const onActionExecuted = vi.fn();
    const handleRef = createRef<DictionaryPopupHandle>();

    render(
      <DictionaryPopup
        ref={handleRef}
        services={services}
        inline
        recordTelemetry={false}
        context={{
          query: "製紙",
          sentence: "製紙工場を見学した。",
          workUid: "work-bookworm",
        }}
        controller={{
          active: true,
          gamepadFamily: "xbox",
          onPlayAudio,
          onActionExecuted,
        }}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByText("stillness; repose; standing still")).toBeTruthy();

    // Default focus is entry 0, Mine action (enabling A, A quick mine)
    expect(handleRef.current?.getControllerState()).toMatchObject({
      activeEntryIndex: 0,
      entryCount: 2,
      selectedActionIndex: 0,
      focusedAction: "mine",
      loading: false,
    });
    const initialFocused = document.querySelector("[data-controller-focused='true']");
    expect(initialFocused?.getAttribute("data-controller-action")).toBe("mine");

    // X plays audio immediately for the active entry (entry 0) without moving focus
    await act(async () => {
      await handleRef.current?.playActiveAudio();
    });
    expect(onPlayAudio).toHaveBeenCalledWith(
      expect.objectContaining({ headword: "製紙" }),
      0,
    );

    // RB switches to entry 1 (静止) and LB switches back
    act(() => {
      handleRef.current?.switchEntry(1);
    });
    expect(screen.getByText("Entry 2 / 2")).toBeTruthy();
    expect(handleRef.current?.getControllerState().activeEntryIndex).toBe(1);

    // Activating focused action (`A`) quick-mines entry 1 (静止)
    await act(async () => {
      await handleRef.current?.activateFocusedAction();
    });
    await waitFor(() => {
      expect(mineSpy).toHaveBeenCalledWith(
        expect.objectContaining({ headword: "静止", reading: "せいし" }),
      );
    });
    expect(handleRef.current?.getControllerState().focusedAction).toBe("anki");

    // Pressing `A` again on the mined entry opens it in Anki Browser
    await act(async () => {
      await handleRef.current?.activateFocusedAction();
    });
    expect(browseSpy).toHaveBeenCalledTimes(1);

    // D-pad right moves focus to Audio action on entry 1, and `A` triggers audio
    act(() => {
      handleRef.current?.stepAction(1);
    });
    expect(handleRef.current?.getControllerState().focusedAction).toBe("audio");
    await act(async () => {
      await handleRef.current?.activateFocusedAction();
    });
    expect(onPlayAudio).toHaveBeenLastCalledWith(
      expect.objectContaining({ headword: "静止" }),
      1,
    );

    // Right stick scrolls definitions body smoothly
    const body = document.querySelector(
      "[data-dictionary-body='true']",
    ) as HTMLDivElement;
    act(() => {
      handleRef.current?.scrollBody(84);
    });
    expect(body.scrollTop).toBe(84);

    // LB returns to entry 0
    act(() => {
      handleRef.current?.switchEntry(-1);
    });
    expect(screen.getByText("Entry 1 / 2")).toBeTruthy();
    expect(onActionExecuted).toHaveBeenCalledWith(
      expect.objectContaining({ action: "mine", entryIndex: 1 }),
    );
  });
});

describe("extractJapaneseQueryFromOffset & extractJapaneseLookupAtPoint", () => {
  it("extracts contiguous Japanese substring and sentence at offset, returning null on non-Japanese chars", () => {
    const text = "paper: 製紙工場を見学した。次の文。";
    expect(extractJapaneseQueryFromOffset(text, 0)).toBeNull();
    expect(extractJapaneseQueryFromOffset(text, 7)).toEqual({
      query: "製紙工場を見学した",
      sentence: "paper: 製紙工場を見学した。",
      startOffset: 7,
      endOffset: 16,
    });
    expect(extractJapaneseQueryFromOffset(text, 7, 4)).toEqual({
      query: "製紙工場",
      sentence: "paper: 製紙工場を見学した。",
      startOffset: 7,
      endOffset: 11,
    });
    expect(extractJapaneseQueryFromOffset(text, 17)).toEqual({
      query: "次の文",
      sentence: "次の文。",
      startOffset: 17,
      endOffset: 20,
    });
  });

  it("falls back to element text node scanning when caret APIs are absent", () => {
    const li = document.createElement("li");
    li.textContent = "example: 図書館で本を読む。";
    li.getBoundingClientRect = () =>
      ({
        left: 80,
        top: 120,
        width: 140,
        height: 20,
        right: 220,
        bottom: 140,
        x: 80,
        y: 120,
        toJSON: () => {},
      }) as DOMRect;

    expect(extractJapaneseLookupAtPoint(90, 125, li, li)).toEqual({
      query: "図書館で本を読む",
      sentence: "example: 図書館で本を読む。",
      anchorRect: { x: 80, y: 120, width: 140, height: 20 },
    });
  });
});
