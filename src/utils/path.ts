export type RuntimeOs = "windows" | "macos" | "linux" | "android" | "unknown";

/**
 * Detects the host operating system from `navigator.userAgent` (or an explicit
 * override string for tests) without using deprecated `navigator.platform` or
 * any `@tauri-apps/*` imports.
 */
export function detectRuntimeOs(userAgent?: string): RuntimeOs {
  const ua =
    userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (!ua) return "unknown";

  if (/android/i.test(ua)) return "android";
  if (/windows|win32|win64|wow64/i.test(ua)) return "windows";
  if (!/iphone|ipad|ipod/i.test(ua) && /macintosh|mac os x|macos/i.test(ua)) {
    return "macos";
  }
  if (/linux|x11|cros/i.test(ua)) return "linux";
  return "unknown";
}

/**
 * Picks an OS-appropriate example path for UI placeholders and hints.
 */
export function examplePath(
  examples: { unix: string; windows: string },
  os?: RuntimeOs,
): string {
  const resolved = os ?? detectRuntimeOs();
  return resolved === "windows" ? examples.windows : examples.unix;
}

/**
 * Extracts the final path component (file or directory name), handling both
 * POSIX `/` and Windows `\` separators and stripping trailing separators.
 */
export function getBaseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

/**
 * Extracts the filename without its final extension, handling both `/` and `\`.
 * Leading-dot dotfiles (e.g. `.gitignore`) keep their full name as the stem.
 */
export function getFileStem(path: string): string {
  const base = getBaseName(path);
  if (!base) return "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/**
 * Extracts the lowercase file extension without a leading dot, handling both
 * `/` and `\`. Returns `""` when there is no extension (including dotfiles).
 */
export function getFileExtension(path: string): string {
  const base = getBaseName(path);
  if (!base) return "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}
