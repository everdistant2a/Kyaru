#!/usr/bin/env node
/**
 * Deterministically stages Kyaru's built-in GPL-3.0 / wxWindows / MIT game
 * text-hooking runtimes and scripts into `src-tauri/resources/texthook/`:
 *
 * - `helper/kyaru-hook-helper.exe` (+ `bcryptprimitives.dll` Wine <= 8.13 shim)
 * - `luna_hook/{LunaHost64.dll, LunaHook64.dll, LunaHook32.dll, BakinClrHelper.dll}`
 * - `agent_scripts/**` (`0xDC00/scripts` pinned snapshot)
 * - `frida_native/frida-inject` (Linux static musl) or `frida-inject.exe` (Windows x64)
 * - `frida_wine/frida-inject.exe` (Linux Wine/Proton x64 Agent runtime)
 *
 * All downloaded archives and extracted binaries are verified against pinned
 * SHA-256 digests before staging.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const LUNA_VERSION = "12.1.4.9";
const LUNA_ZIP_URL =
  "https://github.com/HIllya51/LunaTranslator/releases/download/v12.1.4.9/LunaTranslator_x64.zip";
const LUNA_ZIP_SHA256 =
  "95b49233c79fad4b702687f3a1f66afc9b0ed52bf2e28aa009c5c4d082e3c956";
const LUNA_ENTRIES = [
  {
    zipEntry: "LunaTranslator_x64/files/LunaHook/LunaHost64.dll",
    destRel: "LunaHost64.dll",
    sha256: "d70957919893f65c9acdcce08081569bb72a31abecfc5650d81db9a4666a29ac",
  },
  {
    zipEntry: "LunaTranslator_x64/files/LunaHook/LunaHook64.dll",
    destRel: "LunaHook64.dll",
    sha256: "20cebbeaa596ef8d0e0f1f719af71e5e136d33073fa1fc196af5efa8a6aa22f5",
  },
  {
    zipEntry: "LunaTranslator_x64/files/LunaHook/LunaHook32.dll",
    destRel: "LunaHook32.dll",
    sha256: "983698627ccde3e2aafe11a68a5517947a9337ff2ec57bddc9a9388c85cccbb7",
  },
  {
    zipEntry: "LunaTranslator_x64/files/LunaHook/BakinClrHelper.dll",
    destRel: "BakinClrHelper.dll",
    sha256: "cf74b31d3c4a4e3b0db253f2b0a1278203baf61f8c106e58a138fd3ebe2255be",
  },
];

const AGENT_SCRIPTS_COMMIT = "8f338508da29748ce8a6f3b901dd079b8487fd71";
const AGENT_SCRIPTS_VERSION = "8f33850";
const AGENT_SCRIPTS_ZIP_URL = `https://github.com/0xDC00/scripts/archive/${AGENT_SCRIPTS_COMMIT}.zip`;
const AGENT_SCRIPTS_ZIP_SHA256 =
  "f7c8b5c2aa5f22b3e8b26ad2bd34a0e2e39e25ee1e5f4dd0475e17fcc64c2da5";

const FRIDA_VERSION = "16.7.19";
const FRIDA_LINUX_MUSL_XZ = {
  url: `https://github.com/frida/frida/releases/download/${FRIDA_VERSION}/frida-inject-${FRIDA_VERSION}-linux-x86_64-musl.xz`,
  xzSha256: "0384188b1425fa0abfc85e474989f630fc7cf7be7017cd5c23de2e33021dc9f5",
  rawSha256: "f6edb82f0790c661385f9e68cf2dade717c2402f221a18ab7a4507e8f0b1e85e",
};
const FRIDA_WINDOWS_X64_XZ = {
  url: `https://github.com/frida/frida/releases/download/${FRIDA_VERSION}/frida-inject-${FRIDA_VERSION}-windows-x86_64.exe.xz`,
  xzSha256: "7d3c62bbd90bfae41e8891dce0e78bef37fa7a3e67d2a8d3dd5c42d9350d59ad",
  rawSha256: "2c81058b8463c087a53255624087ad05ba1eeb46f82b476ac71c889d8dbcca1e",
};

function parseArgs(argv) {
  let target = "auto";
  let cacheDir =
    process.env.KYARU_TEXTHOOK_CACHE_DIR ||
    path.join(os.tmpdir(), "kyaru-texthook-cache");
  let outDir = path.join(REPO_ROOT, "src-tauri", "resources", "texthook");
  let skipHelper = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      target = argv[++i];
    } else if (arg === "--cache-dir" && argv[i + 1]) {
      cacheDir = path.resolve(argv[++i]);
    } else if (arg === "--out-dir" && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
    } else if (arg === "--skip-helper") {
      skipHelper = true;
    }
  }
  if (target === "auto") {
    target = process.platform === "win32" ? "windows-x64" : "linux-x64";
  }
  if (target !== "linux-x64" && target !== "windows-x64") {
    throw new Error(`Unsupported --target '${target}' (expected linux-x64 or windows-x64)`);
  }
  return { target, cacheDir, outDir, skipHelper };
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

async function fetchVerifiedCachedFile(url, expectedSha256, cacheName, cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const cachePath = path.join(cacheDir, cacheName);
  if (fs.existsSync(cachePath)) {
    const existingHash = sha256File(cachePath);
    if (existingHash === expectedSha256) {
      console.log(`[texthook] cache hit: ${cacheName}`);
      return cachePath;
    }
    fs.unlinkSync(cachePath);
  }

  console.log(`[texthook] downloading ${url} ...`);
  const resp = await fetch(url, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const actualHash = sha256Buffer(buf);
  if (actualHash !== expectedSha256) {
    throw new Error(
      `SHA-256 mismatch for ${cacheName}: expected ${expectedSha256}, got ${actualHash}`,
    );
  }
  const tmpPath = `${cachePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, cachePath);
  return cachePath;
}

/**
 * Pure Node.js ZIP Central Directory reader (supports Store method 0 and Deflate method 8).
 * Zero external unzip/python dependency across Linux, Arch Docker, and Windows.
 */
function readZipEntries(zipBuffer) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 65 KiB.
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: EOCD signature not found");
  }
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let idx = 0; idx < totalEntries && ptr < cdEnd; idx++) {
    if (zipBuffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP Central Directory entry at offset ${ptr}`);
    }
    const method = zipBuffer.readUInt16LE(ptr + 10);
    const compressedSize = zipBuffer.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(ptr + 24);
    const nameLen = zipBuffer.readUInt16LE(ptr + 28);
    const extraLen = zipBuffer.readUInt16LE(ptr + 30);
    const commentLen = zipBuffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(ptr + 42);
    const name = zipBuffer
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString("utf8")
      .replace(/\\/g, "/");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;

    entries.set(name, () => {
      if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error(`Corrupt ZIP local header for ${name}`);
      }
      const lNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const slice = zipBuffer.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) {
        return Buffer.from(slice);
      }
      if (method === 8) {
        const out = zlib.inflateRawSync(slice);
        if (out.length !== uncompressedSize) {
          throw new Error(`Uncompressed size mismatch for ${name}`);
        }
        return out;
      }
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    });
  }
  return entries;
}

function assertSafeRelPath(rel) {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!norm || norm.startsWith("/") || norm.includes("\0")) {
    throw new Error(`Unsafe archive path: ${rel}`);
  }
  const parts = norm.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Path traversal rejected: ${rel}`);
    }
  }
  return parts.join("/");
}

function decompressXzFile(xzPath, expectedRawSha256) {
  // Try `xz -d -c <xzPath>` first (Linux / macOS / MSYS2).
  const xzRes = spawnSync("xz", ["-d", "-c", xzPath], {
    maxBuffer: 180 * 1024 * 1024,
  });
  let rawBuf = null;
  if (xzRes.status === 0 && xzRes.stdout && xzRes.stdout.length > 0) {
    rawBuf = xzRes.stdout;
  } else if (process.platform === "win32") {
    // Fallback to preinstalled 7-Zip on Windows GitHub Actions runners.
    const candidates = [
      "7z",
      "C:\\Program Files\\7-Zip\\7z.exe",
      "C:\\Program Files (x86)\\7-Zip\\7z.exe",
    ];
    for (const bin of candidates) {
      const res = spawnSync(bin, ["e", "-so", xzPath], {
        maxBuffer: 180 * 1024 * 1024,
      });
      if (res.status === 0 && res.stdout && res.stdout.length > 0) {
        rawBuf = res.stdout;
        break;
      }
    }
  }
  if (!rawBuf) {
    const stderr = xzRes.stderr ? xzRes.stderr.toString("utf8") : "xz not found";
    throw new Error(`Failed to decompress ${xzPath}: ${stderr}`);
  }
  const actualHash = sha256Buffer(rawBuf);
  if (actualHash !== expectedRawSha256) {
    throw new Error(
      `SHA-256 mismatch for unpacked ${path.basename(xzPath)}: expected ${expectedRawSha256}, got ${actualHash}`,
    );
  }
  return rawBuf;
}

function writePackageMetadata(pkgDir, pkgId, version, filesMap) {
  const meta = {
    package: pkgId,
    version,
    installedAtMs: Date.now(),
    files: Object.fromEntries(
      Array.from(filesMap.entries()).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  fs.writeFileSync(
    path.join(pkgDir, ".kyaru-package.json"),
    JSON.stringify(meta, null, 2),
  );
}

async function stageLunaHook(outDir, cacheDir) {
  const zipPath = await fetchVerifiedCachedFile(
    LUNA_ZIP_URL,
    LUNA_ZIP_SHA256,
    `LunaTranslator_x64-${LUNA_VERSION}.zip`,
    cacheDir,
  );
  const entries = readZipEntries(fs.readFileSync(zipPath));
  const pkgDir = path.join(outDir, "luna_hook");
  fs.rmSync(pkgDir, { recursive: true, force: true });
  fs.mkdirSync(pkgDir, { recursive: true });

  const hashes = new Map();
  for (const spec of LUNA_ENTRIES) {
    const reader = entries.get(spec.zipEntry);
    if (!reader) {
      throw new Error(`LunaTranslator ZIP missing entry ${spec.zipEntry}`);
    }
    const data = reader();
    const hash = sha256Buffer(data);
    if (hash !== spec.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${spec.destRel}: expected ${spec.sha256}, got ${hash}`,
      );
    }
    const safeRel = assertSafeRelPath(spec.destRel);
    fs.writeFileSync(path.join(pkgDir, safeRel), data);
    hashes.set(safeRel, hash);
  }
  writePackageMetadata(pkgDir, "luna_hook", LUNA_VERSION, hashes);
  console.log(`[texthook] staged luna_hook (${hashes.size} files)`);
}

async function stageAgentScripts(outDir, cacheDir) {
  const zipPath = await fetchVerifiedCachedFile(
    AGENT_SCRIPTS_ZIP_URL,
    AGENT_SCRIPTS_ZIP_SHA256,
    `agent-scripts-${AGENT_SCRIPTS_VERSION}.zip`,
    cacheDir,
  );
  const entries = readZipEntries(fs.readFileSync(zipPath));
  const pkgDir = path.join(outDir, "agent_scripts");
  fs.rmSync(pkgDir, { recursive: true, force: true });
  fs.mkdirSync(pkgDir, { recursive: true });

  const hashes = new Map();
  for (const [rawName, reader] of entries.entries()) {
    const slashIdx = rawName.indexOf("/");
    const stripped = slashIdx >= 0 ? rawName.slice(slashIdx + 1) : rawName;
    if (!stripped) continue;
    const safeRel = assertSafeRelPath(stripped);
    const lower = safeRel.toLowerCase();
    const keep =
      lower.endsWith(".js") ||
      lower.endsWith(".mjs") ||
      lower.endsWith(".cjs") ||
      lower.endsWith(".json") ||
      lower.startsWith("license");
    if (!keep) continue;
    const data = reader();
    if (data.length > 8 * 1024 * 1024) continue;
    const destPath = path.join(pkgDir, safeRel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, data);
    hashes.set(safeRel, sha256Buffer(data));
  }
  if (hashes.size === 0) {
    throw new Error("Agent scripts archive yielded 0 script files");
  }
  writePackageMetadata(pkgDir, "agent_scripts", AGENT_SCRIPTS_VERSION, hashes);
  console.log(`[texthook] staged agent_scripts (${hashes.size} files)`);
}

async function stageFrida(target, outDir, cacheDir) {
  if (target === "linux-x64") {
    const linuxXz = await fetchVerifiedCachedFile(
      FRIDA_LINUX_MUSL_XZ.url,
      FRIDA_LINUX_MUSL_XZ.xzSha256,
      `frida-inject-${FRIDA_VERSION}-linux-x86_64-musl.xz`,
      cacheDir,
    );
    const linuxRaw = decompressXzFile(linuxXz, FRIDA_LINUX_MUSL_XZ.rawSha256);
    const nativeDir = path.join(outDir, "frida_native");
    fs.rmSync(nativeDir, { recursive: true, force: true });
    fs.mkdirSync(nativeDir, { recursive: true });
    const nativeBin = path.join(nativeDir, "frida-inject");
    fs.writeFileSync(nativeBin, linuxRaw, { mode: 0o755 });
    fs.chmodSync(nativeBin, 0o755);
    writePackageMetadata(
      nativeDir,
      "frida_native",
      FRIDA_VERSION,
      new Map([["frida-inject", FRIDA_LINUX_MUSL_XZ.rawSha256]]),
    );

    const winXz = await fetchVerifiedCachedFile(
      FRIDA_WINDOWS_X64_XZ.url,
      FRIDA_WINDOWS_X64_XZ.xzSha256,
      `frida-inject-${FRIDA_VERSION}-windows-x86_64.exe.xz`,
      cacheDir,
    );
    const winRaw = decompressXzFile(winXz, FRIDA_WINDOWS_X64_XZ.rawSha256);
    const wineDir = path.join(outDir, "frida_wine");
    fs.rmSync(wineDir, { recursive: true, force: true });
    fs.mkdirSync(wineDir, { recursive: true });
    fs.writeFileSync(path.join(wineDir, "frida-inject.exe"), winRaw);
    writePackageMetadata(
      wineDir,
      "frida_wine",
      FRIDA_VERSION,
      new Map([["frida-inject.exe", FRIDA_WINDOWS_X64_XZ.rawSha256]]),
    );
    console.log(`[texthook] staged frida_native (linux-musl) & frida_wine (win64)`);
  } else {
    const winXz = await fetchVerifiedCachedFile(
      FRIDA_WINDOWS_X64_XZ.url,
      FRIDA_WINDOWS_X64_XZ.xzSha256,
      `frida-inject-${FRIDA_VERSION}-windows-x86_64.exe.xz`,
      cacheDir,
    );
    const winRaw = decompressXzFile(winXz, FRIDA_WINDOWS_X64_XZ.rawSha256);
    const nativeDir = path.join(outDir, "frida_native");
    fs.rmSync(nativeDir, { recursive: true, force: true });
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.writeFileSync(path.join(nativeDir, "frida-inject.exe"), winRaw);
    writePackageMetadata(
      nativeDir,
      "frida_native",
      FRIDA_VERSION,
      new Map([["frida-inject.exe", FRIDA_WINDOWS_X64_XZ.rawSha256]]),
    );
    console.log(`[texthook] staged frida_native (win64)`);
  }
}

function runChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

function buildHookd(target, outDir) {
  const hookdManifest = path.join(
    REPO_ROOT,
    "crates",
    "kimochi-hookd",
    "Cargo.toml",
  );
  const helperOutDir = path.join(outDir, "helper");
  fs.rmSync(helperOutDir, { recursive: true, force: true });
  fs.mkdirSync(helperOutDir, { recursive: true });

  const hookdTargetDir =
    process.env.CARGO_TARGET_DIR ||
    path.join(REPO_ROOT, "crates", "kimochi-hookd", "target");

  if (target === "linux-x64" && process.platform !== "win32") {
    runChecked("cargo", [
      "build",
      "--manifest-path",
      hookdManifest,
      "--target",
      "x86_64-pc-windows-gnu",
      "--release",
    ]);
    const builtExe = path.join(
      hookdTargetDir,
      "x86_64-pc-windows-gnu",
      "release",
      "kimochi-hookd.exe",
    );
    fs.copyFileSync(builtExe, path.join(helperOutDir, "kimochi-hookd-x64.exe"));
    fs.copyFileSync(builtExe, path.join(helperOutDir, "kimochi-hookd.exe"));

    // Build Wine <= 8.13 ProcessPrng stand-in shim alongside helper & frida_wine.
    const shimC = path.join(
      REPO_ROOT,
      "crates",
      "kimochi-hookd",
      "shim",
      "bcryptprimitives.c",
    );
    const shimDef = path.join(
      REPO_ROOT,
      "crates",
      "kimochi-hookd",
      "shim",
      "bcryptprimitives.def",
    );
    if (fs.existsSync(shimC) && fs.existsSync(shimDef)) {
      const shimOut = path.join(helperOutDir, "bcryptprimitives.dll");
      runChecked("x86_64-w64-mingw32-gcc", [
        "-shared",
        "-O2",
        "-s",
        "-o",
        shimOut,
        shimC,
        shimDef,
        "-ladvapi32",
      ]);
      const fridaWineDir = path.join(outDir, "frida_wine");
      if (fs.existsSync(fridaWineDir)) {
        fs.copyFileSync(shimOut, path.join(fridaWineDir, "bcryptprimitives.dll"));
      }
    }
    console.log(`[texthook] cross-compiled kimochi-hookd-x64.exe + bcryptprimitives.dll`);
  } else {
    runChecked("cargo", [
      "build",
      "--manifest-path",
      hookdManifest,
      "--release",
    ]);
    const builtExe = path.join(
      hookdTargetDir,
      "release",
      "kimochi-hookd.exe",
    );
    fs.copyFileSync(builtExe, path.join(helperOutDir, "kimochi-hookd-x64.exe"));
    fs.copyFileSync(builtExe, path.join(helperOutDir, "kimochi-hookd.exe"));
    console.log(`[texthook] built native kimochi-hookd-x64.exe`);
  }
}

function buildOcrWorkers(target, resourcesRoot) {
  // 1. Chrome Screen AI isolated worker (`kimochi-screenai-worker` / `kimochi-screenai-x64.exe`)
  const screenAiManifest = path.join(
    REPO_ROOT,
    "crates",
    "kimochi-screenai",
    "Cargo.toml",
  );
  const screenAiTargetDir =
    process.env.CARGO_TARGET_DIR ||
    path.join(REPO_ROOT, "crates", "kimochi-screenai", "target");
  const screenAiOutDir = path.join(resourcesRoot, "screenai");
  fs.rmSync(screenAiOutDir, { recursive: true, force: true });
  fs.mkdirSync(screenAiOutDir, { recursive: true });

  runChecked("cargo", [
    "build",
    "--manifest-path",
    screenAiManifest,
    "--features",
    "worker",
    "--release",
  ]);
  if (target === "windows-x64") {
    const builtWorker = path.join(
      screenAiTargetDir,
      "release",
      "kimochi-screenai-worker.exe",
    );
    fs.copyFileSync(
      builtWorker,
      path.join(screenAiOutDir, "kimochi-screenai-x64.exe"),
    );
    console.log(`[ocr-workers] staged kimochi-screenai-x64.exe`);
  } else {
    const builtWorker = path.join(
      screenAiTargetDir,
      "release",
      "kimochi-screenai-worker",
    );
    const dest = path.join(screenAiOutDir, "kimochi-screenai-worker");
    fs.copyFileSync(builtWorker, dest);
    fs.chmodSync(dest, 0o755);
    console.log(`[ocr-workers] staged kimochi-screenai-worker`);
  }

  // 2. Windows OneOCR isolated worker (`kimochi-oneocr-x64.exe`)
  if (target === "windows-x64") {
    const oneOcrManifest = path.join(
      REPO_ROOT,
      "crates",
      "kimochi-oneocr-worker",
      "Cargo.toml",
    );
    const oneOcrTargetDir =
      process.env.CARGO_TARGET_DIR ||
      path.join(REPO_ROOT, "crates", "kimochi-oneocr-worker", "target");
    const oneOcrOutDir = path.join(resourcesRoot, "oneocr");
    fs.rmSync(oneOcrOutDir, { recursive: true, force: true });
    fs.mkdirSync(oneOcrOutDir, { recursive: true });

    runChecked("cargo", [
      "build",
      "--manifest-path",
      oneOcrManifest,
      "--release",
    ]);
    const builtOneOcr = path.join(
      oneOcrTargetDir,
      "release",
      "kimochi-oneocr-worker.exe",
    );
    fs.copyFileSync(
      builtOneOcr,
      path.join(oneOcrOutDir, "kimochi-oneocr-x64.exe"),
    );
    console.log(`[ocr-workers] staged kimochi-oneocr-x64.exe`);
  }
}

async function main() {
  const { target, cacheDir, outDir, skipHelper } = parseArgs(
    process.argv.slice(2),
  );
  const resourcesRoot = path.dirname(outDir);
  console.log(`[texthook] staging bundled engines for ${target} -> ${outDir}`);
  fs.mkdirSync(outDir, { recursive: true });

  await stageLunaHook(outDir, cacheDir);
  await stageAgentScripts(outDir, cacheDir);
  await stageFrida(target, outDir, cacheDir);
  if (!skipHelper) {
    buildHookd(target, outDir);
    buildOcrWorkers(target, resourcesRoot);
  }
  console.log(`[texthook] all bundled engines and OCR workers staged successfully (no ONNX runtime or .onnx models bundled).`);
}

main().catch((err) => {
  console.error(`[texthook] fatal:`, err);
  process.exit(1);
});
