/**
 * Synchronous heuristic for initial render before `getPlaySystemDependencies()`
 * resolves, preventing any flash of Linux-only Wine/Proton UI on Windows.
 */
export function detectInitialIsLinux(): boolean {
  if (typeof navigator === "undefined") return true;
  const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  if (/win(dows|32|64)/i.test(ua)) return false;
  if (/mac(intosh| os x)/i.test(ua)) return false;
  return true;
}
