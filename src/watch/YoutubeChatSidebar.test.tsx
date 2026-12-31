import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMockServices } from "../services/mock";
import type { NativeVideoState, Unit } from "../services/types";
import { VideoPlayer } from "./VideoPlayer";
import { YoutubeChatSidebar } from "./YoutubeChatSidebar";

afterEach(() => {
  cleanup();
});

const LIVE_YT_UNIT: Unit = {
  uid: "unit-yt-live-1",
  workUid: "work-yt-stream",
  unitKind: "episode",
  sortIndex: 0,
  numberLabel: "Stream 1",
  title: "雑談配信",
  characterCount: 0,
  pageCount: 0,
  durationSeconds: 0,
  coverBlobSha256: null,
  trackingStatus: "Ongoing",
  mediaAssetUri: "https://www.youtube.com/live/dQw4w9WgXcQ",
  mediaAssetSha256: null,
  readerProgressJson: "{}",
  createdAt: 1,
  updatedAt: 1,
  updatedByDeviceId: "dev-test",
};

describe("YoutubeChatSidebar", () => {
  it("loads live chat messages, renders superchat/emoji, and triggers Hachidori lookup on click", async () => {
    const services = createMockServices();
    vi.spyOn(services, "initYoutubeChat").mockResolvedValue({
      videoId: "dQw4w9WgXcQ",
      apiKey: "test-key",
      clientVersion: "2.20260101.00.00",
      isReplay: false,
      continuation: "CONT_1",
      available: true,
      unavailableReason: null,
    });
    vi.spyOn(services, "pollYoutubeChat").mockResolvedValue({
      messages: [
        {
          id: "m-1",
          authorName: "たろう",
          authorPhotoUrl: null,
          isOwner: false,
          isModerator: true,
          isMember: false,
          runs: [
            { kind: "text", text: "初見です！" },
            { kind: "emoji", label: ":wave:", imageUrl: "https://example.com/wave.png" },
          ],
          plainText: "初見です！ :wave:",
          superchatAmount: "¥1,000",
          timestampText: "12:00",
          timestampUsec: 1_700_000_000_000_000,
          videoOffsetMs: null,
        },
      ],
      nextContinuation: null,
      timeoutMs: 4000,
      isReplay: false,
      ended: true,
    });

    const onLookupText = vi.fn();
    render(
      <YoutubeChatSidebar
        services={services}
        videoUrlOrId="dQw4w9WgXcQ"
        currentTime={0}
        isPlaying={true}
        open={true}
        onLookupText={onLookupText}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("たろう")).toBeTruthy();
    });
    expect(screen.getByText("¥1,000")).toBeTruthy();
    expect(screen.getByAltText(":wave:")).toBeTruthy();

    fireEvent.click(screen.getByText("初見です！"));
    expect(onLookupText).toHaveBeenCalledWith("初見です！", "初見です！ :wave:");
  });

  it("filters VOD chat replay by currentTime and re-syncs on large seeks", async () => {
    const services = createMockServices();
    vi.spyOn(services, "initYoutubeChat").mockResolvedValue({
      videoId: "dQw4w9WgXcQ",
      apiKey: "test-key",
      clientVersion: "2.20260101.00.00",
      isReplay: true,
      continuation: "REPLAY_INIT",
      available: true,
      unavailableReason: null,
    });
    const pollSpy = vi.spyOn(services, "pollYoutubeChat").mockResolvedValue({
      messages: [
        {
          id: "r-1",
          authorName: "視聴者1",
          authorPhotoUrl: null,
          isOwner: false,
          isModerator: false,
          isMember: false,
          runs: [{ kind: "text", text: "始まった！" }],
          plainText: "始まった！",
          superchatAmount: null,
          timestampText: "0:05",
          timestampUsec: null,
          videoOffsetMs: 5_000,
        },
        {
          id: "r-2",
          authorName: "視聴者2",
          authorPhotoUrl: null,
          isOwner: false,
          isModerator: false,
          isMember: false,
          runs: [{ kind: "text", text: "後半すごい" }],
          plainText: "後半すごい",
          superchatAmount: null,
          timestampText: "1:00",
          timestampUsec: null,
          videoOffsetMs: 60_000,
        },
      ],
      nextContinuation: "REPLAY_NEXT",
      timeoutMs: 4000,
      isReplay: true,
      ended: false,
    });

    const { rerender } = render(
      <YoutubeChatSidebar
        services={services}
        videoUrlOrId="dQw4w9WgXcQ"
        currentTime={10}
        isPlaying={true}
        open={true}
        onLookupText={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("始まった！")).toBeTruthy();
    });
    // Message at 60s should not yet be visible at t=10s
    expect(screen.queryByText("後半すごい")).toBeNull();

    // Advance to t=65s (>15s jump triggers replay re-sync with playerOffsetMs=65000)
    rerender(
      <YoutubeChatSidebar
        services={services}
        videoUrlOrId="dQw4w9WgXcQ"
        currentTime={65}
        isPlaying={true}
        open={true}
        onLookupText={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(pollSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          isReplay: true,
          playerOffsetMs: 65_000,
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("後半すごい")).toBeTruthy();
    });
  });
});

describe("VideoPlayer YouTube Live integration", () => {
  it("shows Jump to Live button with lag and sends seekLive command, and renders Live Chat sidebar tab", async () => {
    const services = createMockServices();
    const liveState: NativeVideoState = {
      unitUid: LIVE_YT_UNIT.uid,
      sourceUri: "https://manifest.googlevideo.com/live.m3u8",
      isTorrentStream: false,
      mounted: true,
      loaded: true,
      timePos: 120,
      duration: 210,
      demuxerCacheTime: 210,
      paused: false,
      eofReached: false,
      pausedForCache: false,
      bufferingPercent: 100,
      speed: 1,
      volume: 100,
      muted: false,
      audioTrackId: 1,
      subtitleTrackId: null,
      liveSubText: null,
      tracks: [],
      error: null,
    };

    vi.spyOn(services, "getVideoBackendCapabilities").mockResolvedValue({
      activeBackend: "libmpv",
      libmpvAvailable: true,
      libmpvVersion: "0.38.0",
      loadedPath: "/usr/lib/libmpv.so.2",
      surfaceBackend: "wayland",
      fallbackReason: null,
    });
    vi.spyOn(services, "nativeVideoMount").mockResolvedValue(liveState);
    vi.spyOn(services, "nativeVideoLoad").mockResolvedValue({
      unitUid: LIVE_YT_UNIT.uid,
      sourceUri: liveState.sourceUri!,
      isTorrentStream: false,
      state: liveState,
      isLive: true,
      liveStatus: "is_live",
      youtubeVideoId: "dQw4w9WgXcQ",
    });
    const cmdSpy = vi
      .spyOn(services, "nativeVideoCommand")
      .mockResolvedValue(liveState);
    vi.spyOn(services, "initYoutubeChat").mockResolvedValue({
      videoId: "dQw4w9WgXcQ",
      apiKey: "test-key",
      clientVersion: "2.20260101.00.00",
      isReplay: false,
      continuation: "CONT_LIVE",
      available: true,
      unavailableReason: null,
    });
    vi.spyOn(services, "pollYoutubeChat").mockResolvedValue({
      messages: [],
      nextContinuation: null,
      timeoutMs: 4000,
      isReplay: false,
      ended: true,
    });

    render(
      <VideoPlayer
        services={services}
        unit={LIVE_YT_UNIT}
        workUid={LIVE_YT_UNIT.workUid}
        workTitle="雑談チャンネル"
        workCategory="Watching"
        workSubcategory="YouTube"
        onSavePlayback={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const liveBtn = await screen.findByTestId("jump-to-live-btn");
    expect(liveBtn.textContent).toContain("LIVE");
    expect(liveBtn.textContent).toContain("-1:30");

    fireEvent.click(liveBtn);
    await waitFor(() => {
      expect(cmdSpy).toHaveBeenCalledWith({ type: "seekLive" });
    });

    // Live stream auto-switches sidebar to Live Chat and renders unified tab switcher
    expect(screen.getByTestId("video-sidebar-tabs")).toBeTruthy();
    expect(screen.getByTestId("youtube-chat-sidebar")).toBeTruthy();

    // Closing sidebar shows dynamically-labeled Live Chat reopen button in top bar, and clicking it reopens chat
    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(screen.queryByTestId("youtube-chat-sidebar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Live Chat" }));
    expect(screen.getByTestId("youtube-chat-sidebar")).toBeTruthy();

    // Switching back to Transcript tab works cleanly
    fireEvent.click(screen.getByTestId("sidebar-tab-transcript"));
    expect(screen.queryByTestId("youtube-chat-sidebar")).toBeNull();
  });

  it("ignores non-user upward scrollTop shifts from pruning but pauses auto-scroll on real upward wheel scroll", async () => {
    const services = createMockServices();
    vi.spyOn(services, "initYoutubeChat").mockResolvedValue({
      videoId: "dQw4w9WgXcQ",
      apiKey: "test-key",
      clientVersion: "2.20260101.00.00",
      isReplay: false,
      continuation: "CONT_1",
      available: true,
      unavailableReason: null,
    });
    vi.spyOn(services, "pollYoutubeChat").mockResolvedValue({
      messages: [
        {
          id: "m-1",
          authorName: "視聴者",
          authorPhotoUrl: null,
          isOwner: false,
          isModerator: false,
          isMember: false,
          runs: [{ kind: "text", text: "こんにちは" }],
          plainText: "こんにちは",
          superchatAmount: null,
          timestampText: "12:00",
          timestampUsec: null,
          videoOffsetMs: null,
        },
      ],
      nextContinuation: null,
      timeoutMs: 4000,
      isReplay: false,
      ended: true,
    });

    render(
      <YoutubeChatSidebar
        services={services}
        videoUrlOrId="dQw4w9WgXcQ"
        currentTime={0}
        isPlaying={true}
        open={true}
        onLookupText={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("こんにちは")).toBeTruthy();
    });

    const scroller = screen.getByTestId("youtube-chat-scroll-container");
    Object.defineProperty(scroller, "scrollHeight", { value: 1000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });

    // Start near bottom
    scroller.scrollTop = 700;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole("button", { name: /Jump to latest/i })).toBeNull();

    // Simulated upward shift with NO user gesture (e.g. ring-buffer pruning / scroll-anchor)
    scroller.scrollTop = 400;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole("button", { name: /Jump to latest/i })).toBeNull();

    // Genuine user upward wheel gesture followed by scroll up pauses auto-scroll
    fireEvent.wheel(scroller, { deltaY: -120 });
    scroller.scrollTop = 250;
    fireEvent.scroll(scroller);
    const jumpBtn = screen.getByRole("button", { name: /Jump to latest/i });
    expect(jumpBtn).toBeTruthy();

    // Clicking Jump to latest re-pins and hides the button
    fireEvent.click(jumpBtn);
    expect(screen.queryByRole("button", { name: /Jump to latest/i })).toBeNull();
    expect(scroller.scrollTop).toBe(1000);
  });
});
