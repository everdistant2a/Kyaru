import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ReadAlongBar,
  resolveReadAlongBarPosition,
  type ReadAlongBarProps,
} from "./ReadAlongBar";

afterEach(() => {
  cleanup();
});

function makeProps(overrides: Partial<ReadAlongBarProps> = {}): ReadAlongBarProps {
  return {
    visible: true,
    showReadAlongBar: true,
    gamepadFamily: "xbox",
    mode: "word",
    lineIndex: 0,
    lineCount: 3,
    unitIndex: 1,
    unitCount: 5,
    viewportHeight: 720,
    ...overrides,
  };
}

describe("ReadAlongBar", () => {
  it("renders active stepping mode, progress, and family-matched glyphs", () => {
    const { rerender } = render(<ReadAlongBar {...makeProps()} />);

    expect(screen.getByRole("region", { name: "Read-Along Bar" })).toBeTruthy();
    expect(screen.getByText("Line 1/3 · Word 2/5")).toBeTruthy();
    expect(screen.getByText("Y")).toBeTruthy();
    expect(screen.getByText("View")).toBeTruthy();

    // Switch to PlayStation family + Char mode + vertical column
    rerender(
      <ReadAlongBar
        {...makeProps({
          gamepadFamily: "playstation",
          mode: "char",
          vertical: true,
          lineIndex: 2,
          unitIndex: 3,
        })}
      />,
    );

    expect(screen.getByText("Col 3/3 · Char 4/5")).toBeTruthy();
    expect(screen.getByText("△")).toBeTruthy();
    expect(screen.getByText("✕")).toBeTruthy();
    expect(screen.getByText("Create")).toBeTruthy();
    expect(screen.getByText("○")).toBeTruthy();
  });

  it("auto-shifts to top when active line rect is in the bottom half of the viewport", () => {
    expect(
      resolveReadAlongBarPosition({ x: 100, y: 120, width: 400, height: 32 }, 720),
    ).toBe("bottom");
    expect(
      resolveReadAlongBarPosition({ x: 100, y: 540, width: 400, height: 32 }, 720),
    ).toBe("top");

    const { rerender } = render(
      <ReadAlongBar
        {...makeProps({
          activeLineRect: { x: 100, y: 100, width: 400, height: 32 },
          viewportHeight: 720,
        })}
      />,
    );
    expect(
      screen
        .getByRole("region", { name: "Read-Along Bar" })
        .getAttribute("data-bar-position"),
    ).toBe("bottom");

    rerender(
      <ReadAlongBar
        {...makeProps({
          activeLineRect: { x: 100, y: 560, width: 400, height: 32 },
          viewportHeight: 720,
        })}
      />,
    );
    expect(
      screen
        .getByRole("region", { name: "Read-Along Bar" })
        .getAttribute("data-bar-position"),
    ).toBe("top");
  });

  it("hides when visible or showReadAlongBar is false", () => {
    const { rerender } = render(
      <ReadAlongBar {...makeProps({ visible: false })} />,
    );
    expect(screen.queryByRole("region", { name: "Read-Along Bar" })).toBeNull();

    rerender(
      <ReadAlongBar {...makeProps({ visible: true, showReadAlongBar: false })} />,
    );
    expect(screen.queryByRole("region", { name: "Read-Along Bar" })).toBeNull();
  });

  it("toggles the in-overlay Controls Cheat Sheet with active family glyphs and forwards mode/exit callbacks", () => {
    const onToggleMode = vi.fn();
    const onExit = vi.fn();

    render(
      <ReadAlongBar
        {...makeProps({
          gamepadFamily: "nintendo",
          onToggleMode,
          onExit,
        })}
      />,
    );

    expect(
      screen.queryByRole("dialog", { name: "Read-Along Controls Cheat Sheet" }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Toggle controls cheat sheet" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Read-Along Controls Cheat Sheet",
    });
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("Nintendo");
    expect(dialog.textContent).toContain("L / R");
    expect(dialog.textContent).toContain("B, B");

    fireEvent.click(screen.getByRole("button", { name: "Close controls cheat sheet" }));
    expect(
      screen.queryByRole("dialog", { name: "Read-Along Controls Cheat Sheet" }),
    ).toBeNull();

    fireEvent.click(screen.getByText("Word"));
    expect(onToggleMode).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Exit Read-Along" }));
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
