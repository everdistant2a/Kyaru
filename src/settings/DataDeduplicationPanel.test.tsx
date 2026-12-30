import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockServices } from "../services/mock";
import { DataDeduplicationPanel } from "./DataDeduplicationPanel";

afterEach(() => {
  cleanup();
});

describe("DataDeduplicationPanel", () => {
  it("scans for duplicates, previews counts, and applies deduplication with emergency backup notice", async () => {
    const services = createMockServices();
    const scanSpy = vi
      .spyOn(services, "scanDataDuplicates")
      .mockResolvedValueOnce({
        duplicateSessions: 3,
        duplicateReadingEvents: 2,
        duplicateLookupEvents: 0,
        duplicateMiningEvents: 0,
        duplicateMilestones: 1,
        duplicateWorkGroups: [],
        duplicateWorksCount: 0,
        totalDuplicates: 6,
        sessionSamples: [
          {
            workTitle: "Tsukihime",
            anchorDate: "2026-01-10",
            duplicateCount: 3,
            charactersRead: 4200,
            activeReadingSeconds: 600,
          },
        ],
      })
      .mockResolvedValueOnce({
        duplicateSessions: 0,
        duplicateReadingEvents: 0,
        duplicateLookupEvents: 0,
        duplicateMiningEvents: 0,
        duplicateMilestones: 0,
        duplicateWorkGroups: [],
        duplicateWorksCount: 0,
        totalDuplicates: 0,
        sessionSamples: [],
      });

    const applySpy = vi
      .spyOn(services, "applyDataDeduplication")
      .mockResolvedValue({
        removedSessions: 3,
        removedReadingEvents: 2,
        removedLookupEvents: 0,
        removedMiningEvents: 0,
        removedMilestones: 1,
        mergedWorks: 0,
        totalRemoved: 6,
        emergencyBackupFilename: "kyaru-emergency-pre-deduplicate-20261230.zip",
        rollupsRebuilt: 1,
      });

    const onDataChanged = vi.fn();
    render(
      <DataDeduplicationPanel
        services={services}
        onDataChanged={onDataChanged}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Scan for Duplicates/i }),
    );

    expect(await screen.findByText(/2026-01-10 · Tsukihime/i)).toBeTruthy();
    const applyBtn = screen.getByRole("button", {
      name: /Deduplicate Selected \(6\)/i,
    });
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(applySpy).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(/Removed 6 duplicate items/i),
    ).toBeTruthy();
    expect(
      screen.getByText(/kyaru-emergency-pre-deduplicate-20261230\.zip/i),
    ).toBeTruthy();
    expect(onDataChanged).toHaveBeenCalledTimes(1);
    expect(scanSpy).toHaveBeenCalledTimes(2);
  });
});
