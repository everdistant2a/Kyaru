import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SubtitleTokenAnnotation } from "../services/types";
import { VideoSubtitleOverlay } from "./VideoSubtitleOverlay";
import { DEFAULT_WATCH_PORTABLE_PREFS } from "./watchPreferences";

const SAMPLE_ANNOTATIONS: SubtitleTokenAnnotation[] = [
  {
    startUtf16: 0,
    endUtf16: 2,
    surface: "冒険",
    headword: "冒険",
    reading: "ぼうけん",
    pos: "名詞",
    kind: "lapsed_anki",
    lookupCount: 4,
    occurrenceCount: 12,
    inAnki: true,
    lapses: 3,
    intervalDays: 2,
    queue: 2,
  },
  {
    startUtf16: 3,
    endUtf16: 6,
    surface: "終わり",
    headword: "終わり",
    reading: "おわり",
    pos: "名詞",
    kind: "lookup_leech",
    lookupCount: 5,
    occurrenceCount: 8,
    inAnki: false,
    lapses: 0,
    intervalDays: 0,
    queue: null,
  },
];

describe("VideoSubtitleOverlay", () => {
  it("renders primary and secondary subtitles with default blur obscure on secondary and reveals on hover, pause, or lookup", () => {
    const { getByTestId, rerender } = render(
      <VideoSubtitleOverlay
        primaryText="冒険の終わり"
        secondaryText="The end of the adventure"
        isPlaying={true}
        lookupOpen={false}
        oscVisible={false}
        prefs={DEFAULT_WATCH_PORTABLE_PREFS}
      />,
    );

    const primary = getByTestId("video-subtitle-primary");
    const secondary = getByTestId("video-subtitle-secondary");

    expect(primary.getAttribute("data-subtitle-overlay")).toBe("true");
    expect(secondary.getAttribute("data-subtitle-overlay")).toBe("true");
    expect(primary.getAttribute("data-revealed")).toBe("true");
    expect(secondary.getAttribute("data-revealed")).toBe("false");
    expect(secondary.style.filter).toContain("blur");

    // Hover reveals blurred secondary subtitle
    fireEvent.mouseEnter(secondary);
    expect(secondary.getAttribute("data-revealed")).toBe("true");
    expect(secondary.style.filter).toBe("");
    fireEvent.mouseLeave(secondary);
    expect(secondary.getAttribute("data-revealed")).toBe("false");

    // Pausing reveals obscured secondary subtitle when revealOnInteraction is true
    rerender(
      <VideoSubtitleOverlay
        primaryText="冒険の終わり"
        secondaryText="The end of the adventure"
        isPlaying={false}
        lookupOpen={false}
        oscVisible={true}
        prefs={DEFAULT_WATCH_PORTABLE_PREFS}
      />,
    );
    expect(getByTestId("video-subtitle-secondary").getAttribute("data-revealed")).toBe(
      "true",
    );

    // Lookup open also reveals while playing
    rerender(
      <VideoSubtitleOverlay
        primaryText="冒険の終わり"
        secondaryText="The end of the adventure"
        isPlaying={true}
        lookupOpen={true}
        oscVisible={true}
        prefs={DEFAULT_WATCH_PORTABLE_PREFS}
      />,
    );
    expect(getByTestId("video-subtitle-secondary").getAttribute("data-revealed")).toBe(
      "true",
    );
  });

  it("applies OSC bottom clearance plus subBottomOffsetPx and supports above_primary secondary anchor", () => {
    const { getByTestId, rerender } = render(
      <VideoSubtitleOverlay
        primaryText="テスト字幕"
        secondaryText="Test subtitle"
        isPlaying={true}
        lookupOpen={false}
        oscVisible={false}
        prefs={{
          ...DEFAULT_WATCH_PORTABLE_PREFS,
          subBottomOffsetPx: 16,
          secondaryAnchor: "above_primary",
        }}
      />,
    );

    const bottomStack = getByTestId("video-subtitle-bottom-stack");
    expect(bottomStack.style.bottom).toBe("40px"); // 24 + 16
    expect(bottomStack.contains(getByTestId("video-subtitle-secondary"))).toBe(
      true,
    );

    rerender(
      <VideoSubtitleOverlay
        primaryText="テスト字幕"
        secondaryText="Test subtitle"
        isPlaying={true}
        lookupOpen={false}
        oscVisible={true}
        prefs={{
          ...DEFAULT_WATCH_PORTABLE_PREFS,
          subBottomOffsetPx: 16,
          secondaryAnchor: "above_primary",
        }}
      />,
    );
    expect(getByTestId("video-subtitle-bottom-stack").style.bottom).toBe("108px"); // 92 + 16
  });

  it("renders lindera semantic token underlines and invokes onTokenClick when enabled", () => {
    const onTokenClick = vi.fn();
    const { container, rerender } = render(
      <VideoSubtitleOverlay
        primaryText="冒険の終わり"
        primaryAnnotations={SAMPLE_ANNOTATIONS}
        secondaryText={null}
        isPlaying={true}
        lookupOpen={false}
        oscVisible={false}
        prefs={{ ...DEFAULT_WATCH_PORTABLE_PREFS, showOverlayTokenHints: true }}
        onTokenClick={onTokenClick}
      />,
    );

    const lapsedSpan = container.querySelector(
      '[data-annotation-kind="lapsed_anki"]',
    );
    const leechSpan = container.querySelector(
      '[data-annotation-kind="lookup_leech"]',
    );
    expect(lapsedSpan?.textContent).toBe("冒険");
    expect(leechSpan?.textContent).toBe("終わり");

    fireEvent.click(lapsedSpan!);
    expect(onTokenClick).toHaveBeenCalledWith(SAMPLE_ANNOTATIONS[0]);

    // Disabling showOverlayTokenHints hides underline spans
    rerender(
      <VideoSubtitleOverlay
        primaryText="冒険の終わり"
        primaryAnnotations={SAMPLE_ANNOTATIONS}
        secondaryText={null}
        isPlaying={true}
        lookupOpen={false}
        oscVisible={false}
        prefs={{ ...DEFAULT_WATCH_PORTABLE_PREFS, showOverlayTokenHints: false }}
        onTokenClick={onTokenClick}
      />,
    );
    expect(container.querySelector("[data-annotation-kind]")).toBeNull();
  });

  it("omits hidden subtitles completely when revealOnInteraction is false", () => {
    const { queryByTestId } = render(
      <VideoSubtitleOverlay
        primaryText="秘密の台詞"
        secondaryText="Hidden translation"
        isPlaying={true}
        lookupOpen={false}
        oscVisible={false}
        prefs={{
          ...DEFAULT_WATCH_PORTABLE_PREFS,
          primaryObscure: "hide",
          secondaryObscure: "hide",
          revealOnInteraction: false,
        }}
      />,
    );

    expect(queryByTestId("video-subtitle-primary")).toBeNull();
    expect(queryByTestId("video-subtitle-secondary")).toBeNull();
  });
});
