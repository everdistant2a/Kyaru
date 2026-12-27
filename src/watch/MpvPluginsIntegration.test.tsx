import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import type {
  AppServices,
  NativeVideoCommand,
  NativeVideoState,
  Unit,
} from "../services/types";
import { MpvPluginsSettingsPanel } from "../settings/MpvPluginsSettingsPanel";
import { keyboardEventToMpvKey } from "./mpvKeyMap";
import { VideoPlayer } from "./VideoPlayer";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.useRealTimers();
});

const YT_UNIT: Unit = {
  uid: "unit-yt-1",
  workUid: "work-yt-1",
  unitKind: "episode",
  numberLabel: "Ep. 1",
  title: "Japanese Immersion Vlog",
  sortIndex: 0,
  characterCount: 0,
  pageCount: 0,
  durationSeconds: 240,
  coverBlobSha256: null,
  mediaAssetUri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  mediaAssetSha256: null,
  trackingStatus: "Ongoing",
  readerProgressJson: "{}",
  createdAt: 1,
  updatedAt: 1,
  updatedByDeviceId: "test-device",
};

async function makePluginPlayerHarness(options?: {
  installPlugins?: string[];
  initialState?: Partial<NativeVideoState>;
  withSubtitles?: boolean;
}) {
  const base = createMockServices();
  await base.uninstallMpvPlugin("videoclip");
  await base.uninstallMpvPlugin("sponsorblock");
  await base.updateMpvPluginsConfig({
    enabled: true,
    allowMpvOsd: true,
    forwardUnboundKeys: true,
  });
  for (const id of options?.installPlugins ?? ["videoclip", "sponsorblock"]) {
    await base.installMpvPlugin(id);
  }

  const commands: NativeVideoCommand[] = [];
  let stateListener: ((s: NativeVideoState) => void) | null = null;
  let currentState: NativeVideoState = {
    unitUid: YT_UNIT.uid,
    sourceUri: YT_UNIT.mediaAssetUri,
    isTorrentStream: false,
    mounted: true,
    loaded: true,
    timePos: 15,
    duration: 240,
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
    liveSubStart: null,
    liveSubEnd: null,
    tracks: [],
    chapters: [
      { title: "[SponsorBlock]: sponsor", time: 60 },
      { title: "Main Content", time: 90 },
    ],
    forcedScriptKeys: [],
    error: null,
    ...options?.initialState,
  };

  const services: AppServices = {
    ...base,
    getVideoBackendCapabilities: vi.fn().mockResolvedValue({
      activeBackend: "libmpv",
      libmpvAvailable: true,
      libmpvVersion: "2.2",
      loadedPath: "/usr/lib/libmpv.so.2",
      surfaceBackend: "linux-gtk-gl",
      fallbackReason: null,
    }),
    nativeVideoMount: vi.fn().mockImplementation(async () => currentState),
    nativeVideoSetRect: vi.fn().mockResolvedValue(undefined),
    nativeVideoLoad: vi.fn().mockImplementation(async () => ({
      unitUid: YT_UNIT.uid,
      sourceUri: currentState.sourceUri!,
      isTorrentStream: false,
      state: currentState,
    })),
    nativeVideoCommand: vi
      .fn()
      .mockImplementation(async (cmd: NativeVideoCommand) => {
        commands.push(cmd);
        return currentState;
      }),
    nativeVideoUnmount: vi.fn().mockResolvedValue(undefined),
    subscribeNativeVideoState: vi.fn().mockImplementation(async (cb) => {
      stateListener = cb;
      return () => {
        stateListener = null;
      };
    }),
    ...(options?.withSubtitles
      ? {
          getUnitSubtitles: vi.fn().mockResolvedValue({
            unitUid: YT_UNIT.uid,
            fileName: "vlog.srt",
            format: "srt",
            offsetSeconds: 0,
            cues: [
              { index: 0, startSeconds: 1.0, endSeconds: 5.0, text: "最初のセリフ" },
              { index: 1, startSeconds: 12.0, endSeconds: 18.0, text: "二番目のセリフ" },
            ],
          }),
          loadUnitSecondarySubtitles: vi.fn().mockResolvedValue({
            unitUid: YT_UNIT.uid,
            fileName: "vlog.en.srt",
            format: "srt",
            offsetSeconds: 0,
            cues: [
              { index: 0, startSeconds: 1.0, endSeconds: 5.0, text: "First line" },
              { index: 1, startSeconds: 12.0, endSeconds: 18.0, text: "Second line" },
            ],
          }),
        }
      : {}),
  };

  const emitState = (patch: Partial<NativeVideoState>) => {
    currentState = { ...currentState, ...patch };
    act(() => {
      stateListener?.(currentState);
    });
  };

  return { base, services, commands, emitState };
}

describe("MPV plugins integration (Videoclip & SponsorBlock)", () => {
  it("maps browser keyboard events to mpv keypress names", () => {
    expect(
      keyboardEventToMpvKey({
        key: "c",
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe("c");
    expect(
      keyboardEventToMpvKey({
        key: "G",
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: true,
      }),
    ).toBe("G");
    expect(
      keyboardEventToMpvKey({
        key: "Escape",
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe("ESC");
    expect(
      keyboardEventToMpvKey({
        key: "c",
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe("Ctrl+c");
    expect(
      keyboardEventToMpvKey({
        key: "ArrowLeft",
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe("Ctrl+LEFT");
    expect(
      keyboardEventToMpvKey({
        key: " ",
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      }),
    ).toBe("Ctrl+SPACE");
    expect(
      keyboardEventToMpvKey({
        key: "Shift",
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: true,
      }),
    ).toBeNull();
  });

  it("installs Videoclip and SponsorBlock, edits videoclip.conf, removes a plugin, and dispatches kyaru:mpv-plugins-changed", async () => {
    const services = createMockServices();
    const changeEvents = vi.fn();
    window.addEventListener("kyaru:mpv-plugins-changed", changeEvents);
    try {
      render(<MpvPluginsSettingsPanel services={services} />);

      const vcCard = await screen.findByTestId("mpv-plugin-card-videoclip");
      const sbCard = screen.getByTestId("mpv-plugin-card-sponsorblock");

      expect(within(vcCard).getByText("Ajatt-Tools/videoclip")).toBeTruthy();
      expect(within(sbCard).getByText("po5/mpv_sponsorblock")).toBeTruthy();

      // Install Videoclip
      fireEvent.click(within(vcCard).getByRole("button", { name: /^install$/i }));
      await waitFor(() => {
        expect(within(vcCard).getByText("Active")).toBeTruthy();
      });

      // Install SponsorBlock
      fireEvent.click(within(sbCard).getByRole("button", { name: /^install$/i }));
      await waitFor(() => {
        expect(within(sbCard).getByText("Active")).toBeTruthy();
      });

      // Open and save script-opts/videoclip.conf
      fireEvent.click(
        within(vcCard).getByRole("button", { name: /videoclip\.conf/i }),
      );
      const editor = await screen.findByTestId("mpv-script-opt-editor");
      const textarea = within(editor).getByRole("textbox");
      fireEvent.change(textarea, {
        target: { value: "video_height=720\nuse_ffmpeg=yes\n" },
      });
      fireEvent.click(
        within(editor).getByRole("button", { name: /^save$/i }),
      );
      await waitFor(() => {
        expect(screen.getByText(/Saved videoclip\.conf/i)).toBeTruthy();
      });

      // Uninstall SponsorBlock via two-step confirmation
      fireEvent.click(within(sbCard).getByRole("button", { name: /^remove$/i }));
      fireEvent.click(
        within(sbCard).getByRole("button", { name: /confirm remove/i }),
      );
      await waitFor(() => {
        expect(within(sbCard).getByText("Not installed")).toBeTruthy();
      });

      expect(changeEvents).toHaveBeenCalledTimes(4);
    } finally {
      window.removeEventListener("kyaru:mpv-plugins-changed", changeEvents);
    }
  });

  it("forwards unbound hotkeys and exposes Videoclip & SponsorBlock controls in libmpv VideoPlayer", async () => {
    const { services, commands } = await makePluginPlayerHarness();

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
      />,
    );

    const pluginsBtn = await screen.findByTestId("video-player-mpv-plugins-btn");
    expect(pluginsBtn.textContent).toContain("Plugins (2)");

    // Open quick-action bar and trigger Videoclip + SponsorBlock actions
    fireEvent.click(pluginsBtn);
    const bar = await screen.findByTestId("video-player-mpv-plugins-bar");
    fireEvent.click(within(bar).getByRole("button", { name: /videoclip menu/i }));
    fireEvent.click(within(bar).getByRole("button", { name: /mark sponsor/i }));

    // Unbound 'c' keypress forwards to libmpv
    fireEvent.keyDown(window, { key: "c" });

    await waitFor(() => {
      expect(commands).toContainEqual({ type: "keypress", key: "c" });
      expect(commands).toContainEqual({
        type: "scriptBinding",
        name: "sponsorblock/set_segment",
      });
    });

    // SponsorBlock chapter tick renders on timeline
    expect(
      screen.getByTitle(/\[SponsorBlock\]: sponsor/i),
    ).toBeTruthy();
  });

  it("forwards h and H to SponsorBlock while b / Shift+B cycle primary and secondary subtitle obscure", async () => {
    const { services, commands } = await makePluginPlayerHarness({
      installPlugins: ["sponsorblock"],
      withSubtitles: true,
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
      />,
    );

    await screen.findByTestId("video-player-mpv-plugins-btn");
    const primary = await screen.findByTestId("video-subtitle-primary");
    const secondary = await screen.findByTestId("video-subtitle-secondary");

    expect(primary.getAttribute("data-obscure-mode")).toBe("none");
    expect(secondary.getAttribute("data-obscure-mode")).toBe("blur");

    // h and H forward to libmpv for SponsorBlock upvote/downvote and do not alter subtitle obscure
    fireEvent.keyDown(window, { key: "h" });
    fireEvent.keyDown(window, { key: "H", shiftKey: true });

    await waitFor(() => {
      expect(commands).toContainEqual({ type: "keypress", key: "h" });
      expect(commands).toContainEqual({ type: "keypress", key: "H" });
    });
    expect(
      screen.getByTestId("video-subtitle-primary").getAttribute("data-obscure-mode"),
    ).toBe("none");
    expect(
      screen.getByTestId("video-subtitle-secondary").getAttribute("data-obscure-mode"),
    ).toBe("blur");

    // b / Shift+B cycle primary and secondary obscure modes without forwarding to libmpv
    commands.length = 0;
    fireEvent.keyDown(window, { key: "b" });
    expect(
      screen.getByTestId("video-subtitle-primary").getAttribute("data-obscure-mode"),
    ).toBe("blur");
    fireEvent.keyDown(window, { key: "B", shiftKey: true });
    expect(
      screen.getByTestId("video-subtitle-secondary").getAttribute("data-obscure-mode"),
    ).toBe("hide");
    expect(commands).toEqual([]);
  });

  it("prioritizes active forcedScriptKeys (e.g. Videoclip menu r/p/ESC) over Kyaru shortcuts", async () => {
    const { services, commands, emitState } = await makePluginPlayerHarness({
      installPlugins: ["videoclip"],
      withSubtitles: true,
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
      />,
    );

    await screen.findByTestId("video-player-mpv-plugins-btn");
    await screen.findByTestId("video-subtitle-primary");

    // Activate forced script bindings as Videoclip's OSD menu does
    emitState({ forcedScriptKeys: ["ESC", "p", "r"] });
    commands.length = 0;

    // r, p, and Escape must forward directly to libmpv instead of replay/auto-pause/escape
    fireEvent.keyDown(window, { key: "r" });
    fireEvent.keyDown(window, { key: "p" });
    fireEvent.keyDown(window, { key: "Escape" });

    await waitFor(() => {
      expect(commands).toEqual([
        { type: "keypress", key: "r" },
        { type: "keypress", key: "p" },
        { type: "keypress", key: "ESC" },
      ]);
    });

    // Ensure Kyaru's auto-pause preference was not toggled by forced 'p'
    expect(
      JSON.parse(window.localStorage.getItem("kyaru.watch.prefs.v1") || "{}")
        .autoPauseAtCueEnd,
    ).not.toBe(true);

    // Once forced keys clear (menu closed), r returns to Kyaru's cue replay (seek to cue start ~12s)
    emitState({ forcedScriptKeys: [] });
    commands.length = 0;
    fireEvent.keyDown(window, { key: "r" });
    await waitFor(() => {
      expect(
        commands.some(
          (c) => c.type === "seek" && Math.abs(c.seconds - 12) < 0.05,
        ),
      ).toBe(true);
    });
    expect(commands).not.toContainEqual({ type: "keypress", key: "r" });
  });

  it("forwards modified Space and Arrow shortcuts (Ctrl+ArrowLeft, Ctrl+Space) to libmpv instead of triggering Kyaru navigation/play-pause", async () => {
    const { services, commands } = await makePluginPlayerHarness({
      installPlugins: ["videoclip"],
      withSubtitles: true,
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
      />,
    );

    await screen.findByTestId("video-player-mpv-plugins-btn");
    await screen.findByTestId("video-subtitle-primary");
    commands.length = 0;

    fireEvent.keyDown(window, { key: "ArrowLeft", ctrlKey: true });
    fireEvent.keyDown(window, { key: " ", ctrlKey: true });

    await waitFor(() => {
      expect(commands).toEqual([
        { type: "keypress", key: "Ctrl+LEFT" },
        { type: "keypress", key: "Ctrl+SPACE" },
      ]);
    });
    expect(commands).not.toContainEqual({ type: "togglePause" });
    expect(commands.some((c) => c.type === "seek")).toBe(false);
  });

  it("refreshes mpvPlugins in an open VideoPlayer when kyaru:mpv-plugins-changed fires", async () => {
    const { base, services, commands } = await makePluginPlayerHarness({
      installPlugins: [],
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
      />,
    );

    // Wait for initial mount; no plugins installed yet so Plugins button is hidden and 'c' does not forward
    await waitFor(() => {
      expect(services.nativeVideoLoad).toHaveBeenCalled();
    });
    expect(screen.queryByTestId("video-player-mpv-plugins-btn")).toBeNull();
    fireEvent.keyDown(window, { key: "c" });
    expect(commands).toEqual([]);

    // Install Videoclip and notify open VideoPlayer via kyaru:mpv-plugins-changed
    await base.installMpvPlugin("videoclip");
    act(() => {
      window.dispatchEvent(new CustomEvent("kyaru:mpv-plugins-changed"));
    });

    const pluginsBtn = await screen.findByTestId("video-player-mpv-plugins-btn");
    expect(pluginsBtn.textContent).toContain("Plugins (1)");

    // Hotkey forwarding now works immediately without remounting
    fireEvent.keyDown(window, { key: "c" });
    await waitFor(() => {
      expect(commands).toContainEqual({ type: "keypress", key: "c" });
    });

    // Disabling forwardUnboundKeys and firing the event stops forwarding immediately
    await base.updateMpvPluginsConfig({ forwardUnboundKeys: false });
    act(() => {
      window.dispatchEvent(new CustomEvent("kyaru:mpv-plugins-changed"));
    });

    await waitFor(async () => {
      commands.length = 0;
      fireEvent.keyDown(window, { key: "c" });
      expect(commands).toEqual([]);
    });
  });

  it("resets Plugins bar on entering fullscreen and does not pin fullscreen OSC visible when Plugins is opened or plugin OSD menus activate", async () => {
    const { services, commands, emitState } = await makePluginPlayerHarness({
      installPlugins: ["videoclip", "sponsorblock"],
      withSubtitles: true,
    });
    let osFullscreen = false;
    services.isWindowFullscreen = vi.fn().mockImplementation(async () => osFullscreen);
    services.setWindowFullscreen = vi
      .fn()
      .mockImplementation(async (next: boolean) => {
        osFullscreen = next;
        return next;
      });

    const { container } = render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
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

    const pluginsBtn = await screen.findByTestId("video-player-mpv-plugins-btn");

    // (a) Open Plugins bar in windowed mode, then enter fullscreen -> resets showMpvPluginsBar and hides OSC
    fireEvent.click(pluginsBtn);
    expect(screen.getByTestId("video-player-mpv-plugins-bar")).toBeTruthy();

    fireEvent.click(screen.getByTestId("video-fullscreen-btn"));
    await waitFor(() => {
      expect(services.setWindowFullscreen).toHaveBeenLastCalledWith(true);
    });

    const osc = screen.getByTestId("video-player-osc");
    const topbar = screen.getByTestId("video-player-topbar");
    expect(screen.queryByTestId("video-player-mpv-plugins-bar")).toBeNull();
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");

    // (b) Open Plugins while in fullscreen -> hovering keeps it open, leaving + idle timer hides OSC
    vi.useFakeTimers();
    act(() => {
      vi.advanceTimersByTime(350);
    });

    // Move pointer to top edge to reveal fullscreen chrome and hover top bar
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 20 });
    expect(osc.getAttribute("data-osc-visible")).toBe("true");
    expect(topbar.getAttribute("data-osc-visible")).toBe("true");

    fireEvent.mouseEnter(topbar);
    fireEvent.click(screen.getByTestId("video-player-mpv-plugins-btn"));
    expect(screen.getByTestId("video-player-mpv-plugins-bar")).toBeTruthy();

    // While hovering top bar/plugins strip, chrome remains visible past 1.5s
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(osc.getAttribute("data-osc-visible")).toBe("true");

    // Once pointer leaves top bar and idle timer fires, OSC is NOT pinned open by showMpvPluginsBar
    fireEvent.mouseLeave(topbar);
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");

    // Reveal top bar again and click "Videoclip Menu (c)" -> closes Plugins bar and hides OSC immediately
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 20 });
    expect(osc.getAttribute("data-osc-visible")).toBe("true");
    fireEvent.mouseEnter(topbar);
    const bar = screen.getByTestId("video-player-mpv-plugins-bar");
    commands.length = 0;
    fireEvent.click(within(bar).getByRole("button", { name: /videoclip menu/i }));

    expect(commands).toContainEqual({ type: "keypress", key: "c" });
    expect(screen.queryByTestId("video-player-mpv-plugins-bar")).toBeNull();
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");

    // Reveal OSC via bottom edge, then activate forced script keys (e.g. pressing 'c' opens Videoclip OSD) -> immediately hides OSC
    fireEvent.mouseMove(playerRoot, { clientX: 960, clientY: 1040 });
    expect(osc.getAttribute("data-osc-visible")).toBe("true");

    emitState({ forcedScriptKeys: ["ESC", "c", "p", "r"] });
    expect(osc.getAttribute("data-osc-visible")).toBe("false");
    expect(topbar.getAttribute("data-osc-visible")).toBe("false");
  });

  it("forwards plugin hotkeys (c and g) when focus is on timeline seekbar or checkboxes instead of swallowing them", async () => {
    const { services, commands } = await makePluginPlayerHarness({
      installPlugins: ["videoclip", "sponsorblock"],
      withSubtitles: true,
    });

    render(
      <VideoPlayer
        services={services}
        workUid="work-yt-1"
        workTitle="Japanese Immersion Vlog"
        workCategory="Watching"
        workSubcategory="YouTube"
        unit={YT_UNIT}
        onSavePlayback={() => {}}
        onClose={() => {}}
      />,
    );

    await screen.findByTestId("video-player-mpv-plugins-btn");

    // Focus timeline seekbar (<input type="range">) and press 'c' and 'g'
    const seekSlider = screen.getByTestId("video-seek-slider") as HTMLInputElement;
    seekSlider.focus();
    expect(document.activeElement).toBe(seekSlider);

    commands.length = 0;
    const cOnSeek = new KeyboardEvent("keydown", {
      key: "c",
      bubbles: true,
      cancelable: true,
    });
    const gOnSeek = new KeyboardEvent("keydown", {
      key: "g",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      seekSlider.dispatchEvent(cOnSeek);
      seekSlider.dispatchEvent(gOnSeek);
    });
    expect(cOnSeek.defaultPrevented).toBe(true);
    expect(gOnSeek.defaultPrevented).toBe(true);
    expect(commands).toEqual([
      { type: "keypress", key: "c" },
      { type: "keypress", key: "g" },
    ]);

    // Focus "Auto-pause on lookup" (<input type="checkbox">) and press 'c' and 'g'
    const autoPauseCheckbox = screen.getByRole("checkbox", {
      name: /auto-pause on lookup/i,
    }) as HTMLInputElement;
    autoPauseCheckbox.focus();
    expect(document.activeElement).toBe(autoPauseCheckbox);

    commands.length = 0;
    fireEvent.keyDown(autoPauseCheckbox, { key: "c" });
    fireEvent.keyDown(autoPauseCheckbox, { key: "g" });
    expect(commands).toEqual([
      { type: "keypress", key: "c" },
      { type: "keypress", key: "g" },
    ]);

    // Typing 'c' or 'g' in Transcript search (<input type="search">) must NOT forward to libmpv
    const searchInput = screen.getByLabelText(
      "Search transcript lines",
    ) as HTMLInputElement;
    searchInput.focus();
    commands.length = 0;
    fireEvent.keyDown(searchInput, { key: "c" });
    fireEvent.keyDown(searchInput, { key: "g" });
    expect(commands).toEqual([]);
  });
});

