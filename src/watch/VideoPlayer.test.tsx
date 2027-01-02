import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type {
  AppServices,
  NativeVideoState,
  Unit,
} from "../services/types";
import { VideoPlayer } from "./VideoPlayer";

const SAMPLE_UNIT: Unit = {
  uid: "unit-ep-1",
  workUid: "work-frieren",
  unitKind: "episode",
  sortIndex: 0,
  numberLabel: "Ep. 1",
  title: "冒険の終わり",
  characterCount: 0,
  pageCount: 0,
  durationSeconds: 1440,
  coverBlobSha256: null,
  trackingStatus: "Ongoing",
  mediaAssetUri: "/anime/frieren_01.mkv",
  mediaAssetSha256: null,
  readerProgressJson: "{}",
  createdAt: 1,
  updatedAt: 1,
  updatedByDeviceId: "dev-test",
};

function makeLibmpvState(overrides: Partial<NativeVideoState> = {}): NativeVideoState {
  return {
    unitUid: SAMPLE_UNIT.uid,
    sourceUri: "/anime/frieren_01.mkv",
    isTorrentStream: false,
    mounted: true,
    loaded: true,
    timePos: 5,
    duration: 1440,
    paused: false,
    eofReached: false,
    pausedForCache: false,
    bufferingPercent: 0,
    speed: 1,
    volume: 100,
    muted: false,
    audioTrackId: 1,
    subtitleTrackId: null,
    liveSubText: null,
    tracks: [
      {
        id: 1,
        trackType: "audio",
        title: "Japanese",
        lang: "jpn",
        codec: "aac",
        external: false,
        selected: true,
        isBitmap: false,
      },
      {
        id: 2,
        trackType: "audio",
        title: "Commentary",
        lang: "jpn",
        codec: "aac",
        external: false,
        selected: false,
        isBitmap: false,
      },
      {
        id: 1,
        trackType: "sub",
        title: "Japanese ASS",
        lang: "jpn",
        codec: "ass",
        external: false,
        selected: false,
        isBitmap: false,
      },
      {
        id: 2,
        trackType: "sub",
        title: "PGS",
        lang: "jpn",
        codec: "hdmv_pgs_subtitle",
        external: false,
        selected: false,
        isBitmap: true,
      },
    ],
    error: null,
    ...overrides,
  };
}

afterEach(() => {
  document.documentElement.removeAttribute("data-native-video-active");
  window.localStorage.clear();
  vi.useRealTimers();
});

describe("VideoPlayer (libmpv native underlay & HTML5 fallback)", () => {
  it("falls back to HTML5 <video> when libmpv is unavailable", async () => {
    const services: AppServices = {
      ...createMockServices(),
      resolveUnitVideoStream: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        streamUrl: "https://example.invalid/frieren_01.mp4",
        isExternal: true,
      }),
    };
    const { container } = render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("video-backend-badge").textContent).toBe("HTML5");
    });
    expect(document.documentElement.getAttribute("data-native-video-active")).toBeNull();
    expect(container.querySelector("video")).not.toBeNull();
  });

  it("mounts libmpv underlay, auto-extracts Japanese MKV subs, switches audio/subs, captures frames, and cleans up", async () => {
    let listener: ((s: NativeVideoState) => void) | null = null;
    const base = createMockServices();
    const state = makeLibmpvState({
      tracks: [
        {
          id: 1,
          trackType: "audio",
          title: "Japanese",
          lang: "jpn",
          codec: "aac",
          external: false,
          selected: true,
          isBitmap: false,
        },
        {
          id: 2,
          trackType: "audio",
          title: "Commentary",
          lang: "jpn",
          codec: "aac",
          external: false,
          selected: false,
          isBitmap: false,
        },
        {
          id: 5,
          trackType: "sub",
          title: "Japanese ASS",
          lang: "jpn",
          codec: "ass",
          external: false,
          selected: false,
          isBitmap: false,
        },
        {
          id: 7,
          trackType: "sub",
          title: "PGS",
          lang: "jpn",
          codec: "hdmv_pgs_subtitle",
          external: false,
          selected: false,
          isBitmap: true,
        },
      ],
    });
    const nativeVideoMount = vi.fn().mockResolvedValue(state);
    const nativeVideoCommand = vi.fn().mockResolvedValue(state);
    const nativeVideoUnmount = vi.fn().mockResolvedValue(undefined);
    const extractEmbeddedUnitSubtitle = vi.fn().mockResolvedValue({
      unitUid: SAMPLE_UNIT.uid,
      subtitleAssetUri: null,
      fileName: "Japanese ASS.ass",
      format: "ass",
      source: "embedded",
      cues: [{ index: 0, startSeconds: 0, endSeconds: 10, text: "旅の始まり" }],
    });
    const captureNativeVideoFrame = vi
      .fn()
      .mockResolvedValue("data:image/webp;base64,UklGRh4=");
    const onSavePlayback = vi.fn();

    const services: AppServices = {
      ...base,
      getUnitSubtitles: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        subtitleAssetUri: null,
        fileName: null,
        format: null,
        cues: [],
      }),
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount,
      nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
      nativeVideoLoad: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        sourceUri: "/anime/frieren_01.mkv",
        isTorrentStream: false,
        state,
      }),
      nativeVideoCommand,
      nativeVideoUnmount,
      subscribeNativeVideoState: vi.fn().mockImplementation(async (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
      extractEmbeddedUnitSubtitle,
      captureNativeVideoFrame,
    };

    const { container, rerender, unmount } = render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        initialPlayback={{
          positionSeconds: 5,
          durationSeconds: 1440,
          playbackRate: 1,
          subtitleTrack: null,
          audioTrack: "Japanese",
          subtitleOffsetSeconds: 0,
          subtitleAssetUri: null,
        }}
        onSavePlayback={onSavePlayback}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("video-backend-badge").textContent).toBe("libmpv");
    });
    expect(document.documentElement.getAttribute("data-native-video-active")).toBe("true");
    expect(container.querySelector("video")).toBeNull();

    // Auto-extracts the Japanese embedded ASS track using its 0-based embedded index (0, not trackId-1=4)
    await waitFor(() => {
      expect(extractEmbeddedUnitSubtitle).toHaveBeenCalledWith(SAMPLE_UNIT.uid, 0);
    });
    await waitFor(() => {
      expect(screen.getAllByText("旅の始まり").length).toBeGreaterThan(0);
    });

    // Updating initialPlayback reference (like ReaderShell saving progress) must NOT remount libmpv
    rerender(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        initialPlayback={{
          positionSeconds: 42,
          durationSeconds: 1440,
          playbackRate: 1,
          subtitleTrack: "Japanese ASS.ass",
          audioTrack: "Commentary",
          subtitleOffsetSeconds: 0,
          subtitleAssetUri: null,
        }}
        onSavePlayback={onSavePlayback}
        onClose={vi.fn()}
      />,
    );
    expect(nativeVideoMount).toHaveBeenCalledTimes(1);
    expect(nativeVideoUnmount).not.toHaveBeenCalled();

    // Switch audio track
    fireEvent.change(screen.getByLabelText("Audio track"), {
      target: { value: "2" },
    });
    expect(nativeVideoCommand).toHaveBeenCalledWith({
      type: "setAudioTrack",
      trackId: 2,
    });
    expect(onSavePlayback).toHaveBeenCalled();

    // Click subtitle overlay -> captures native WebP frame
    fireEvent.click(screen.getAllByText("旅の始まり")[0]);
    await waitFor(() => {
      expect(captureNativeVideoFrame).toHaveBeenCalledWith(1280);
    });
    fireEvent.click(screen.getByLabelText("Close lookup"));

    // Selecting CC: Off clears extracted subtitles and disables native track
    fireEvent.change(screen.getByLabelText("Subtitle track"), {
      target: { value: "none" },
    });
    expect(nativeVideoCommand).toHaveBeenCalledWith({
      type: "setSubtitleTrack",
      trackId: null,
    });
    await waitFor(() => {
      expect(screen.queryAllByText("旅の始まり")).toHaveLength(0);
    });

    // Selecting bitmap track surfaces a dismissible warning banner without interrupting playback
    fireEvent.change(screen.getByLabelText("Subtitle track"), {
      target: { value: "embedded:7" },
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/bitmap \(PGS\/VobSub\)/i);
    });
    fireEvent.click(screen.getByLabelText("Dismiss subtitle warning"));
    expect(screen.queryByRole("alert")).toBeNull();

    // Emit state update ensures subscription stays live
    expect(listener).not.toBeNull();

    // Unmounting clears cutout attribute and unmounts native underlay
    unmount();
    expect(document.documentElement.getAttribute("data-native-video-active")).toBeNull();
    expect(nativeVideoUnmount).toHaveBeenCalledTimes(1);
  });

  it("defers full MKV extraction during torrent streaming and displays live mpv sub-text", async () => {
    const base = createMockServices();
    const state = makeLibmpvState({
      isTorrentStream: true,
      liveSubText: "十年という歳月は長い。",
    });
    const extractEmbeddedUnitSubtitle = vi.fn();

    const services: AppServices = {
      ...base,
      getUnitSubtitles: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        subtitleAssetUri: null,
        fileName: null,
        format: null,
        cues: [],
      }),
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount: vi.fn().mockResolvedValue(state),
      nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
      nativeVideoLoad: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        sourceUri: "kyaru-torrent://hash/0",
        isTorrentStream: true,
        state,
      }),
      nativeVideoCommand: vi.fn().mockResolvedValue(state),
      nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
      subscribeNativeVideoState: vi.fn().mockResolvedValue(() => {}),
      extractEmbeddedUnitSubtitle,
    };

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("十年という歳月は長い。")).toBeTruthy();
    });
    expect(extractEmbeddedUnitSubtitle).not.toHaveBeenCalled();
  });

  it("falls back to HTML5 at runtime when nativeVideoMount fails", async () => {
    const base = createMockServices();
    const services: AppServices = {
      ...base,
      resolveUnitVideoStream: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        streamUrl: "https://example.invalid/frieren_01.mp4",
        isExternal: true,
      }),
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount: vi.fn().mockRejectedValue(new Error("GLArea init failed")),
      nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
    };

    const { container } = render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("video-backend-badge").textContent).toBe("HTML5");
    });
    expect(document.documentElement.getAttribute("data-native-video-active")).toBeNull();
    expect(container.querySelector("video")).not.toBeNull();
  });

  it("ingests overlapping subtitle cues with mediaPositionMs and retries after transient errors", async () => {
    const listenerRef: { current: ((s: NativeVideoState) => void) | null } = {
      current: null,
    };
    const base = createMockServices();
    const state = makeLibmpvState({ timePos: 6, paused: false, loaded: true });
    const ingestReadingEvents = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient db busy"))
      .mockImplementation(async () => base.getLiveStats());

    const services: AppServices = {
      ...base,
      ingestReadingEvents,
      getUnitSubtitles: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        subtitleAssetUri: "sub://ep1.ass",
        fileName: "ep1.ass",
        format: "ass",
        source: "external",
        cues: [
          { index: 0, startSeconds: 0, endSeconds: 20, text: "第一話 冒険の終わり" },
          { index: 1, startSeconds: 5, endSeconds: 9, text: "勇者ヒンメルの死から数十年。" },
        ],
      }),
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount: vi.fn().mockResolvedValue(state),
      nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
      nativeVideoLoad: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        sourceUri: "/anime/frieren_01.mkv",
        isTorrentStream: false,
        state,
      }),
      nativeVideoCommand: vi.fn().mockResolvedValue(state),
      nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
      subscribeNativeVideoState: vi.fn().mockImplementation(async (cb) => {
        listenerRef.current = cb;
        return () => {
          listenerRef.current = null;
        };
      }),
    };

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // First attempt fails transiently and must include BOTH overlapping cues
    await waitFor(() => {
      expect(ingestReadingEvents).toHaveBeenCalledTimes(1);
    });
    expect(ingestReadingEvents.mock.calls[0][0]).toEqual([
      {
        workUid: "work-frieren",
        unitUid: SAMPLE_UNIT.uid,
        category: "Watching",
        subcategory: "Anime",
        rawText: "第一話 冒険の終わり",
        mediaPositionMs: 0,
        source: "kyaru:video",
        externalLineId: `${SAMPLE_UNIT.uid}:cue:0`,
      },
      {
        workUid: "work-frieren",
        unitUid: SAMPLE_UNIT.uid,
        category: "Watching",
        subcategory: "Anime",
        rawText: "勇者ヒンメルの死から数十年。",
        mediaPositionMs: 5000,
        source: "kyaru:video",
        externalLineId: `${SAMPLE_UNIT.uid}:cue:1`,
      },
    ]);

    // Next playback tick retries the failed batch because seenCuesRef was not poisoned
    listenerRef.current?.({ ...state, timePos: 6.5 });
    await waitFor(() => {
      expect(ingestReadingEvents).toHaveBeenCalledTimes(2);
    });

    // Subsequent tick at the same cues must NOT duplicate once succeeded
    listenerRef.current?.({ ...state, timePos: 7.0 });
    await new Promise((r) => setTimeout(r, 25));
    expect(ingestReadingEvents).toHaveBeenCalledTimes(2);
  });

  it("auto-selects Japanese subtitle track and ingests liveSubText during torrent streaming", async () => {
    const base = createMockServices();
    const state = makeLibmpvState({
      isTorrentStream: true,
      loaded: true,
      paused: false,
      timePos: 12.5,
      liveSubStart: 12.2,
      liveSubText: "十年という歳月は長い。",
    });
    const nativeVideoCommand = vi.fn().mockResolvedValue(state);
    const ingestReadingEvents = vi
      .fn()
      .mockImplementation(async () => base.getLiveStats());
    const extractEmbeddedUnitSubtitle = vi.fn();

    const services: AppServices = {
      ...base,
      ingestReadingEvents,
      getUnitSubtitles: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        subtitleAssetUri: null,
        fileName: null,
        format: null,
        cues: [],
      }),
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount: vi.fn().mockResolvedValue(state),
      nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
      nativeVideoLoad: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        sourceUri: "kyaru-torrent://hash/0",
        isTorrentStream: true,
        state,
      }),
      nativeVideoCommand,
      nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
      subscribeNativeVideoState: vi.fn().mockResolvedValue(() => {}),
      extractEmbeddedUnitSubtitle,
    };

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(nativeVideoCommand).toHaveBeenCalledWith({
        type: "setSubtitleTrack",
        trackId: 1,
      });
    });
    expect(extractEmbeddedUnitSubtitle).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(ingestReadingEvents).toHaveBeenCalledWith([
        {
          workUid: "work-frieren",
          unitUid: SAMPLE_UNIT.uid,
          category: "Watching",
          subcategory: "Anime",
          rawText: "十年という歳月は長い。",
          mediaPositionMs: 12200,
          source: "kyaru:video",
          externalLineId: `${SAMPLE_UNIT.uid}:live:十年という歳月は長い。`,
        },
      ]);
    });
  });

  it("hides both the top bar and bottom OSC in fullscreen (even when paused) and syncs with OS fullscreen", async () => {
    const base = createMockServices();
    const state = makeLibmpvState({ paused: true });
    let osFullscreen = false;
    const isWindowFullscreen = vi.fn().mockImplementation(async () => osFullscreen);
    const setWindowFullscreen = vi
      .fn()
      .mockImplementation(async (next: boolean) => {
        osFullscreen = next;
        return next;
      });

    const services: AppServices = {
      ...base,
      isWindowFullscreen,
      setWindowFullscreen,
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount: vi.fn().mockResolvedValue(state),
      nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
      nativeVideoLoad: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        sourceUri: "/anime/frieren_01.mkv",
        isTorrentStream: false,
        state,
      }),
      nativeVideoCommand: vi.fn().mockResolvedValue(state),
      nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
      subscribeNativeVideoState: vi.fn().mockResolvedValue(() => {}),
    };

    const { container, unmount } = render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const playerRoot = container.firstElementChild as HTMLElement;
    vi.spyOn(playerRoot, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      right: 1920,
      bottom: 1080,
      width: 1920,
      height: 1080,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const fsBtn = await screen.findByTestId("video-fullscreen-btn");
    expect(fsBtn.getAttribute("aria-label")).toBe("Fullscreen");
    expect(screen.getByTestId("video-player-osc").getAttribute("data-osc-visible")).toBe("true");

    // Click OSC fullscreen button to enter fullscreen — both top bar and bottom OSC hide immediately even while paused
    fireEvent.click(fsBtn);
    await waitFor(() => {
      expect(setWindowFullscreen).toHaveBeenLastCalledWith(true);
      expect(fsBtn.getAttribute("aria-label")).toBe("Exit fullscreen");
    });

    const osc = screen.getByTestId("video-player-osc");
    const topbar = screen.getByTestId("video-player-topbar");
    expect(osc.className).toContain("absolute");
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(osc.className).toContain("invisible");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");

    // Wait past the 300ms post-enter grace window
    await new Promise((r) => setTimeout(r, 320));

    // Moving the mouse in the middle of the screen keeps bars hidden
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 540 });
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");

    // Moving the mouse to the bottom edge reveals the bars
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 1040 });
    expect(osc.getAttribute("data-osc-visible")).toBe("true");
    expect(topbar.getAttribute("data-osc-visible")).toBe("true");

    // Moving back to the middle hides them again
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 540 });
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");

    // Moving the mouse to the very top edge reveals the bars
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 20 });
    expect(osc.getAttribute("data-osc-visible")).toBe("true");
    expect(topbar.getAttribute("data-osc-visible")).toBe("true");

    // Pressing Escape exits fullscreen and restores OSC visibility
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(setWindowFullscreen).toHaveBeenLastCalledWith(false);
      expect(fsBtn.getAttribute("aria-label")).toBe("Fullscreen");
      expect(screen.getByTestId("video-player-osc").getAttribute("data-osc-visible")).toBe("true");
    });

    // Pressing 'f' enters fullscreen again, hides OSC, and unmounting exits fullscreen
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() => {
      expect(setWindowFullscreen).toHaveBeenLastCalledWith(true);
      expect(screen.getByTestId("video-player-osc").getAttribute("data-osc-visible")).toBe("false");
    });

    unmount();
    expect(setWindowFullscreen).toHaveBeenLastCalledWith(false);
  });
});

describe("VideoPlayer Watch Tier 1 study controls", () => {
  const NEXT_UNIT: Unit = {
    ...SAMPLE_UNIT,
    uid: "unit-ep-2",
    sortIndex: 1,
    numberLabel: "Ep. 2",
    title: "別に魔法じゃなくたって…",
  };

  function makeLibmpvHarness(overrides?: {
    state?: Partial<NativeVideoState>;
    primaryCues?: Array<{ index: number; startSeconds: number; endSeconds: number; text: string }>;
    secondaryCues?: Array<{ index: number; startSeconds: number; endSeconds: number; text: string }>;
  }) {
    const base = createMockServices();
    let currentState = makeLibmpvState({
      timePos: 2.0,
      duration: 120,
      paused: false,
      loaded: true,
      videoEnabled: true,
      ...overrides?.state,
    });
    let listener: ((s: NativeVideoState) => void) | null = null;
    const nativeVideoCommand = vi.fn().mockImplementation(async (cmd) => {
      if (cmd.type === "pause") {
        currentState = { ...currentState, paused: true };
      } else if (cmd.type === "play") {
        currentState = { ...currentState, paused: false };
      } else if (cmd.type === "togglePause") {
        currentState = { ...currentState, paused: !currentState.paused };
      } else if (cmd.type === "setVolume") {
        currentState = { ...currentState, volume: cmd.volume };
      } else if (cmd.type === "setMute") {
        currentState = { ...currentState, muted: cmd.muted };
      } else if (cmd.type === "setSpeed") {
        currentState = { ...currentState, speed: cmd.speed };
      } else if (cmd.type === "setVideoEnabled") {
        currentState = { ...currentState, videoEnabled: cmd.enabled };
      } else if (cmd.type === "seek") {
        currentState = { ...currentState, timePos: cmd.seconds, eofReached: false };
      }
      listener?.(currentState);
      return currentState;
    });

    const primaryCues = overrides?.primaryCues ?? [
      { index: 0, startSeconds: 1.0, endSeconds: 4.0, text: "旅の始まり" },
      { index: 1, startSeconds: 8.0, endSeconds: 11.0, text: "魔王を倒した" },
    ];
    const secondaryCues = overrides?.secondaryCues ?? [];

    const services: AppServices = {
      ...base,
      getUnitSubtitles: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        subtitleAssetUri: "managed://primary.srt",
        fileName: "ep1.ja.srt",
        format: "srt",
        source: "external",
        cues: primaryCues,
      }),
      loadUnitSecondarySubtitles: vi.fn().mockResolvedValue(
        secondaryCues.length > 0
          ? {
              unitUid: SAMPLE_UNIT.uid,
              subtitleAssetUri: "managed://secondary.srt",
              fileName: "ep1.en.srt",
              format: "srt",
              source: "external",
              cues: secondaryCues,
            }
          : null,
      ),
      getVideoBackendCapabilities: vi.fn().mockResolvedValue({
        activeBackend: "libmpv",
        libmpvAvailable: true,
        libmpvVersion: "2.3",
        loadedPath: "/usr/lib/libmpv.so.2",
        surfaceBackend: "gtk-glarea",
        fallbackReason: null,
      }),
      nativeVideoMount: vi.fn().mockResolvedValue(currentState),
      nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
      nativeVideoLoad: vi.fn().mockResolvedValue({
        unitUid: SAMPLE_UNIT.uid,
        sourceUri: "/anime/frieren_01.mkv",
        isTorrentStream: false,
        state: currentState,
      }),
      nativeVideoCommand,
      nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
      subscribeNativeVideoState: vi.fn().mockImplementation(async (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
    };

    const emit = (patch: Partial<NativeVideoState>) => {
      currentState = { ...currentState, ...patch };
      act(() => {
        listener?.(currentState);
      });
    };

    return { services, nativeVideoCommand, emit };
  }

  it("pauses on lookup and resumes on close via PlaybackHoldSet, but does not auto-resume after manual pause", async () => {
    const { services, nativeVideoCommand } = makeLibmpvHarness();

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const primaryPill = await screen.findByTestId("video-subtitle-primary");
    expect(primaryPill.textContent).toContain("旅の始まり");

    // 1. Clicking subtitle pauses playback; closing lookup resumes playback
    fireEvent.click(primaryPill);
    await waitFor(() => {
      expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "pause" });
    });

    nativeVideoCommand.mockClear();
    fireEvent.click(screen.getByLabelText("Close lookup"));
    await waitFor(() => {
      expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "play" });
    });

    // 2. Open lookup again, then manually toggle Space -> closing lookup must NOT auto-resume
    nativeVideoCommand.mockClear();
    fireEvent.click(screen.getByTestId("video-subtitle-primary"));
    await waitFor(() => {
      expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "pause" });
    });

    fireEvent.keyDown(window, { key: " " });
    nativeVideoCommand.mockClear();
    fireEvent.click(screen.getByLabelText("Close lookup"));
    expect(nativeVideoCommand).not.toHaveBeenCalledWith({ type: "play" });
  });

  it("renders dual subtitles with secondary default blur obscure and cycles B / Shift+B modes", async () => {
    const { services } = makeLibmpvHarness({
      secondaryCues: [
        { index: 0, startSeconds: 1.0, endSeconds: 4.0, text: "The start of a journey" },
      ],
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const primary = await screen.findByTestId("video-subtitle-primary");
    const secondary = await screen.findByTestId("video-subtitle-secondary");

    expect(primary.getAttribute("data-obscure-mode")).toBe("none");
    expect(secondary.getAttribute("data-obscure-mode")).toBe("blur");
    expect(secondary.textContent).toContain("The start of a journey");

    // B cycles primary: none -> blur -> hide
    fireEvent.keyDown(window, { key: "b" });
    expect(screen.getByTestId("video-subtitle-primary").getAttribute("data-obscure-mode")).toBe("blur");
    fireEvent.keyDown(window, { key: "b" });
    expect(screen.getByTestId("video-subtitle-primary").getAttribute("data-obscure-mode")).toBe("hide");

    // Shift+B cycles secondary: blur -> hide -> none
    fireEvent.keyDown(window, { key: "B", shiftKey: true });
    expect(screen.getByTestId("video-subtitle-secondary").getAttribute("data-obscure-mode")).toBe("hide");
    fireEvent.keyDown(window, { key: "B", shiftKey: true });
    expect(screen.getByTestId("video-subtitle-secondary").getAttribute("data-obscure-mode")).toBe("none");
  });

  it("auto-pauses at cue end (P), advances cleanly after manual resume, and snaps offset via Align-to-Cue", async () => {
    const { services, nativeVideoCommand, emit } = makeLibmpvHarness({
      state: { timePos: 2.0, paused: false },
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId("video-subtitle-primary");

    // Enable auto-pause at cue end via P hotkey
    fireEvent.keyDown(window, { key: "p" });
    emit({ timePos: 2.5, paused: false });
    nativeVideoCommand.mockClear();

    // Reaching cue 0 end (4.0 - 0.04 = 3.96) triggers pause
    emit({ timePos: 3.97, paused: false });
    await waitFor(() => {
      expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "pause" });
    });

    // User manually resumes -> next tick right past cue 0 end does NOT immediately re-pause
    nativeVideoCommand.mockClear();
    fireEvent.keyDown(window, { key: " " });
    emit({ timePos: 4.05, paused: false });
    expect(nativeVideoCommand).not.toHaveBeenCalledWith({ type: "pause" });

    // Open Subtitles panel and test Align Next Cue at t=5.0 (next cue starts at 8.0 -> +3000ms)
    emit({ timePos: 5.0, paused: true });
    fireEvent.click(screen.getByRole("button", { name: /^Subtitles$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Align Next Cue/i }));

    await waitFor(() => {
      expect(screen.getByTestId("primary-sub-offset-readout").textContent).toBe("+3000 ms");
      expect(screen.getByTestId("video-subtitle-primary").textContent).toContain("魔王を倒した");
    });
  });

  it("controls volume/mute slider, [ / ] speed hotkeys, and Shift+L 3x finite cue loop countdown", async () => {
    const { services, nativeVideoCommand, emit } = makeLibmpvHarness({
      state: { timePos: 2.0, paused: false, volume: 100, muted: false, speed: 1 },
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId("video-subtitle-primary");

    // Volume slider updates readout and sends setVolume
    const volSlider = screen.getByLabelText("Volume") as HTMLInputElement;
    fireEvent.change(volSlider, { target: { value: "125" } });
    expect(screen.getByTestId("volume-readout").textContent).toBe("125%");
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "setVolume", volume: 125 });

    // M hotkey toggles mute
    fireEvent.keyDown(window, { key: "m" });
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "setMute", muted: true });
    expect(screen.getByTestId("volume-readout").textContent).toBe("0%");

    // ] and [ hotkeys adjust playback speed ±0.1×
    fireEvent.keyDown(window, { key: "]" });
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "setSpeed", speed: 1.1 });
    fireEvent.keyDown(window, { key: "[" });
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "setSpeed", speed: 1 });

    // Shift+L starts 3× finite cue loop and counts down to auto-clear
    fireEvent.keyDown(window, { key: "L", shiftKey: true });
    expect(screen.getAllByText("Loop 3×").length).toBeGreaterThan(0);

    emit({ timePos: 4.05, paused: false });
    await waitFor(() => {
      expect(screen.getAllByText("Loop 2×").length).toBeGreaterThan(0);
    });
    emit({ timePos: 4.05, paused: false });
    await waitFor(() => {
      expect(screen.getAllByText("Loop 1×").length).toBeGreaterThan(0);
    });
    emit({ timePos: 4.05, paused: false });
    await waitFor(() => {
      expect(screen.queryByText(/Loop \d×/)).toBeNull();
    });
  });

  it("shows Up Next 5s auto-play countdown on natural episode end with Cancel and Play Now", async () => {
    const { services, emit } = makeLibmpvHarness({
      state: { timePos: 118, duration: 120, paused: false, eofReached: false },
    });
    const onSelectUnit = vi.fn();

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        nextUnit={NEXT_UNIT}
        onSelectUnit={onSelectUnit}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("video-backend-badge").textContent).toBe("libmpv");
    });

    // Natural episode end triggers 5s Up Next card
    emit({ timePos: 120, eofReached: true, paused: true });
    expect(await screen.findByTestId("up-next-card")).toBeTruthy();
    expect(screen.getByTestId("up-next-countdown").textContent).toBe("5s");

    // Cancel dismisses without advancing
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    expect(screen.queryByTestId("up-next-card")).toBeNull();
    expect(onSelectUnit).not.toHaveBeenCalled();

    // Seek back then hit end again -> Play Now advances immediately
    emit({ timePos: 100, eofReached: false, paused: false });
    emit({ timePos: 120, eofReached: true, paused: true });
    await screen.findByTestId("up-next-card");

    fireEvent.click(screen.getByRole("button", { name: /Play Now/i }));
    expect(onSelectUnit).toHaveBeenCalledWith(NEXT_UNIT.uid);
  });

  it("toggles Audio-Only mode with setVideoEnabled(false) and keeps subtitles visible", async () => {
    const { services, nativeVideoCommand } = makeLibmpvHarness();

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId("video-subtitle-primary");

    const audioBtn = screen.getByRole("button", { name: /Audio-only mode/i });
    fireEvent.click(audioBtn);

    expect(nativeVideoCommand).toHaveBeenCalledWith({
      type: "setVideoEnabled",
      enabled: false,
    });
    expect(screen.getByTestId("audio-only-stage")).toBeTruthy();
    expect(screen.getByTestId("video-subtitle-primary").textContent).toContain("旅の始まり");
  });

  it("attaches a Jimaku subtitle to the Secondary slot without replacing primary subtitles", async () => {
    const { services } = makeLibmpvHarness();
    await services.saveJimakuConfig({ apiKey: "jmk_secondary_test_1234" });
    const downloadSpy = vi.spyOn(services, "downloadJimakuSubtitle");

    const onOpenAnkiSettings = vi.fn();

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="Frieren"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={{ ...SAMPLE_UNIT, numberLabel: "S01E04" }}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
        onOpenAnkiSettings={onOpenAnkiSettings}
      />,
    );

    await screen.findByTestId("video-subtitle-primary");

    // Open Subtitles panel and launch Jimaku modal targeting Primary, then switch to Secondary
    fireEvent.click(screen.getByRole("button", { name: /^Subtitles$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Search Jimaku$/i }));

    await screen.findByText("葬送のフリーレン");
    fireEvent.click(screen.getByRole("button", { name: /^Secondary$/i }));
    fireEvent.click(screen.getByText("葬送のフリーレン"));

    await screen.findByText("Episode_04_WEBRip.ja.ass");
    fireEvent.click(screen.getByRole("button", { name: /^Attach$/i }));

    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          unitUid: SAMPLE_UNIT.uid,
          slot: "secondary",
        }),
      );
    });

    // Primary subtitle remains intact while secondary subtitle is attached
    expect(screen.getByTestId("video-subtitle-primary").textContent).toContain("旅の始まり");
    expect(screen.getAllByText(/Episode_04_WEBRip\.ja\.ass/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Clear Secondary/i })).toBeTruthy();

    // Clicking Anki & Mining Settings… delegates to canonical Settings -> Anki callback
    fireEvent.click(
      screen.getByRole("button", { name: /Anki & Mining Settings/i }),
    );
    expect(onOpenAnkiSettings).toHaveBeenCalledTimes(1);
  });

  it("unmutes automatically when dragging the volume slider above 0 while muted", async () => {
    const { services, nativeVideoCommand } = makeLibmpvHarness({
      state: { timePos: 2.0, paused: false, volume: 80, muted: false },
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId("video-subtitle-primary");

    // Mute via M hotkey -> readout shows 0%
    fireEvent.keyDown(window, { key: "m" });
    expect(screen.getByTestId("volume-readout").textContent).toBe("0%");
    nativeVideoCommand.mockClear();

    // Dragging volume slider to 65 while muted sets volume AND unmutes
    const volSlider = screen.getByLabelText("Volume") as HTMLInputElement;
    fireEvent.change(volSlider, { target: { value: "65" } });
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "setVolume", volume: 65 });
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "setMute", muted: false });
    expect(screen.getByTestId("volume-readout").textContent).toBe("65%");
  });

  it("aligns lindera token underline UTF-16 offsets across overlapping trimmed primary cues", async () => {
    const { services } = makeLibmpvHarness({
      state: { timePos: 2.0, paused: true },
      primaryCues: [
        { index: 0, startSeconds: 0.0, endSeconds: 10.0, text: "  第一話  " },
        { index: 1, startSeconds: 1.0, endSeconds: 5.0, text: " 冒険の終わり" },
      ],
    });
    vi.spyOn(services, "annotateSubtitleCues").mockResolvedValue({
      cues: [
        {
          index: 0,
          tokens: [
            {
              startUtf16: 2,
              endUtf16: 5,
              surface: "第一話",
              headword: "第一話",
              reading: "だいいちわ",
              pos: "名詞",
              kind: "i1_target",
              lookupCount: 1,
              occurrenceCount: 1,
              inAnki: false,
              lapses: 0,
              intervalDays: 0,
              queue: null,
            },
          ],
        },
        {
          index: 1,
          tokens: [
            {
              startUtf16: 1,
              endUtf16: 3,
              surface: "冒険",
              headword: "冒険",
              reading: "ぼうけん",
              pos: "名詞",
              kind: "lapsed_anki",
              lookupCount: 2,
              occurrenceCount: 5,
              inAnki: true,
              lapses: 2,
              intervalDays: 3,
              queue: 2,
            },
          ],
        },
      ],
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const primary = await screen.findByTestId("video-subtitle-primary");
    await waitFor(() => {
      const spans = primary.querySelectorAll("[data-annotation-kind]");
      expect(spans).toHaveLength(2);
      expect(spans[0].textContent).toBe("第一話");
      expect(spans[0].getAttribute("data-annotation-kind")).toBe("i1_target");
      expect(spans[1].textContent).toBe("冒険");
      expect(spans[1].getAttribute("data-annotation-kind")).toBe("lapsed_anki");
    });
  });

  it("suppresses synthetic click and dblclick right after touch pointer events on stage", async () => {
    const { services, nativeVideoCommand } = makeLibmpvHarness();
    const setWindowFullscreen = vi.spyOn(services, "setWindowFullscreen");

    const { container } = render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId("video-subtitle-primary");
    const stage = container.querySelector(
      "[data-native-video-cutout='true'] [data-native-video-cutout='true'] [data-native-video-cutout='true']",
    ) as HTMLElement;
    expect(stage).toBeTruthy();

    nativeVideoCommand.mockClear();
    setWindowFullscreen.mockClear();

    // Simulate a touch tap followed immediately by browser-synthesized click & dblclick
    fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 150 });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 150 });
    fireEvent.click(stage);
    fireEvent.doubleClick(stage);

    expect(nativeVideoCommand).not.toHaveBeenCalledWith({ type: "togglePause" });
    expect(setWindowFullscreen).not.toHaveBeenCalled();
  });

  it("routes MediaSession pause through PlaybackHoldSet so closing lookup does not auto-resume", async () => {
    const handlers = new Map<string, MediaSessionActionHandler | null>();
    const originalMediaSession = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
    Object.defineProperty(navigator, "mediaSession", {
      configurable: true,
      value: {
        metadata: null,
        playbackState: "none",
        setActionHandler: (action: string, handler: MediaSessionActionHandler | null) => {
          handlers.set(action, handler);
        },
        setPositionState: vi.fn(),
      },
    });

    try {
      const { services, nativeVideoCommand } = makeLibmpvHarness();

      render(
        <VideoPlayer
          services={services}
          workUid="work-frieren"
          workTitle="葬送のフリーレン"
          workCategory="Watching"
          workSubcategory="Anime"
          unit={SAMPLE_UNIT}
          onSavePlayback={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      const primaryPill = await screen.findByTestId("video-subtitle-primary");

      // Open lookup while playing -> pauses via hold
      fireEvent.click(primaryPill);
      await waitFor(() => {
        expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "pause" });
      });

      // Hardware headset pause fires MediaSession action -> marks manual toggle on holdSet
      nativeVideoCommand.mockClear();
      act(() => {
        handlers.get("pause")?.({ action: "pause" });
      });

      // Closing lookup must NOT auto-resume
      fireEvent.click(screen.getByLabelText("Close lookup"));
      expect(nativeVideoCommand).not.toHaveBeenCalledWith({ type: "play" });
    } finally {
      if (originalMediaSession) {
        Object.defineProperty(navigator, "mediaSession", originalMediaSession);
      } else {
        delete (navigator as unknown as Record<string, unknown>).mediaSession;
      }
    }
  });

  it("handles player hotkeys when focus is on range sliders or checkboxes, blurs range sliders on pointer release, and still ignores text/number inputs", async () => {
    const { services, nativeVideoCommand } = makeLibmpvHarness({
      state: { timePos: 2.5, paused: false },
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-frieren"
        workTitle="葬送のフリーレン"
        workCategory="Watching"
        workSubcategory="Anime"
        unit={SAMPLE_UNIT}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const primary = await screen.findByTestId("video-subtitle-primary");
    expect(primary.getAttribute("data-obscure-mode")).toBe("none");

    // 1. Focus timeline seekbar (<input type="range">) -> Space, r, and b still execute and prevent default
    const seekSlider = screen.getByTestId("video-seek-slider") as HTMLInputElement;
    seekSlider.focus();
    expect(document.activeElement).toBe(seekSlider);

    nativeVideoCommand.mockClear();
    const spaceOnRange = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      seekSlider.dispatchEvent(spaceOnRange);
    });
    expect(spaceOnRange.defaultPrevented).toBe(true);
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "togglePause" });

    fireEvent.keyDown(seekSlider, { key: "b" });
    expect(
      screen.getByTestId("video-subtitle-primary").getAttribute("data-obscure-mode"),
    ).toBe("blur");

    // Releasing pointer on range slider blurs it cleanly
    fireEvent.pointerUp(seekSlider);
    expect(document.activeElement).not.toBe(seekSlider);

    // 2. Focus "Auto-pause on lookup" (<input type="checkbox">) -> Space toggles play/pause instead of double-actuating checkbox
    const autoPauseCheckbox = screen.getByRole("checkbox", {
      name: /auto-pause on lookup/i,
    }) as HTMLInputElement;
    autoPauseCheckbox.focus();
    expect(document.activeElement).toBe(autoPauseCheckbox);

    nativeVideoCommand.mockClear();
    const spaceOnCheckbox = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      autoPauseCheckbox.dispatchEvent(spaceOnCheckbox);
    });
    expect(spaceOnCheckbox.defaultPrevented).toBe(true);
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "togglePause" });

    // 3. Typing inside Transcript search (<input type="search">) must NOT trigger player hotkeys
    const searchInput = screen.getByLabelText("Search transcript lines") as HTMLInputElement;
    searchInput.focus();
    nativeVideoCommand.mockClear();
    const bInSearch = new KeyboardEvent("keydown", {
      key: "b",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchInput.dispatchEvent(bInSearch);
    });
    expect(bInSearch.defaultPrevented).toBe(false);
    expect(
      screen.getByTestId("video-subtitle-primary").getAttribute("data-obscure-mode"),
    ).toBe("blur");
    expect(nativeVideoCommand).not.toHaveBeenCalled();

    // 4. Entering fullscreen while Subtitles settings strip is open closes it and hides OSC immediately
    fireEvent.click(screen.getByRole("button", { name: /^Subtitles$/i }));
    expect(screen.getByTestId("primary-sub-offset-readout")).toBeTruthy();

    fireEvent.click(screen.getByTestId("video-fullscreen-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("primary-sub-offset-readout")).toBeNull();
      expect(screen.getByTestId("video-player-osc").getAttribute("data-osc-visible")).toBe(
        "false",
      );
    });
  });

  it("exposes YouTube quality selector when availableQualities are returned and reloads at chosen height", async () => {
    const { services, emit, nativeVideoCommand } = makeLibmpvHarness();
    const nativeVideoLoad = vi.spyOn(services, "nativeVideoLoad").mockImplementation(
      async (unitUid, maxHeight) => ({
        unitUid,
        sourceUri: maxHeight
          ? `https://cdn.example/yt-${maxHeight}.mp4`
          : "https://cdn.example/yt-1080.mp4",
        isTorrentStream: false,
        availableQualities: [2160, 1080, 720, 480, 360],
        activeQuality: maxHeight ?? 1080,
        youtubeVideoId: "dQw4w9WgXcQ",
        state: {
          mounted: true,
          loaded: true,
          unitUid,
          sourceUri: maxHeight
            ? `https://cdn.example/yt-${maxHeight}.mp4`
            : "https://cdn.example/yt-1080.mp4",
          isTorrentStream: false,
          paused: false,
          timePos: 42,
          duration: 600,
          speed: 1,
          volume: 100,
          muted: false,
          eofReached: false,
          bufferingPercent: 100,
          pausedForCache: false,
          tracks: [],
          audioTrackId: 1,
          subtitleTrackId: null,
          liveSubText: null,
          error: null,
        },
      }),
    );

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt"
        workTitle="YouTube Test"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={{
          ...SAMPLE_UNIT,
          uid: "unit-yt-1",
          mediaAssetUri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        }}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const qualitySelect = (await screen.findByLabelText("Video quality")) as HTMLSelectElement;
    expect(qualitySelect.value).toBe("auto");
    expect(qualitySelect.textContent).toContain("Auto (1080p)");
    expect(qualitySelect.textContent).toContain("2160p (4K)");
    expect(qualitySelect.textContent).toContain("720p");

    nativeVideoCommand.mockClear();
    fireEvent.change(qualitySelect, { target: { value: "720" } });

    await waitFor(() => {
      expect(nativeVideoLoad).toHaveBeenCalledWith("unit-yt-1", 720);
      expect(qualitySelect.value).toBe("720");
    });

    // When mpv emits loaded for the switched stream, it seeks back to the previous position (42s)
    act(() => {
      emit({
        unitUid: "unit-yt-1",
        loaded: true,
        paused: false,
        timePos: 0,
        duration: 600,
      });
    });
    expect(nativeVideoCommand).toHaveBeenCalledWith({ type: "seek", seconds: 42 });
  });

  it("recovers when libmpv emits a fast loading failed error before nativeVideoLoad resolves and supports manual Retry", async () => {
    const { services, emit } = makeLibmpvHarness();

    let resolveInitialLoad!: (
      val: Awaited<ReturnType<typeof services.nativeVideoLoad>>,
    ) => void;
    const initialLoadPromise = new Promise<
      Awaited<ReturnType<typeof services.nativeVideoLoad>>
    >((resolve) => {
      resolveInitialLoad = resolve;
    });

    let loadCallCount = 0;
    const nativeVideoLoad = vi
      .spyOn(services, "nativeVideoLoad")
      .mockImplementation(async (unitUid, maxHeight) => {
        loadCallCount += 1;
        if (loadCallCount === 1) {
          return initialLoadPromise;
        }
        return {
          unitUid,
          sourceUri: "https://cdn.example/yt-refreshed.mp4",
          isTorrentStream: false,
          isLive: false,
          liveStatus: "not_live",
          youtubeVideoId: "dQw4w9WgXcQ",
          availableQualities: [1080, 360],
          activeQuality: maxHeight ?? 1080,
          state: {
            unitUid,
            sourceUri: "https://cdn.example/yt-refreshed.mp4",
            isTorrentStream: false,
            mounted: true,
            loaded: false,
            timePos: 0,
            duration: 0,
            paused: false,
            eofReached: false,
            pausedForCache: false,
            bufferingPercent: 0,
            speed: 1,
            volume: 100,
            muted: false,
            audioTrackId: null,
            subtitleTrackId: null,
            liveSubText: null,
            tracks: [],
            error: null,
          },
        };
      });

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-race"
        workTitle="YouTube Race Test"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={{
          ...SAMPLE_UNIT,
          uid: "unit-yt-race",
          mediaAssetUri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        }}
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(nativeVideoLoad).toHaveBeenCalledTimes(1);
    });

    // Simulate mpv emitting END_FILE error BEFORE nativeVideoLoad IPC returns youtubeVideoId.
    act(() => {
      emit({
        unitUid: "unit-yt-race",
        loaded: false,
        error: "loading failed: HTTP error 403 Forbidden",
      });
    });

    // Now resolve the initial IPC response with youtubeVideoId -> should auto-retry with forceRefresh=true.
    act(() => {
      resolveInitialLoad({
        unitUid: "unit-yt-race",
        sourceUri: "https://cdn.example/yt-stale.mp4",
        isTorrentStream: false,
        isLive: false,
        liveStatus: "not_live",
        youtubeVideoId: "dQw4w9WgXcQ",
        availableQualities: [1080, 360],
        activeQuality: 1080,
        state: {
          unitUid: "unit-yt-race",
          sourceUri: "https://cdn.example/yt-stale.mp4",
          isTorrentStream: false,
          mounted: true,
          loaded: false,
          timePos: 0,
          duration: 0,
          paused: false,
          eofReached: false,
          pausedForCache: false,
          bufferingPercent: 0,
          speed: 1,
          volume: 100,
          muted: false,
          audioTrackId: null,
          subtitleTrackId: null,
          liveSubText: null,
          tracks: [],
          error: null,
        },
      });
    });

    await waitFor(() => {
      expect(nativeVideoLoad).toHaveBeenCalledTimes(2);
      expect(nativeVideoLoad).toHaveBeenLastCalledWith("unit-yt-race", null, true);
    });

    // If the auto-retry also errors, show the detailed message + Retry button, and clicking Retry reloads with forceRefresh=true.
    act(() => {
      emit({
        unitUid: "unit-yt-race",
        loaded: false,
        error: "loading failed: HTTP error 403 Forbidden",
      });
    });

    expect(await screen.findByText(/HTTP error 403 Forbidden/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(nativeVideoLoad).toHaveBeenCalledTimes(3);
      expect(nativeVideoLoad).toHaveBeenLastCalledWith("unit-yt-race", null, true);
    });
  });
});
