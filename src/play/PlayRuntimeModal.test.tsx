import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServices } from "../services/types";
import { PlayRuntimeModal } from "./PlayRuntimeModal";

afterEach(() => {
  cleanup();
});

function buildMockServices(isLinux: boolean): AppServices {
  return {
    kind: "desktop",
    getPlaySystemDependencies: vi.fn().mockResolvedValue({
      isLinux,
      isHyprland: false,
      dependencies: [],
    }),
    getPlayEmulatorsSettings: vi.fn().mockResolvedValue({
      psx: { path: "", args: "" },
      ps2: { path: "", args: "" },
      ps3: { path: "", args: "" },
      psp: { path: "", args: "" },
      switch: { path: "", args: "" },
      threeDs: { path: "", args: "" },
      nds: { path: "", args: "" },
      psVita: { path: "", args: "" },
      pc98: { retroarchPath: "", corePath: "", systemPath: "", args: "" },
    }),
    getPlayPc98BiosStatus: vi.fn().mockResolvedValue({
      resolvedSystemDir: "",
      foundFiles: [],
      missingFiles: ["bios.rom", "font.bmp", "itf.rom", "sound.rom"],
    }),
    getPlayRuntimeSettings: vi.fn().mockResolvedValue({
      wineRunnersDir: "",
      protonRunnersDir: "",
      prefixesDir: "",
      fontFolder: "",
      gamescopeDefaultParams: "",
    }),
    getPlayResolvedRuntimePaths: vi.fn().mockResolvedValue(null),
    listPlayInstalledRunners: vi.fn().mockResolvedValue([]),
    listPlayPrefixes: vi.fn().mockResolvedValue([]),
    getPlayCodecCatalog: vi.fn().mockResolvedValue([]),
    getPlayWinetrickPresets: vi.fn().mockResolvedValue([]),
  } as unknown as AppServices;
}

describe("PlayRuntimeModal platform gating", () => {
  it("hides Wine/Proton prefixes, runners, and Linux settings on Windows", async () => {
    const services = buildMockServices(false);
    render(
      <PlayRuntimeModal open services={services} onClose={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Emulators" })).toBeTruthy();
    });

    expect(screen.queryByRole("button", { name: "Prefixes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Runners" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    expect(screen.queryByText(/Wine\/Proton/i)).toBeNull();
    expect(screen.getByText("PC-98 (RetroArch + np2kai)")).toBeTruthy();
    expect(services.listPlayPrefixes).not.toHaveBeenCalled();
    expect(services.listPlayInstalledRunners).not.toHaveBeenCalled();
  });

  it("shows Prefixes, Emulators, Runners, and Settings tabs on Linux", async () => {
    const services = buildMockServices(true);
    render(
      <PlayRuntimeModal open services={services} onClose={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Play Runtime" })).toBeTruthy();
    });

    expect(screen.getByRole("button", { name: "Prefixes" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Emulators" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Runners" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
  });
});
