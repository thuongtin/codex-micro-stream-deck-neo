// Resolve macOS .app dock icons to cached PNG files for Stream Deck keys.
// Prefers NSWorkspace (system Python + AppKit) so Asset Catalog apps like Claude
// still yield the real logo; falls back to sips on a known .icns when needed.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CACHE_DIR = path.join(os.tmpdir(), "codex-micro-app-icons");

/** Logical id → installed .app path (overridable via env). */
export const APP_PATHS = Object.freeze({
  chatgpt: process.env.CHATGPT_APP || "/Applications/ChatGPT.app",
  claude: process.env.CLAUDE_APP || "/Applications/Claude.app",
  gemini: process.env.GEMINI_APP || "/Applications/Gemini.app",
  ghostty: process.env.GHOSTTY_APP || "/Applications/Ghostty.app",
});

/** Logical id → macOS application name for `open -a`. */
export const APP_NAMES = Object.freeze({
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  ghostty: "Ghostty",
});

/**
 * Known bundle IDs for "is running" checks. ChatGPT.app has shipped under more
 * than one id (com.openai.chat historically; com.openai.codex on recent builds),
 * so we try every candidate plus the live CFBundleIdentifier from the .app.
 */
export const APP_BUNDLE_IDS = Object.freeze({
  chatgpt: ["com.openai.codex", "com.openai.chat"],
  claude: ["com.anthropic.claudefordesktop"],
  gemini: ["com.google.GeminiMacOS"],
  ghostty: ["com.mitchellh.ghostty"],
});

/** Known .icns fallbacks when NSWorkspace extraction is unavailable. */
const ICNS_FALLBACKS = Object.freeze({
  chatgpt: "Contents/Resources/icon-chatgpt.icns",
  claude: "Contents/Resources/electron.icns",
  gemini: "Contents/Resources/AppIcon.icns",
  ghostty: "Contents/Resources/Ghostty.icns",
});

const resolved = new Map(); // appKey -> absolute png path | null
const bundleIdCache = new Map(); // appKey -> string[]

/**
 * Return a filesystem path to a PNG of the app's icon, or null if unavailable.
 * Results are cached in $TMPDIR and memoized for the process lifetime.
 * @param {keyof typeof APP_PATHS} appKey
 * @returns {Promise<string|null>}
 */
export async function getAppIconPng(appKey) {
  if (resolved.has(appKey)) return resolved.get(appKey);

  const appPath = APP_PATHS[appKey];
  if (!appPath) {
    resolved.set(appKey, null);
    return null;
  }

  try {
    await fs.access(appPath);
  } catch {
    resolved.set(appKey, null);
    return null;
  }

  await fs.mkdir(CACHE_DIR, { recursive: true });
  const outPng = path.join(CACHE_DIR, `${appKey}.png`);

  // Reuse cache if newer than the .app bundle (or its Info.plist).
  if (await isCacheFresh(outPng, appPath)) {
    resolved.set(appKey, outPng);
    return outPng;
  }

  const ok =
    (await extractViaNSWorkspace(appPath, outPng)) ||
    (await extractViaSips(appKey, appPath, outPng));

  const result = ok ? outPng : null;
  resolved.set(appKey, result);
  return result;
}

async function isCacheFresh(pngPath, appPath) {
  try {
    const [pngStat, appStat] = await Promise.all([fs.stat(pngPath), fs.stat(appPath)]);
    return pngStat.mtimeMs >= appStat.mtimeMs && pngStat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Use /usr/bin/python3 + AppKit NSWorkspace — best quality, works for Assets.car.
 */
async function extractViaNSWorkspace(appPath, outPng) {
  const script = `
import sys
from AppKit import NSWorkspace, NSBitmapImageRep, NSPNGFileType
app, out = sys.argv[1], sys.argv[2]
icon = NSWorkspace.sharedWorkspace().iconForFile_(app)
icon.setSize_((256, 256))
tiff = icon.TIFFRepresentation()
if not tiff:
    sys.exit(2)
rep = NSBitmapImageRep.imageRepWithData_(tiff)
data = rep.representationUsingType_properties_(NSPNGFileType, None)
if not data or not data.writeToFile_atomically_(out, True):
    sys.exit(3)
`;
  try {
    await execFileAsync("/usr/bin/python3", ["-c", script, appPath, outPng], {
      timeout: 15_000,
    });
    // Downscale / normalize bit depth for sharp + small keys.
    await execFileAsync("sips", ["-z", "128", "128", "-s", "format", "png", outPng, "--out", outPng], {
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

/** Convert a known .icns inside the bundle via sips. */
async function extractViaSips(appKey, appPath, outPng) {
  const rel = ICNS_FALLBACKS[appKey];
  if (!rel) return false;
  const icns = path.join(appPath, rel);
  try {
    await fs.access(icns);
    await execFileAsync(
      "sips",
      ["-s", "format", "png", "-z", "128", "128", icns, "--out", outPng],
      { timeout: 10_000 },
    );
    return true;
  } catch {
    return false;
  }
}

/** Bundle IDs to try for an appKey (plist live id first, then known fallbacks). */
async function bundleIdsFor(appKey) {
  if (bundleIdCache.has(appKey)) return bundleIdCache.get(appKey);

  const ids = [];
  const appPath = APP_PATHS[appKey];
  if (appPath) {
    try {
      const { stdout } = await execFileAsync(
        "defaults",
        ["read", `${appPath}/Contents/Info`, "CFBundleIdentifier"],
        { timeout: 3_000 },
      );
      const live = String(stdout).trim();
      if (live) ids.push(live);
    } catch {
      /* app missing or unreadable */
    }
  }
  for (const id of APP_BUNDLE_IDS[appKey] ?? []) {
    if (!ids.includes(id)) ids.push(id);
  }
  bundleIdCache.set(appKey, ids);
  return ids;
}

/**
 * Whether the given app is running (macOS), in the Stream Deck "Open" sense.
 * Order:
 *   1. `application id "bundle.id" is running` for each candidate id
 *   2. `application "Name" is running`
 *   3. pgrep main CFBundleExecutable only (no Helper/GPU false positives)
 * @param {keyof typeof APP_PATHS} appKey
 * @returns {Promise<boolean>}
 */
export async function isAppRunning(appKey) {
  for (const bundleId of await bundleIdsFor(appKey)) {
    try {
      const { stdout } = await execFileAsync(
        "osascript",
        ["-e", `application id "${bundleId}" is running`],
        { timeout: 3_000 },
      );
      if (String(stdout).trim().toLowerCase() === "true") return true;
    } catch {
      /* try next id */
    }
  }

  const name = APP_NAMES[appKey];
  if (name) {
    try {
      const { stdout } = await execFileAsync(
        "osascript",
        ["-e", `application "${name}" is running`],
        { timeout: 3_000 },
      );
      if (String(stdout).trim().toLowerCase() === "true") return true;
    } catch {
      /* fall through */
    }
  }

  // Last resort: main executable only.
  const appPath = APP_PATHS[appKey];
  if (!appPath) return false;
  try {
    const { stdout } = await execFileAsync(
      "defaults",
      ["read", `${appPath}/Contents/Info`, "CFBundleExecutable"],
      { timeout: 3_000 },
    );
    const bin = String(stdout).trim();
    if (!bin) return false;
    const mainBin = `${appPath}/Contents/MacOS/${bin}`;
    await execFileAsync("pgrep", ["-f", mainBin], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

/** Clear in-process memo (tests). */
export function clearAppIconCache() {
  resolved.clear();
  bundleIdCache.clear();
}
