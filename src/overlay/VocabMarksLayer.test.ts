import { afterEach, describe, expect, it } from "vitest";
import {
  findVocabMarkSpans,
  VocabMarksLayer,
  type VocabMarkRect,
  type VocabMarkSpan,
  type VocabMarkTerm,
} from "./VocabMarksLayer";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("findVocabMarkSpans", () => {
  it("selects longest non-overlapping matches and resolves ties by lookup_leech > lapsed_anki > glossary", () => {
    const terms: VocabMarkTerm[] = [
      { term: "好み", kind: "lookup_leech" },
      { term: "お好み焼き", kind: "glossary" },
      { term: "焼き屋", kind: "lapsed_anki" },
      { term: "東京", kind: "glossary" },
      { term: "東京都", kind: "lapsed_anki" },
      // Duplicate exact term with different kinds -> highest priority wins
      { term: "冒険", kind: "glossary" },
      { term: "冒険", kind: "lapsed_anki" },
      { term: "冒険", kind: "lookup_leech" },
      // Equal-length overlapping terms: "大冒険" [0,3) vs "冒険者" [1,4)
      { term: "大冒険", kind: "glossary" },
      { term: "冒険者", kind: "lapsed_anki" },
    ];

    expect(findVocabMarkSpans("お好み焼き屋と東京都で冒険した", terms)).toEqual([
      { start: 0, end: 5, term: "お好み焼き", kind: "glossary" },
      { start: 7, end: 10, term: "東京都", kind: "lapsed_anki" },
      { start: 11, end: 13, term: "冒険", kind: "lookup_leech" },
    ]);

    // Equal-length overlap: lapsed_anki ("冒険者") beats glossary ("大冒険")
    expect(findVocabMarkSpans("大冒険者", terms)).toEqual([
      { start: 1, end: 4, term: "冒険者", kind: "lapsed_anki" },
    ]);
  });

  it("skips empty, whitespace, and punctuation/symbol noise while keeping valid kanji terms and repeated occurrences", () => {
    const terms: VocabMarkTerm[] = [
      { term: "", kind: "lookup_leech" },
      { term: "   ", kind: "lookup_leech" },
      { term: "。", kind: "lookup_leech" },
      { term: "、", kind: "lapsed_anki" },
      { term: "「", kind: "glossary" },
      { term: "…", kind: "glossary" },
      { term: "?!", kind: "lookup_leech" },
      { term: "剣", kind: "glossary" },
      { term: " 魔法 ", kind: "lapsed_anki" },
    ];

    expect(findVocabMarkSpans("「剣と魔法、そして剣。」", terms)).toEqual([
      { start: 1, end: 2, term: "剣", kind: "glossary" },
      { start: 3, end: 5, term: "魔法", kind: "lapsed_anki" },
      { start: 9, end: 10, term: "剣", kind: "glossary" },
    ]);
  });
});

describe("VocabMarksLayer", () => {
  it("places stage-relative underlines across OCR and Hook Card roots without mutating or splitting live Text nodes", () => {
    const ocrRoot = document.createElement("div");
    ocrRoot.id = "kyaru-ocr-words";

    const ocrBox = document.createElement("div");
    ocrBox.className = "kyaru-ocr-box";
    ocrBox.setAttribute("data-orientation", "horizontal");
    const ocrTextSpan = document.createElement("span");
    ocrTextSpan.className = "kyaru-ocr-text";
    const ocrTextNode = document.createTextNode("古びた剣を拾った");
    ocrTextSpan.appendChild(ocrTextNode);
    ocrBox.appendChild(ocrTextSpan);
    ocrRoot.appendChild(ocrBox);

    const hookCardRoot = document.createElement("div");
    hookCardRoot.id = "kyaru-hook-card";
    const hookRow = document.createElement("span");
    hookRow.className = "hook-card-row";
    const cellA = document.createElement("span");
    cellA.className = "hook-card-cell";
    const cellAText = document.createTextNode("「");
    cellA.appendChild(cellAText);
    const cellB = document.createElement("span");
    cellB.className = "hook-card-cell";
    const cellBText = document.createTextNode("冒険");
    cellB.appendChild(cellBText);
    const cellC = document.createElement("span");
    cellC.className = "hook-card-cell";
    const cellCText = document.createTextNode("者ギルドへようこそ」");
    cellC.appendChild(cellCText);
    hookRow.append(cellA, cellB, cellC);
    hookCardRoot.appendChild(hookRow);

    const marksEl = document.createElement("div");
    document.body.append(ocrRoot, hookCardRoot, marksEl);

    // Anchor a live Range to verify VocabMarksLayer never mutates or detaches text nodes.
    const preservedRange = document.createRange();
    preservedRange.setStart(ocrTextNode, 0);
    preservedRange.setEnd(ocrTextNode, 4);

    const capturedRanges: Array<{ text: string; span: VocabMarkSpan }> = [];
    const layer = new VocabMarksLayer(marksEl, {
      getStageRect: () => ({ left: 100, top: 50 }),
      resolveRangeRects: (range, span): VocabMarkRect[] => {
        capturedRanges.push({ text: range.toString(), span });
        if (span.term === "剣") {
          return [{ left: 220, top: 180, width: 28, height: 30 }];
        }
        if (span.term === "冒険者") {
          // Simulate wrapped multi-rect span across inline cells
          return [
            { left: 300, top: 640, width: 56, height: 32 },
            { left: 356, top: 640, width: 28, height: 32 },
          ];
        }
        return [];
      },
    });

    layer.setTerms([
      { term: "剣", kind: "glossary" },
      { term: "冒険者", kind: "lookup_leech" },
    ]);
    layer.refresh([ocrRoot, hookCardRoot]);

    expect(marksEl.id).toBe("kyaru-vocab-marks");
    expect(marksEl.getAttribute("data-no-scan")).toBe("true");
    expect(marksEl.getAttribute("aria-hidden")).toBe("true");

    // Live DOM Text nodes remain completely unmutated and unsplit.
    expect(ocrTextSpan.childNodes).toHaveLength(1);
    expect(ocrTextSpan.firstChild).toBe(ocrTextNode);
    expect(ocrTextNode.isConnected).toBe(true);
    expect(preservedRange.toString()).toBe("古びた剣");
    expect(cellB.firstChild).toBe(cellBText);
    expect(cellC.firstChild).toBe(cellCText);

    expect(capturedRanges.map((c) => c.text)).toEqual(["剣", "冒険者"]);

    const markEls = Array.from(
      marksEl.querySelectorAll<HTMLElement>(".kyaru-vocab-mark"),
    );
    expect(markEls).toHaveLength(3);
    expect(layer.getMarkCount()).toBe(3);

    // Offset relative to stage origin (100, 50)
    expect(markEls[0].getAttribute("data-mark-kind")).toBe("glossary");
    expect(markEls[0].getAttribute("data-orientation")).toBe("horizontal");
    expect(markEls[0].style.left).toBe("120px");
    expect(markEls[0].style.top).toBe("130px");
    expect(markEls[0].style.width).toBe("28px");
    expect(markEls[0].style.height).toBe("30px");

    expect(markEls[1].getAttribute("data-mark-kind")).toBe("lookup_leech");
    expect(markEls[1].style.left).toBe("200px");
    expect(markEls[1].style.top).toBe("590px");
    expect(markEls[2].style.left).toBe("256px");
    expect(markEls[2].style.top).toBe("590px");
  });

  it("skips [data-no-scan], .kyaru-ocr-lookahead, [data-swallowed], hidden subtrees, and does not join across separate OCR boxes", () => {
    const root = document.createElement("div");
    root.id = "kyaru-ocr-words";

    // Chrome badge with data-no-scan="true" must be skipped
    const chromeEl = document.createElement("div");
    chromeEl.setAttribute("data-no-scan", "true");
    chromeEl.textContent = "冒険者";

    // Swallowed OCR box must be skipped
    const swallowedBox = document.createElement("div");
    swallowedBox.className = "kyaru-ocr-box";
    swallowedBox.setAttribute("data-swallowed", "true");
    swallowedBox.textContent = "冒険者";

    // Hidden element must be skipped
    const hiddenEl = document.createElement("div");
    hiddenEl.style.display = "none";
    hiddenEl.textContent = "冒険者";

    // Visible box with a lookahead span (lookahead must be skipped) + vertical orientation
    const visibleBox = document.createElement("div");
    visibleBox.className = "kyaru-ocr-box";
    visibleBox.setAttribute("data-orientation", "vertical");
    const visibleText = document.createElement("span");
    visibleText.className = "kyaru-ocr-text";
    visibleText.textContent = "魔法";
    const lookahead = document.createElement("span");
    lookahead.className = "kyaru-ocr-lookahead";
    lookahead.textContent = "冒険者";
    visibleBox.append(visibleText, lookahead);

    // Two separate OCR boxes ("東京" and "都") must NOT concatenate across box boundaries
    const boxA = document.createElement("div");
    boxA.className = "kyaru-ocr-box";
    boxA.textContent = "東京";
    const boxB = document.createElement("div");
    boxB.className = "kyaru-ocr-box";
    boxB.textContent = "都";

    root.append(chromeEl, swallowedBox, hiddenEl, visibleBox, boxA, boxB);
    const marksEl = document.createElement("div");
    document.body.append(root, marksEl);

    const layer = new VocabMarksLayer(marksEl, {
      getStageRect: () => ({ left: 0, top: 0 }),
      resolveRangeRects: () => [{ left: 40, top: 80, width: 32, height: 70 }],
    });

    layer.setTerms([
      { term: "冒険者", kind: "lookup_leech" },
      { term: "魔法", kind: "lapsed_anki" },
      { term: "東京都", kind: "glossary" },
    ]);
    layer.refresh([root]);

    const markEls = Array.from(
      marksEl.querySelectorAll<HTMLElement>(".kyaru-vocab-mark"),
    );
    expect(markEls).toHaveLength(1);
    expect(markEls[0].getAttribute("data-term")).toBe("魔法");
    expect(markEls[0].getAttribute("data-mark-kind")).toBe("lapsed_anki");
    expect(markEls[0].getAttribute("data-orientation")).toBe("vertical");
  });

  it("supports setEnabled, setTerms, clear, and dispose lifecycle transitions", () => {
    const root = document.createElement("div");
    root.textContent = "冒険者と魔法";
    const marksEl = document.createElement("div");
    document.body.append(root, marksEl);

    const layer = new VocabMarksLayer(marksEl, {
      getStageRect: () => ({ left: 0, top: 0 }),
      resolveRangeRects: (_range, span) => [
        { left: span.start * 20, top: 10, width: 40, height: 24 },
      ],
    });

    layer.setTerms([{ term: "冒険者", kind: "lookup_leech" }]);
    layer.refresh([root]);
    expect(layer.getMarkCount()).toBe(1);

    // Updating terms re-renders against remembered roots.
    layer.setTerms([
      { term: "冒険者", kind: "lookup_leech" },
      { term: "魔法", kind: "glossary" },
    ]);
    expect(layer.getMarkCount()).toBe(2);

    // Disabling clears rendered marks immediately without losing terms.
    layer.setEnabled(false);
    expect(layer.isEnabled).toBe(false);
    expect(marksEl.getAttribute("data-enabled")).toBe("false");
    expect(layer.getMarkCount()).toBe(0);
    expect(marksEl.querySelectorAll(".kyaru-vocab-mark")).toHaveLength(0);

    // Re-enabling restores marks for the last roots.
    layer.setEnabled(true);
    expect(layer.isEnabled).toBe(true);
    expect(marksEl.getAttribute("data-enabled")).toBe("true");
    expect(layer.getMarkCount()).toBe(2);

    // clear() removes all rendered marks.
    layer.clear();
    expect(layer.getMarkCount()).toBe(0);
    expect(marksEl.childNodes).toHaveLength(0);

    // dispose() clears and prevents further renders.
    layer.refresh([root]);
    expect(layer.getMarkCount()).toBe(2);
    layer.dispose();
    expect(layer.getMarkCount()).toBe(0);
    layer.refresh([root]);
    expect(layer.getMarkCount()).toBe(0);
  });
});
