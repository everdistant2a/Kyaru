import { describe, expect, it } from "vitest";
import {
  detectRuntimeOs,
  examplePath,
  getBaseName,
  getFileExtension,
  getFileStem,
} from "./path";

describe("detectRuntimeOs", () => {
  it("detects Windows user agents (WebView2 / Edge / Chrome)", () => {
    expect(
      detectRuntimeOs(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toBe("windows");
  });

  it("detects Android before Linux when both appear in UA", () => {
    expect(
      detectRuntimeOs(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe("android");
  });

  it("detects macOS user agents without misclassifying iOS", () => {
    expect(
      detectRuntimeOs(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      ),
    ).toBe("macos");
    expect(
      detectRuntimeOs(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      ),
    ).toBe("unknown");
  });

  it("detects Linux user agents", () => {
    expect(
      detectRuntimeOs(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)",
      ),
    ).toBe("linux");
  });

  it("returns unknown for empty or unrecognized user agents", () => {
    expect(detectRuntimeOs("")).toBe("unknown");
    expect(detectRuntimeOs("CustomBot/1.0")).toBe("unknown");
  });
});

describe("examplePath", () => {
  const sample = {
    unix: "/home/user/Books",
    windows: "C:\\Users\\you\\Books",
  };

  it("returns Windows path on windows", () => {
    expect(examplePath(sample, "windows")).toBe("C:\\Users\\you\\Books");
  });

  it("returns Unix path on non-windows platforms", () => {
    expect(examplePath(sample, "linux")).toBe("/home/user/Books");
    expect(examplePath(sample, "macos")).toBe("/home/user/Books");
    expect(examplePath(sample, "android")).toBe("/home/user/Books");
    expect(examplePath(sample, "unknown")).toBe("/home/user/Books");
  });
});

describe("path component helpers (POSIX & Windows)", () => {
  it("extracts base names across both separators and trailing slashes", () => {
    expect(getBaseName("C:\\Users\\you\\Books\\vol01.epub")).toBe("vol01.epub");
    expect(getBaseName("/home/user/Books/vol01.epub")).toBe("vol01.epub");
    expect(getBaseName("C:\\Users\\you\\Books\\")).toBe("Books");
    expect(getBaseName("/home/user/Books/")).toBe("Books");
    expect(getBaseName("D:/Mixed\\Path/Manga.cbz")).toBe("Manga.cbz");
    expect(getBaseName("standalone.mokuro")).toBe("standalone.mokuro");
    expect(getBaseName("   ")).toBe("");
    expect(getBaseName("///")).toBe("");
  });

  it("extracts file stems across both separators", () => {
    expect(getFileStem("C:\\Users\\you\\Manga\\Yotsuba 01.cbz")).toBe(
      "Yotsuba 01",
    );
    expect(getFileStem("/home/user/Manga/Yotsuba 01.mokuro")).toBe("Yotsuba 01");
    expect(getFileStem("archive.tar.gz")).toBe("archive.tar");
    expect(getFileStem(".gitignore")).toBe(".gitignore");
    expect(getFileStem("README")).toBe("README");
    expect(getFileStem("")).toBe("");
  });

  it("extracts lowercase file extensions across both separators", () => {
    expect(getFileExtension("C:\\Users\\you\\Book.EPUB")).toBe("epub");
    expect(getFileExtension("/home/user/Manga/Vol1.CBZ")).toBe("cbz");
    expect(getFileExtension("C:\\Folder.with.dots\\file")).toBe("");
    expect(getFileExtension(".env")).toBe("");
    expect(getFileExtension("trailingdot.")).toBe("");
    expect(getFileExtension("")).toBe("");
  });
});
