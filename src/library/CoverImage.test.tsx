import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AppServices } from "../services/types";
import { CoverImage } from "./CoverImage";

function makeStubServices(url: string | null): AppServices {
  return {
    loadCoverUrl: vi.fn().mockResolvedValue(url),
  } as unknown as AppServices;
}

describe("CoverImage NSFW blur", () => {
  it("blurs NSFW cover until clicked to reveal", async () => {
    const services = makeStubServices("blob:cover-nsfw");
    const { container } = render(
      <CoverImage
        services={services}
        sha256="abc123"
        title="R18 Novel"
        blurNsfw={true}
      />,
    );

    const revealBtn = await screen.findByRole("button", {
      name: /Reveal NSFW cover for R18 Novel/i,
    });
    expect(
      container.querySelector('[data-nsfw-blurred="true"]'),
    ).not.toBeNull();

    fireEvent.click(revealBtn);

    await waitFor(() => {
      expect(
        container.querySelector('[data-nsfw-blurred="false"]'),
      ).not.toBeNull();
    });
    expect(
      screen.queryByRole("button", { name: /Reveal NSFW cover/i }),
    ).toBeNull();
  });

  it("renders normally without blur overlay when blurNsfw is false", async () => {
    const services = makeStubServices("blob:cover-sfw");
    render(
      <CoverImage
        services={services}
        sha256="def456"
        title="SFW Novel"
        blurNsfw={false}
      />,
    );

    const img = await screen.findByAltText("SFW Novel cover");
    expect(img).toBeDefined();
    expect(
      screen.queryByRole("button", { name: /Reveal NSFW cover/i }),
    ).toBeNull();
  });
});
