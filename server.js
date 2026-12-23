import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookieParser from "cookie-parser";
import express from "express";
import multer from "multer";
import { DecodedSignature, recognizeBytes } from "shazamio-core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = __dirname;

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";

const MANIFEST_START_MARKER = "<!-- MINOR_TOOLS_MANIFEST_START -->";
const MANIFEST_END_MARKER = "<!-- MINOR_TOOLS_MANIFEST_END -->";

const EXCLUDED_HTML_FILES = new Set(["index.html", "index.htm", "404.html"]);
const EXCLUDED_DIRS = new Set([
  ".git",
  ".github",
  ".vscode",
  ".idea",
  "__pycache__",
  "node_modules",
  "venv",
  ".venv",
  "env",
  "dist",
  "build",
  "assets",
  "static",
  "css",
  "js",
  "img",
  "images",
  "icons",
  "lib",
  "vendor",
]);

const SAFE_STATIC_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".txt",
  ".mp3",
  ".mp4",
  ".wav",
  ".webm",
  ".wasm",
]);

const DEFAULT_FAVICON_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>" +
  "<rect width='64' height='64' rx='16' fill='#0f172a'/>" +
  "<path d='M18 23h28M18 32h18M18 41h23' stroke='#34d399' stroke-width='5' stroke-linecap='round'/>" +
  "</svg>";

// =============================================================================
// 1. HTML TOOL DISCOVERY & INLINE MANIFEST SYNC
// =============================================================================

function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function cleanWhitespace(value) {
  return decodeHtmlEntities(value || "").replace(/\s+/g, " ").trim();
}

function humanizeSlug(slug) {
  const acronyms = new Set([
    "mp3",
    "mp4",
    "pdf",
    "csv",
    "json",
    "html",
    "css",
    "js",
    "api",
    "qr",
    "url",
    "ui",
    "ai",
    "bmi",
    "pc",
  ]);
  const words = slug
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) =>
      acronyms.has(word.toLowerCase())
        ? word.toUpperCase()
        : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    );
  return words.join(" ") || "Untitled Tool";
}

function inferCategory(name, description, slug) {
  const combined = `${name} ${description} ${slug}`.toLowerCase();
  if (
    ["mp3", "mp4", "audio", "music", "song", "video", "media", "mix", "playlist", "spotify", "wav"].some((k) =>
      combined.includes(k)
    )
  ) {
    return "Audio & Media";
  }
  if (
    ["pc", "laptop", "hardware", "diagnostic", "battery", "cpu", "gpu", "keyboard", "display"].some((k) =>
      combined.includes(k)
    )
  ) {
    return "System & Hardware";
  }
  if (["image", "photo", "png", "jpg", "svg", "color", "crop", "resize"].some((k) => combined.includes(k))) {
    return "Image & Design";
  }
  if (["json", "regex", "base64", "code", "jwt", "api", "hash", "uuid", "diff", "sql"].some((k) => combined.includes(k))) {
    return "Developer";
  }
  if (["pdf", "doc", "text", "markdown", "word", "note", "csv"].some((k) => combined.includes(k))) {
    return "Documents & Text";
  }
  if (["calc", "unit", "currency", "timer", "clock", "convert"].some((k) => combined.includes(k))) {
    return "Converters & Math";
  }
  return "Utilities";
}

function parseAttributes(tagStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tagStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

function extractToolInfo(htmlPath) {
  const relPath = path.relative(ROOT_DIR, htmlPath).split(path.sep).join("/");
  const isSubfolder = relPath.includes("/");
  const ext = path.extname(htmlPath);
  const stem = path.basename(htmlPath, ext);
  const slug = isSubfolder && stem.toLowerCase() === "index" ? path.basename(path.dirname(htmlPath)) : stem;

  let rawHtml = "";
  try {
    rawHtml = fs.readFileSync(htmlPath, "utf-8");
  } catch {
    rawHtml = "";
  }

  const headAndBodyNoScripts = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  const meta = {};
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(rawHtml)) !== null) {
    const attrs = parseAttributes(m[0]);
    const name = (attrs.name || attrs.property || "").trim().toLowerCase();
    const content = (attrs.content || "").trim();
    if (name && content && !(name in meta)) {
      meta[name] = content;
    }
  }

  let iconHref = "";
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(rawHtml)) !== null) {
    const attrs = parseAttributes(m[0]);
    if ((attrs.rel || "").toLowerCase().includes("icon") && attrs.href) {
      iconHref = attrs.href.trim();
      break;
    }
  }

  const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let rawTitle = cleanWhitespace(titleMatch ? titleMatch[1] : "");
  let titleTagline = "";
  for (const sep of [" — ", " – ", " | ", " - "]) {
    if (rawTitle.includes(sep)) {
      const idx = rawTitle.indexOf(sep);
      const left = rawTitle.slice(0, idx).trim();
      const right = rawTitle.slice(idx + sep.length).trim();
      if (left) {
        rawTitle = left;
        titleTagline = right;
        break;
      }
    }
  }

  const h1Match = headAndBodyNoScripts.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Title = cleanWhitespace(h1Match ? h1Match[1].replace(/<[^>]+>/g, " ") : "");

  let subtitleText = "";
  let firstPText = "";
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  while ((m = pRe.exec(headAndBodyNoScripts)) !== null) {
    const cls = (parseAttributes(m[1]).class || "").toLowerCase();
    const text = cleanWhitespace(m[2].replace(/<[^>]+>/g, " "));
    if (!text) continue;
    if ((cls.includes("subtitle") || cls.includes("tagline")) && !subtitleText) {
      subtitleText = text;
    } else if (!firstPText && text.length >= 16) {
      firstPText = text;
    }
  }

  const name =
    meta["tool-name"] || meta["application-name"] || rawTitle || h1Title || humanizeSlug(slug);

  const description =
    meta["tool-description"] ||
    meta.description ||
    meta["og:description"] ||
    subtitleText ||
    firstPText ||
    titleTagline ||
    `Open ${name} directly in your browser.`;

  const hasEmbeddedBackend =
    /<script\b[^>]*type\s*=\s*["'](?:text\/x-python|application\/x-python|text\/python)["']/i.test(rawHtml) ||
    (rawHtml.includes("/api/") && rawHtml.includes("fetch("));
  const runtime = meta["tool-runtime"] || (hasEmbeddedBackend ? "Node + Web" : "Browser");
  const category = meta["tool-category"] || inferCategory(name, description, slug);

  let icon = meta["tool-icon"] || iconHref || "";
  if (icon && !/^(?:data:|https?:\/\/|\/)/i.test(icon) && isSubfolder) {
    const dirRel = path.relative(ROOT_DIR, path.dirname(htmlPath)).split(path.sep).join("/");
    icon = `${dirRel}/${icon.replace(/^\.\//, "")}`;
  }

  let updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  try {
    const stat = fs.statSync(htmlPath);
    updatedAt = stat.mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    // ignore
  }

  return {
    id: slug,
    name,
    description,
    href: relPath,
    category,
    runtime,
    icon,
    updatedAt,
  };
}

function iterToolHtmlFiles() {
  const files = [];
  if (!fs.existsSync(ROOT_DIR)) return files;

  const entries = fs.readdirSync(ROOT_DIR, { withFileTypes: true }).sort((a, b) =>
    a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  );

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    const fullPath = path.join(ROOT_DIR, entry.name);

    if (entry.isFile() && /\.(?:html|htm)$/i.test(entry.name)) {
      const lower = entry.name.toLowerCase();
      if (EXCLUDED_HTML_FILES.has(lower) || lower.startsWith("google")) continue;
      files.push(fullPath);
    } else if (entry.isDirectory() && !EXCLUDED_DIRS.has(entry.name.toLowerCase())) {
      const indexCandidate = path.join(fullPath, "index.html");
      const namedCandidate = path.join(fullPath, `${entry.name}.html`);
      if (fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile()) {
        files.push(indexCandidate);
      } else if (fs.existsSync(namedCandidate) && fs.statSync(namedCandidate).isFile()) {
        files.push(namedCandidate);
      } else {
        const subHtml = fs
          .readdirSync(fullPath)
          .filter((f) => f.toLowerCase().endsWith(".html") && !f.startsWith(".") && !f.startsWith("_") && f.toLowerCase() !== "404.html");
        if (subHtml.length === 1) {
          files.push(path.join(fullPath, subHtml[0]));
        }
      }
    }
  }
  return files;
}

function discoverTools() {
  const tools = iterToolHtmlFiles().map(extractToolInfo);
  tools.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return tools;
}

function syncManifest() {
  const tools = discoverTools();
  const comparable = tools.map(({ updatedAt: _u, ...rest }) => rest);
  const payloadJson = JSON.stringify(comparable, null, 2);
  const indented = payloadJson.replace(/\n/g, "\n    ");
  const replacementBlock =
    `${MANIFEST_START_MARKER}\n` +
    `  <script id="minor-tools-manifest">\n` +
    `    window.MINOR_TOOLS_MANIFEST = ${indented};\n` +
    `  </script>\n` +
    `  ${MANIFEST_END_MARKER}`;

  const indexPath = path.join(ROOT_DIR, "index.html");
  if (fs.existsSync(indexPath)) {
    try {
      const existing = fs.readFileSync(indexPath, "utf-8");
      const startIdx = existing.indexOf(MANIFEST_START_MARKER);
      const endIdx = existing.indexOf(MANIFEST_END_MARKER);
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        const updated =
          existing.slice(0, startIdx) +
          replacementBlock +
          existing.slice(endIdx + MANIFEST_END_MARKER.length);
        if (updated !== existing) {
          fs.writeFileSync(indexPath, updated, "utf-8");
        }
      }
    } catch {
      // ignore write failures
    }
  }
  return tools;
}

// =============================================================================
// 2. PC DIAGNOSTICS TELEMETRY COLLECTORS
// =============================================================================

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf-8").trim();
  } catch {
    return "";
  }
}

function bytesToGb(numBytes) {
  if (numBytes == null || numBytes <= 0) return null;
  return Math.round((Number(numBytes) / 1024 ** 3) * 100) / 100;
}

function collectCpuInfo() {
  const cpus = os.cpus() || [];
  const logicalCores = cpus.length || 1;
  let model = (cpus[0]?.model || "").trim();
  let maxClockMhz = cpus[0]?.speed ? Math.round(cpus[0].speed) : null;
  let physicalCores = null;

  if (process.platform === "linux") {
    const cpuinfo = readTextSafe("/proc/cpuinfo");
    if (cpuinfo) {
      const corePairs = new Set();
      let curPhys = "0";
      for (const line of cpuinfo.split("\n")) {
        const idx = line.indexOf(":");
        if (idx === -1) continue;
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if ((k === "model name" || k === "Hardware" || k === "Processor") && v && !model) {
          model = v;
        } else if (k === "cpu MHz" && maxClockMhz == null) {
          const parsed = parseFloat(v);
          if (!Number.isNaN(parsed)) maxClockMhz = Math.round(parsed);
        } else if (k === "physical id") {
          curPhys = v;
        } else if (k === "core id") {
          corePairs.add(`${curPhys}:${v}`);
        }
      }
      if (corePairs.size > 0) physicalCores = corePairs.size;
    }
    const maxFreq = readTextSafe("/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq");
    if (/^\d+$/.test(maxFreq)) {
      maxClockMhz = Math.round(parseInt(maxFreq, 10) / 1000);
    }
  }

  return {
    model: model || `${os.arch()} Processor`,
    architecture: os.arch() || "Unknown",
    logicalCores,
    physicalCores: physicalCores || logicalCores,
    maxClockMhz,
  };
}

function collectMemoryInfo() {
  let totalBytes = os.totalmem();
  let availBytes = os.freemem();

  if (process.platform === "linux") {
    const meminfo = readTextSafe("/proc/meminfo");
    if (meminfo) {
      const vals = {};
      for (const line of meminfo.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
          vals[parts[0].replace(/:$/, "")] = parseInt(parts[1], 10) * 1024;
        }
      }
      if (vals.MemTotal) totalBytes = vals.MemTotal;
      if (vals.MemAvailable || vals.MemFree) availBytes = vals.MemAvailable || vals.MemFree;
    }
  }

  const usedBytes = totalBytes && availBytes != null ? Math.max(0, totalBytes - availBytes) : null;
  const usedPercent =
    totalBytes && usedBytes != null ? Math.round((usedBytes / totalBytes) * 1000) / 10 : null;

  return {
    totalGb: bytesToGb(totalBytes),
    availableGb: bytesToGb(availBytes),
    usedGb: bytesToGb(usedBytes),
    usedPercent,
  };
}

function collectStorageInfo() {
  const drives = [];
  try {
    const stat = fs.statfsSync("/");
    const total = stat.blocks * stat.bsize;
    const free = stat.bavail * stat.bsize;
    const used = Math.max(0, total - free);
    if (total > 0) {
      let mediaType = "Storage Volume";
      if (process.platform === "linux" && fs.existsSync("/sys/block")) {
        try {
          for (const dev of fs.readdirSync("/sys/block").sort()) {
            if (dev.startsWith("loop") || dev.startsWith("ram") || dev.startsWith("sr")) continue;
            const rot = readTextSafe(`/sys/block/${dev}/queue/rotational`);
            if (rot === "0") {
              mediaType = dev.startsWith("nvme") ? "NVMe / SSD" : "SSD";
              break;
            } else if (rot === "1") {
              mediaType = "HDD (Rotational)";
              break;
            }
          }
        } catch {
          // ignore
        }
      }
      drives.push({
        mount: "/",
        totalGb: bytesToGb(total),
        usedGb: bytesToGb(used),
        freeGb: bytesToGb(free),
        usedPercent: Math.round((used / total) * 1000) / 10,
        type: mediaType,
      });
    }
  } catch {
    // ignore
  }
  return drives;
}

function collectBatteryInfo() {
  if (process.platform === "linux" && fs.existsSync("/sys/class/power_supply")) {
    try {
      const bats = fs
        .readdirSync("/sys/class/power_supply")
        .filter((d) => d.startsWith("BAT"))
        .sort();
      if (bats.length > 0) {
        const batDir = `/sys/class/power_supply/${bats[0]}`;
        const status = readTextSafe(`${batDir}/status`) || "Unknown";
        const capStr = readTextSafe(`${batDir}/capacity`);
        const cyclesStr = readTextSafe(`${batDir}/cycle_count`);
        const fullRaw = readTextSafe(`${batDir}/energy_full`) || readTextSafe(`${batDir}/charge_full`);
        const designRaw =
          readTextSafe(`${batDir}/energy_full_design`) || readTextSafe(`${batDir}/charge_full_design`);

        let healthPercent = null;
        if (/^\d+$/.test(fullRaw) && /^\d+$/.test(designRaw) && parseInt(designRaw, 10) > 0) {
          healthPercent = Math.round(Math.min(100, (parseInt(fullRaw, 10) / parseInt(designRaw, 10)) * 100) * 10) / 10;
        }
        return {
          present: true,
          percent: /^\d+$/.test(capStr) ? parseInt(capStr, 10) : null,
          charging: status.toLowerCase() === "charging" || status.toLowerCase() === "full",
          status,
          healthPercent,
          cycleCount: /^\d+$/.test(cyclesStr) && parseInt(cyclesStr, 10) > 0 ? parseInt(cyclesStr, 10) : null,
        };
      }
    } catch {
      // ignore
    }
  }
  return {
    present: false,
    percent: null,
    charging: null,
    status: "No battery detected (Desktop or VM)",
    healthPercent: null,
    cycleCount: null,
  };
}

function collectThermalAndNetwork() {
  let cpuTempCelsius = null;
  if (process.platform === "linux" && fs.existsSync("/sys/class/thermal")) {
    try {
      const zones = fs
        .readdirSync("/sys/class/thermal")
        .filter((z) => z.startsWith("thermal_zone"))
        .sort();
      for (const zone of zones) {
        const raw = readTextSafe(`/sys/class/thermal/${zone}/temp`);
        if (/^\d+$/.test(raw)) {
          const n = parseInt(raw, 10);
          const val = n > 1000 ? n / 1000 : n;
          if (val >= 15 && val <= 115) {
            cpuTempCelsius = Math.round(val * 10) / 10;
            break;
          }
        }
      }
    } catch {
      // ignore
    }
  }

  let localIp = "127.0.0.1";
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === "IPv4" && !info.internal) {
        localIp = info.address;
        break;
      }
    }
    if (localIp !== "127.0.0.1") break;
  }

  return {
    cpuTempCelsius,
    hostname: os.hostname(),
    localIp,
  };
}

function collectFullHardwareSnapshot(isLocalMachine) {
  const envInfo = collectThermalAndNetwork();
  return {
    ok: true,
    isLocalMachine,
    collectedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    os: {
      system: os.type(),
      release: os.release(),
      version: os.version ? os.version() : os.release(),
      platform: `${os.platform()}-${os.release()}-${os.arch()}`,
      hostname: envInfo.hostname,
      nodeVersion: process.version,
    },
    cpu: collectCpuInfo(),
    memory: collectMemoryInfo(),
    storage: collectStorageInfo(),
    battery: collectBatteryInfo(),
    thermals: {
      cpuTempCelsius: envInfo.cpuTempCelsius,
    },
    network: {
      localIp: envInfo.localIp,
    },
  };
}

function generateNetprobeBuffer(sizeKb = 256) {
  const clampedKb = Math.max(1, Math.min(4096, Number.isFinite(sizeKb) ? Math.floor(sizeKb) : 256));
  const targetLen = clampedKb * 1024;
  const pattern = Buffer.from("MinorToolsDiagnosticsNetProbe0123456789ABCDEF");
  const out = Buffer.allocUnsafe(targetLen);
  for (let offset = 0; offset < targetLen; offset += pattern.length) {
    pattern.copy(out, offset, 0, Math.min(pattern.length, targetLen - offset));
  }
  return out;
}

// =============================================================================
// 3. NONSTOP SONG FINDER BACKEND (IN-MEMORY JOBS, OAUTH, PUBLIC ENRICHMENT)
// =============================================================================

const SESSION_COOKIE_NAME = "nf_session";
const SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const PROVIDER_SPECS = {
  spotify: {
    label: "Spotify",
    auth_type: "oauth2",
    env_id: ["SPOTIFY_CLIENT_ID"],
    env_secret: ["SPOTIFY_CLIENT_SECRET"],
    env_redirect: ["SPOTIFY_REDIRECT_URI"],
    callback_path: "/api/spotify/callback",
    authorize_url: "https://accounts.spotify.com/authorize",
    token_url: "https://accounts.spotify.com/api/token",
    scope: "playlist-modify-public playlist-modify-private user-read-currently-playing user-read-playback-state",
    use_pkce: true,
  },
  youtube: {
    label: "YouTube Music",
    auth_type: "oauth2",
    env_id: ["YOUTUBE_CLIENT_ID", "GOOGLE_CLIENT_ID"],
    env_secret: ["YOUTUBE_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET"],
    env_redirect: ["YOUTUBE_REDIRECT_URI"],
    callback_path: "/api/apps/youtube/callback",
    authorize_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/youtube",
    use_pkce: true,
  },
  apple_music: {
    label: "Apple Music",
    auth_type: "musickit",
    env_token: ["APPLE_MUSIC_DEVELOPER_TOKEN"],
    callback_path: "",
  },
  soundcloud: {
    label: "SoundCloud",
    auth_type: "oauth2",
    env_id: ["SOUNDCLOUD_CLIENT_ID"],
    env_secret: ["SOUNDCLOUD_CLIENT_SECRET"],
    env_redirect: ["SOUNDCLOUD_REDIRECT_URI"],
    callback_path: "/api/apps/soundcloud/callback",
    authorize_url: "https://secure.soundcloud.com/authorize",
    token_url: "https://secure.soundcloud.com/oauth/token",
    scope: "",
    use_pkce: true,
  },
  deezer: {
    label: "Deezer",
    auth_type: "oauth2",
    env_id: ["DEEZER_APP_ID", "DEEZER_CLIENT_ID"],
    env_secret: ["DEEZER_SECRET_KEY", "DEEZER_CLIENT_SECRET"],
    env_redirect: ["DEEZER_REDIRECT_URI"],
    callback_path: "/api/apps/deezer/callback",
    authorize_url: "https://connect.deezer.com/oauth/auth.php",
    token_url: "https://connect.deezer.com/oauth/access_token.php",
    scope: "basic_access,manage_library",
    use_pkce: false,
  },
  tidal: {
    label: "TIDAL",
    auth_type: "oauth2",
    env_id: ["TIDAL_CLIENT_ID"],
    env_secret: ["TIDAL_CLIENT_SECRET"],
    env_redirect: ["TIDAL_REDIRECT_URI"],
    callback_path: "/api/apps/tidal/callback",
    authorize_url: "https://login.tidal.com/authorize",
    token_url: "https://auth.tidal.com/v1/oauth2/token",
    scope: "user.read playlists.read playlists.write",
    use_pkce: true,
  },
};

const JOBS = new Map();
const USER_SESSIONS = new Map();
const OAUTH_STATES = new Map();
const LOCAL_APP_CONFIGS = new Map();

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [sid, sess] of USER_SESSIONS.entries()) {
    if (now - (sess.created_at || 0) > SESSION_MAX_AGE_MS) {
      USER_SESSIONS.delete(sid);
    }
  }
  for (const [state, info] of OAUTH_STATES.entries()) {
    if (now - (info.created_at || 0) > 10 * 60 * 1000) {
      OAUTH_STATES.delete(state);
    }
  }
}

function getOrCreateSession(sid) {
  cleanupExpiredSessions();
  if (!USER_SESSIONS.has(sid)) {
    USER_SESSIONS.set(sid, { created_at: Date.now(), providers: {} });
  }
  return USER_SESSIONS.get(sid);
}

function firstEnv(names) {
  for (const name of names || []) {
    const val = (process.env[name] || "").trim();
    if (val) return val;
  }
  return "";
}

function getReqBase(req) {
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "http").toString().split(",")[0].trim();
  const host = (req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`).toString().split(",")[0].trim();
  return `${proto}://${host}`.replace(/\/+$/, "");
}

function getReqSid(req, explicitSid = "") {
  return (explicitSid || req.cookies?.[SESSION_COOKIE_NAME] || req.headers["x-session-id"] || "").toString().trim() || null;
}

function setSessionCookie(res, req, sid) {
  const isHttps =
    req.secure || (req.headers["x-forwarded-proto"] || "").toString().includes("https");
  res.cookie(SESSION_COOKIE_NAME, sid, {
    maxAge: SESSION_MAX_AGE_MS,
    httpOnly: true,
    sameSite: isHttps ? "none" : "lax",
    secure: isHttps,
  });
}

function getProviderCredentials(provider, baseUrl) {
  const spec = PROVIDER_SPECS[provider];
  if (!spec) {
    const err = new Error(`Unsupported provider '${provider}'.`);
    err.statusCode = 404;
    throw err;
  }
  const saved = LOCAL_APP_CONFIGS.get(provider) || {};
  const publicBase = ((process.env.PUBLIC_URL || "").trim() || baseUrl).replace(/\/+$/, "");

  if (spec.auth_type === "musickit") {
    const envTok = firstEnv(spec.env_token);
    const devToken = envTok || saved.developer_token || "";
    return {
      auth_type: "musickit",
      developer_token: devToken,
      configured: Boolean(devToken),
      managed_by_env: Boolean(envTok),
      redirect_uri: "",
    };
  }

  const envId = firstEnv(spec.env_id);
  const envSecret = firstEnv(spec.env_secret);
  const envRedirect = firstEnv(spec.env_redirect);

  const clientId = envId || saved.client_id || "";
  const clientSecret = envSecret || saved.client_secret || "";
  const redirectUri = envRedirect || saved.redirect_uri || `${publicBase}${spec.callback_path}`;

  return {
    auth_type: "oauth2",
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    configured: Boolean(clientId && clientSecret),
    managed_by_env: Boolean(envId && envSecret),
  };
}

function getAllAppsStatus(sid, baseUrl) {
  cleanupExpiredSessions();
  const sess = sid ? USER_SESSIONS.get(sid) : null;
  const sessProviders = sess?.providers || {};
  const providersOut = {};
  let connectedCount = 0;

  for (const [pid, spec] of Object.entries(PROVIDER_SPECS)) {
    const creds = getProviderCredentials(pid, baseUrl);
    const pSess = sessProviders[pid] || {};
    const isConnected = Boolean(pSess.access_token);
    if (isConnected) connectedCount += 1;
    providersOut[pid] = {
      id: pid,
      label: spec.label,
      auth_type: spec.auth_type,
      configured: creds.configured,
      managed_by_env: creds.managed_by_env,
      connected: isConnected,
      user_name: pSess.user_name || "",
      redirect_uri: creds.redirect_uri,
    };
  }

  return {
    ok: true,
    connected_count: connectedCount,
    providers: providersOut,
  };
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanSearchTerms(artist = "", title = "") {
  const lowerArtist = artist.trim().toLowerCase();
  const cleanArtist =
    lowerArtist === "unknown artist" || lowerArtist === "unknown" || lowerArtist === "various artists"
      ? ""
      : artist.trim();
  const cleanTitle = title
    .replace(/\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyrics?|hd|hq|4k)[\)\]]/gi, "")
    .trim();
  return [cleanArtist, cleanTitle || title.trim()];
}

function makeSongKey(artist, title) {
  const a = artist.trim().toLowerCase() === "unknown artist" ? "" : artist;
  return `${a} ${title}`.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function formatTimestamp(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function splitArtistAndTitle(rawText) {
  let cleaned = rawText.replace(/^\s*\d+[\.\)]\s*/, "").trim();
  cleaned = cleaned.replace(/^[-–—:|•\s]+|[-–—:|•\s]+$/g, "");
  for (const sep of [" - ", " – ", " — ", " | "]) {
    if (cleaned.includes(sep)) {
      const idx = cleaned.indexOf(sep);
      const artist = cleaned.slice(0, idx).trim();
      const title = cleaned.slice(idx + sep.length).trim();
      if (artist && title) return [artist, title];
    }
  }
  return ["Unknown Artist", cleaned];
}

function parseTracklistFromDescription(description) {
  if (!description) return [];
  const songs = [];
  const seen = new Set();
  const startPattern = /^\s*[\[\(]?(\d{1,2}:\d{2}(?::\d{2})?)[\]\)]?\s*[-–—:|]?\s*(.+?)\s*$/;
  const endPattern = /^\s*(.+?)\s*[-–—:|]?\s*[\[\(](\d{1,2}:\d{2}(?::\d{2})?)[\]\)]\s*$/;

  for (const line of description.split(/\r?\n/)) {
    const stripped = line.trim();
    let ts = "";
    let rawLabel = "";
    const m1 = stripped.match(startPattern);
    if (m1) {
      ts = m1[1];
      rawLabel = m1[2];
    } else {
      const m2 = stripped.match(endPattern);
      if (m2) {
        rawLabel = m2[1];
        ts = m2[2];
      }
    }
    if (!ts || !rawLabel) continue;
    if (rawLabel.length < 3 || /^https?:\/\//i.test(rawLabel)) continue;
    if (["intro", "outro", "tracklist", "timestamps"].includes(rawLabel.trim().toLowerCase())) continue;

    const [artist, title] = splitArtistAndTitle(rawLabel);
    if (!title) continue;
    const key = makeSongKey(artist, title);
    if (seen.has(key)) continue;
    seen.add(key);
    songs.push({ artist, title, timestamp: ts });
  }
  return songs;
}

async function fetchJsonSafe(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        "User-Agent": "NonstopFinder/2.0 (+https://github.com/MinorTools)",
        Accept: "application/json",
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, text, data };
  } finally {
    clearTimeout(timer);
  }
}

async function enrichSingleSong(song) {
  const [artist, title] = cleanSearchTerms(song.artist || "", song.title || "");
  if (!title) return song;

  const term = artist ? `${artist} ${title}` : title;
  const enriched = { ...song };

  if (!enriched.apple_music_url || !enriched.preview_url) {
    try {
      const qs = new URLSearchParams({ media: "music", entity: "song", limit: "1", term });
      const { status, data } = await fetchJsonSafe(`https://itunes.apple.com/search?${qs}`, {}, 6000);
      const results = status === 200 && Array.isArray(data?.results) ? data.results : [];
      if (results.length > 0) {
        const hit = results[0];
        if (hit.trackViewUrl && !enriched.apple_music_url) enriched.apple_music_url = hit.trackViewUrl;
        if (hit.previewUrl && !enriched.preview_url) enriched.preview_url = hit.previewUrl;
        if (hit.artworkUrl100 && !enriched.artwork_url) enriched.artwork_url = hit.artworkUrl100;
        if (hit.collectionName && !enriched.album) enriched.album = hit.collectionName;
        if (!artist && hit.artistName && enriched.artist === "Unknown Artist") {
          enriched.artist = hit.artistName;
        }
      }
    } catch {
      // ignore network failure
    }
  }

  if (!enriched.deezer_url) {
    try {
      const qs = new URLSearchParams({ q: term, limit: "1" });
      const { status, data } = await fetchJsonSafe(`https://api.deezer.com/search?${qs}`, {}, 6000);
      const items = status === 200 && Array.isArray(data?.data) ? data.data : [];
      if (items.length > 0) {
        const hit = items[0];
        if (hit.link) enriched.deezer_url = hit.link;
        if (hit.preview && !enriched.preview_url) enriched.preview_url = hit.preview;
        if (hit.album?.cover_medium && !enriched.artwork_url) enriched.artwork_url = hit.album.cover_medium;
        if (hit.album?.title && !enriched.album) enriched.album = hit.album.title;
      }
    } catch {
      // ignore network failure
    }
  }

  return enriched;
}

async function enrichSongsBatch(songs) {
  const results = [];
  const batchSize = 5;
  for (let i = 0; i < songs.length; i += batchSize) {
    const chunk = songs.slice(i, i + batchSize);
    const enrichedChunk = await Promise.all(chunk.map((s) => enrichSingleSong(s)));
    results.push(...enrichedChunk);
  }
  return results;
}

async function extractWebpageTracklist(url) {
  try {
    const { status, text: htmlText } = await fetchJsonSafe(
      url,
      {
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
      },
      12000
    );
    if (status >= 400 || !htmlText) return { title: null, duration: null, songs: [] };

    let title = null;
    const ogTitle = htmlText.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    if (ogTitle) {
      title = decodeHtmlEntities(ogTitle[1]).trim();
    } else {
      const tMatch = htmlText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (tMatch) {
        title = decodeHtmlEntities(tMatch[1]).trim().replace(/\s*-\s*YouTube\s*$/i, "");
      }
    }

    let duration = null;
    const durMatch = htmlText.match(/"lengthSeconds"\s*:\s*"(\d+)"/);
    if (durMatch) duration = Number(durMatch[1]);

    const descMatch = htmlText.match(/"shortDescription"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (descMatch) {
      try {
        const descText = JSON.parse(`"${descMatch[1]}"`);
        const songs = parseTracklistFromDescription(descText);
        if (songs.length >= 2) return { title, duration, songs };
      } catch {
        // ignore JSON parse errors
      }
    }

    const metaDesc = htmlText.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    if (metaDesc) {
      const songs = parseTracklistFromDescription(decodeHtmlEntities(metaDesc[1]));
      if (songs.length >= 2) return { title, duration, songs };
    }

    return { title, duration, songs: [] };
  } catch {
    return { title: null, duration: null, songs: [] };
  }
}

function createJob(sourceLabel, sourceUrl = "") {
  const jobId = crypto.randomBytes(5).toString("hex");
  const now = new Date();
  const createdAt = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  const job = {
    id: jobId,
    status: "queued",
    message: "Starting scan...",
    source_name: sourceLabel,
    source_url: sourceUrl,
    duration_label: "",
    current_step: 0,
    total_steps: 0,
    percent: 0,
    eta_seconds: null,
    eta_label: "",
    songs: [],
    error: null,
    fallback_upload: false,
    cancel_requested: false,
    created_at: createdAt,
  };
  JOBS.set(jobId, job);
  return jobId;
}

async function runUrlScanJob(jobId, url) {
  const job = JOBS.get(jobId);
  if (!job) return;

  try {
    job.status = "downloading";
    job.message = "Checking link for an existing tracklist...";
    job.eta_label = "Checking...";

    const { title, duration, songs } = await extractWebpageTracklist(url);
    if (job.cancel_requested) {
      job.status = "cancelled";
      job.message = "Scan cancelled.";
      return;
    }

    if (title) job.source_name = title;
    if (duration) job.duration_label = formatTimestamp(duration);

    if (songs.length > 0) {
      job.songs = songs;
      job.percent = 95;
      job.message = `Found ${songs.length} songs! Matching third-party previews & links...`;
      job.songs = await enrichSongsBatch(songs);
      job.status = "done";
      job.percent = 100;
      job.eta_seconds = 0;
      job.eta_label = "Instant match!";
      job.message = `Done! Found ${job.songs.length} songs instantly from the mix tracklist.`;
      return;
    }

    job.status = "error";
    job.eta_seconds = null;
    job.eta_label = "";
    job.error = "No timestamped tracklist was found in this link's description.";
    job.message =
      "No timestamped tracklist was found in this video/mix description. Native audio fingerprinting (yt-dlp/FFmpeg/Shazam) is unavailable in this Node.js cloud environment — try a mix link that includes timestamps in its description.";
  } catch (err) {
    job.status = "error";
    job.eta_seconds = null;
    job.eta_label = "";
    job.error = err.message || String(err);
    job.message = `Something went wrong: ${job.error}`;
  }
}

// =============================================================================
// 4. EXPRESS APP & ROUTES
// =============================================================================

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.set("trust proxy", true);
app.use(cookieParser());

// CORS middleware matching original server.py
app.use((req, res, next) => {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Session-Id");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Raw body parser specifically for netprobe upload test
app.post(
  "/api/diagnostics/netprobe",
  express.raw({ type: "*/*", limit: "16mb" }),
  (req, res) => {
    const receivedBytes = Buffer.isBuffer(req.body) ? req.body.length : 0;
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, receivedBytes, ts: Date.now() / 1000 });
  }
);

// Standard JSON & URL-encoded body parsing for all other routes
app.use(express.json({ limit: "8mb" }));
app.use(express.urlencoded({ extended: true }));

// --- Hub Routes ---

app.get("/", (_req, res) => {
  const indexFile = path.join(ROOT_DIR, "index.html");
  if (!fs.existsSync(indexFile)) {
    return res.status(404).send("index.html not found.");
  }
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(indexFile);
});

app.get("/api/tools", (_req, res) => {
  const tools = syncManifest();
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, source: "live-server", tools });
});

app.get("/api/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    mode: "express",
    mountedTools: ["pc_diagnostics.html", "nonstop_song_finder.html"],
  });
});

app.get("/favicon.ico", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.type("image/svg+xml").send(DEFAULT_FAVICON_SVG);
});

// --- PC Diagnostics Routes ---

app.get("/api/diagnostics/hardware", (req, res) => {
  const ip = req.ip || "";
  const isLocal =
    (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") && !process.env.K_SERVICE;
  const snapshot = collectFullHardwareSnapshot(isLocal);
  res.setHeader("Cache-Control", "no-store");
  res.json(snapshot);
});

app.get("/api/diagnostics/netprobe", (req, res) => {
  const kb = parseInt(String(req.query.kb || "256"), 10);
  const payload = generateNetprobeBuffer(Number.isNaN(kb) ? 256 : kb);
  res.setHeader("Cache-Control", "no-store");
  res.type("application/octet-stream").send(payload);
});

// --- Nonstop Song Finder Routes ---

app.post("/api/scan/url", (req, res) => {
  const url = String(req.body?.url || "").trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return res.status(400).json({ detail: "Please enter a valid http:// or https:// link." });
  }
  const lower = url.toLowerCase();
  if (
    ["open.spotify.com", "spotify.com", "music.apple.com", "tidal.com", "deezer.com"].some((b) =>
      lower.includes(b)
    )
  ) {
    return res.status(400).json({
      detail: "Streaming catalog links cannot be scanned. Paste a DJ mix link from YouTube, SoundCloud, or Mixcloud.",
    });
  }
  const jobId = createJob(url, url);
  runUrlScanJob(jobId, url).catch(() => {});
  res.json({ job_id: jobId });
});

app.post("/api/scan/file", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ detail: "No file selected." });
  }
  const jobId = createJob(path.parse(req.file.originalname).name || "Uploaded Mix");
  const job = JOBS.get(jobId);
  job.status = "error";
  job.error = "Audio fingerprinting requires native FFmpeg & Shazamio binaries.";
  job.message =
    "Local audio file fingerprinting is not available in this Node.js cloud environment. Try scanning a YouTube, SoundCloud, or Mixcloud link that includes a tracklist in its description.";
  res.json({ job_id: jobId });
});

app.get("/api/jobs/:jobId", (req, res) => {
  const job = JOBS.get(req.params.jobId);
  if (!job) return res.status(404).json({ detail: "Scan job not found." });
  res.json(job);
});

app.post("/api/jobs/:jobId/cancel", (req, res) => {
  const job = JOBS.get(req.params.jobId);
  if (!job) return res.status(404).json({ detail: "Scan job not found." });
  job.cancel_requested = true;
  res.json({ ok: true });
});

app.post("/api/tracks/enrich", async (req, res) => {
  const songs = Array.isArray(req.body?.songs) ? req.body.songs.slice(0, 150) : [];
  const enriched = await enrichSongsBatch(songs);
  res.json({ ok: true, songs: enriched });
});

// Multi-Provider Status & Session Management

app.get("/api/apps/status", (req, res) => {
  res.json(getAllAppsStatus(getReqSid(req), getReqBase(req)));
});

app.get("/api/spotify/status", (req, res) => {
  const all = getAllAppsStatus(getReqSid(req), getReqBase(req));
  res.json(all.providers.spotify);
});

app.post("/api/apps/disconnect-all", (req, res) => {
  const sid = getReqSid(req);
  if (sid) USER_SESSIONS.delete(sid);
  res.clearCookie(SESSION_COOKIE_NAME);
  res.json({ ok: true, deleted: true });
});

app.get("/api/apps/apple_music/developer-token", (req, res) => {
  if (req.query.consent !== "accepted") {
    return res.status(400).json({ detail: "Consent required before initializing Apple MusicKit." });
  }
  const creds = getProviderCredentials("apple_music", getReqBase(req));
  if (!creds.configured) {
    return res.status(400).json({ detail: "Apple Music Developer Token is not configured yet." });
  }
  res.json({ ok: true, developer_token: creds.developer_token });
});

app.post("/api/apps/apple_music/connect", (req, res) => {
  const consent = String(req.body?.consent || "");
  const musicUserToken = String(req.body?.music_user_token || "").trim();
  if (consent !== "accepted") {
    return res.status(400).json({ detail: "You must accept the End-User Agreement & Privacy Policy." });
  }
  if (!musicUserToken) {
    return res.status(400).json({ detail: "Missing Apple Music user token." });
  }
  const sid = getReqSid(req) || crypto.randomBytes(24).toString("base64url");
  const entry = getOrCreateSession(sid);
  entry.providers.apple_music = {
    access_token: musicUserToken,
    refresh_token: "",
    expires_at: Date.now() + SESSION_MAX_AGE_MS,
    user_id: "apple_music_user",
    user_name: "Apple Music User",
    extra: {},
  };
  setSessionCookie(res, req, sid);
  res.json({ ok: true, session_id: sid, user_name: "Apple Music User" });
});

function handleProviderSetup(provider, req, res) {
  try {
    const creds = getProviderCredentials(provider, getReqBase(req));
    if (creds.managed_by_env) {
      return res.status(403).json({
        detail: "Credentials for this app are managed securely by server env vars.",
      });
    }
    if (creds.auth_type === "musickit") {
      const tok = String(req.body?.developer_token || "").trim();
      if (!tok) {
        return res.status(400).json({ detail: "Apple Music Developer Token (JWT) is required." });
      }
      LOCAL_APP_CONFIGS.set(provider, { developer_token: tok });
    } else {
      const cid = String(req.body?.client_id || "").trim();
      const sec = String(req.body?.client_secret || "").trim();
      if (!cid || !sec) {
        return res.status(400).json({ detail: "Both Client ID and Client Secret are required." });
      }
      LOCAL_APP_CONFIGS.set(provider, {
        client_id: cid,
        client_secret: sec,
        redirect_uri: String(req.body?.redirect_uri || "").trim() || creds.redirect_uri,
      });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.statusCode || 400).json({ detail: err.message });
  }
}

function handleProviderLogin(provider, req, res) {
  try {
    const consent = String(req.query.consent || "");
    if (consent !== "accepted") {
      return res
        .status(400)
        .send("<h3>You must accept the End-User Agreement & Privacy Policy before connecting an account.</h3>");
    }
    const spec = PROVIDER_SPECS[provider];
    if (!spec || spec.auth_type !== "oauth2") {
      return res.status(400).send(`<h3>OAuth redirect login is not supported for '${escapeHtml(provider)}'.</h3>`);
    }
    const creds = getProviderCredentials(provider, getReqBase(req));
    if (!creds.configured) {
      return res
        .status(400)
        .send(`<h3>${escapeHtml(spec.label)} developer keys are not configured on this server yet.</h3>`);
    }

    const sid = getReqSid(req, String(req.query.sid || "")) || crypto.randomBytes(24).toString("base64url");
    const stateToken = crypto.randomBytes(22).toString("base64url");
    const verifier = crypto.randomBytes(48).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

    OAUTH_STATES.set(stateToken, {
      session_id: sid,
      provider,
      code_verifier: verifier,
      redirect_uri: creds.redirect_uri,
      created_at: Date.now(),
    });

    const params = new URLSearchParams();
    if (provider === "deezer") {
      params.set("app_id", creds.client_id);
      params.set("redirect_uri", creds.redirect_uri);
      params.set("perms", spec.scope);
      params.set("state", stateToken);
    } else {
      params.set("client_id", creds.client_id);
      params.set("response_type", "code");
      params.set("redirect_uri", creds.redirect_uri);
      params.set("state", stateToken);
      if (spec.scope) params.set("scope", spec.scope);
      if (spec.use_pkce) {
        params.set("code_challenge", challenge);
        params.set("code_challenge_method", "S256");
      }
      if (provider === "spotify") params.set("show_dialog", "true");
      if (provider === "youtube") {
        params.set("access_type", "offline");
        params.set("prompt", "consent");
      }
    }

    res.redirect(`${spec.authorize_url}?${params.toString()}`);
  } catch (err) {
    res.status(err.statusCode || 400).send(`<h3>${escapeHtml(err.message)}</h3>`);
  }
}

async function handleProviderCallback(provider, req, res) {
  const spec = PROVIDER_SPECS[provider];
  const label = spec ? spec.label : provider;
  const code = String(req.query.code || "");
  const state = String(req.query.state || "");
  const error = String(req.query.error || "");

  if (error || !code || !state) {
    return res
      .status(400)
      .send(`<h3>${escapeHtml(label)} connection was cancelled or failed (${escapeHtml(error || "missing code")}).</h3>`);
  }

  const stateInfo = OAUTH_STATES.get(state);
  OAUTH_STATES.delete(state);
  if (!stateInfo || stateInfo.provider !== provider) {
    return res.status(400).send("<h3>Login state expired or invalid. Please try connecting again.</h3>");
  }

  try {
    const creds = getProviderCredentials(provider, getReqBase(req));
    const redirectUri = stateInfo.redirect_uri || creds.redirect_uri;
    let accessToken = "";
    let refreshToken = "";
    let expiresIn = 3600;

    if (provider === "deezer") {
      const qs = new URLSearchParams({
        app_id: creds.client_id,
        secret: creds.client_secret,
        code,
        output: "json",
      });
      const { status, text, data } = await fetchJsonSafe(`${spec.token_url}?${qs}`, {}, 12000);
      if (status !== 200) throw new Error(`Could not complete Deezer sign-in: ${text}`);
      accessToken = data?.access_token || new URLSearchParams(text).get("access_token") || "";
      expiresIn = Number(data?.expires || new URLSearchParams(text).get("expires") || 3600);
    } else {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: creds.client_id,
        client_secret: creds.client_secret,
      });
      if (spec.use_pkce && stateInfo.code_verifier) {
        form.set("code_verifier", stateInfo.code_verifier);
      }
      const { status, text, data } = await fetchJsonSafe(
        spec.token_url,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: form.toString(),
        },
        12000
      );
      if (status !== 200 || !data?.access_token) {
        throw new Error(`Could not complete ${label} sign-in: ${text}`);
      }
      accessToken = data.access_token;
      refreshToken = data.refresh_token || "";
      expiresIn = Number(data.expires_in || 3600);
    }

    const entry = getOrCreateSession(stateInfo.session_id);
    entry.providers[provider] = {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: Date.now() + expiresIn * 1000,
      user_id: "",
      user_name: `${label} User`,
      extra: {},
    };

    setSessionCookie(res, req, stateInfo.session_id);
    res.send(
      `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:32px;text-align:center;">` +
        `<h2>Connected to ${escapeHtml(label)}</h2>` +
        `<p>You can close this window and return to Nonstop Finder.</p>` +
        `<script>if(window.opener){window.opener.postMessage({type:"nf-oauth-complete",provider:${JSON.stringify(
          provider
        )},session_id:${JSON.stringify(stateInfo.session_id)}},"*");}setTimeout(()=>window.close(),1200);</script>` +
        `</body></html>`
    );
  } catch (err) {
    res.status(400).send(`<h3>${escapeHtml(err.message)}</h3><p>No data was stored. You can close this tab.</p>`);
  }
}

function handleProviderDisconnect(provider, req, res) {
  const sid = getReqSid(req);
  if (sid && USER_SESSIONS.has(sid)) {
    delete USER_SESSIONS.get(sid).providers[provider];
  }
  res.json({ ok: true, deleted: true });
}

app.post("/api/apps/:provider/setup", (req, res) => handleProviderSetup(req.params.provider, req, res));
app.get("/api/apps/:provider/login", (req, res) => handleProviderLogin(req.params.provider, req, res));
app.get("/api/apps/:provider/callback", (req, res) => handleProviderCallback(req.params.provider, req, res));
app.post("/api/apps/:provider/disconnect", (req, res) => handleProviderDisconnect(req.params.provider, req, res));
app.post("/api/apps/:provider/create-playlist", (req, res) => {
  res.status(501).json({
    detail: `Direct playlist export for '${req.params.provider}' requires an active OAuth session configured with developer keys.`,
  });
});

// Backwards-compatible `/api/spotify/*` aliases
app.post("/api/spotify/setup", (req, res) => handleProviderSetup("spotify", req, res));
app.get("/api/spotify/login", (req, res) => handleProviderLogin("spotify", req, res));
app.get("/api/spotify/callback", (req, res) => handleProviderCallback("spotify", req, res));
app.post("/api/spotify/disconnect", (req, res) => handleProviderDisconnect("spotify", req, res));
app.post("/api/spotify/create-playlist", (_req, res) => {
  res.status(501).json({
    detail: "Direct Spotify playlist export requires an active Spotify OAuth session.",
  });
});

// =============================================================================
// 4. AMBIENT SCREENSAVER — MEDIA ARTWORK, SYNCED LYRICS & SPOTIFY NOW PLAYING
// =============================================================================

const ALLOWED_ART_HOST_SUFFIXES = [
  ".spotifycdn.com",
  ".scdn.co",
  ".mzstatic.com",
  ".wikimedia.org",
  ".tvmaze.com",
  ".shazam.com",
];

function isAllowedArtworkUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_ART_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
  } catch {
    return false;
  }
}

function upgradeItunesArt(url) {
  if (!url) return "";
  return String(url).replace(/\/\d+x\d+bb\./i, "/600x600bb.");
}

function parseLrcText(lrc) {
  if (!lrc || typeof lrc !== "string") return [];
  const lines = [];
  const timeRe = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const rawLine of lrc.split(/\r?\n/)) {
    const matches = [...rawLine.matchAll(timeRe)];
    if (!matches.length) continue;
    const text = rawLine.replace(timeRe, "").trim();
    for (const m of matches) {
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      const fracStr = (m[3] || "0").padEnd(3, "0").slice(0, 3);
      const timeSec = mins * 60 + secs + Number(fracStr) / 1000;
      lines.push({ time: Number(timeSec.toFixed(3)), text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

app.get("/api/screensaver/art-proxy", async (req, res) => {
  const rawUrl = String(req.query.url || "").trim();
  if (!rawUrl || !isAllowedArtworkUrl(rawUrl)) {
    return res.status(400).json({ error: "Unsupported artwork URL." });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const upstream = await fetch(rawUrl, {
      signal: controller.signal,
      headers: { "User-Agent": "MinorTools-Screensaver/1.0" },
    });
    if (!upstream.ok) {
      return res.status(upstream.status).send("Artwork unavailable.");
    }
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    if (!contentType.startsWith("image/")) {
      return res.status(400).send("Not an image.");
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.send(buf);
  } catch {
    return res.status(502).send("Artwork fetch failed.");
  } finally {
    clearTimeout(timer);
  }
});

app.get("/api/screensaver/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  const kind = String(req.query.kind || "song").trim().toLowerCase();
  if (!q) {
    return res.status(400).json({ error: "Query is required.", results: [] });
  }

  try {
    // 1. Spotify URL resolution via Spotify public oEmbed + iTunes enrichment
    if (/open\.spotify\.com\/(track|album|episode)/i.test(q)) {
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(q)}`;
      const { status, data } = await fetchJsonSafe(oembedUrl, {}, 8000);
      if (status === 200 && data?.title) {
        const spArt = String(data.thumbnail_url || "").replace("ab67616d00001e02", "ab67616d0000b273");
        let enriched = null;
        const itUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(data.title)}&media=music&entity=song&limit=3`;
        const itRes = await fetchJsonSafe(itUrl, {}, 8000);
        if (itRes.status === 200 && Array.isArray(itRes.data?.results) && itRes.data.results.length) {
          enriched = itRes.data.results[0];
        }
        return res.json({
          source: "Spotify",
          results: [
            {
              id: q,
              title: data.title,
              artist: enriched?.artistName || "Spotify Track",
              album: enriched?.collectionName || "Spotify",
              artwork: spArt || upgradeItunesArt(enriched?.artworkUrl100),
              durationSec: enriched?.trackTimeMillis ? Math.round(enriched.trackTimeMillis / 1000) : 210,
              previewUrl: enriched?.previewUrl || "",
              mediaType: "music",
              source: "Spotify",
            },
          ],
        });
      }
    }

    // 2. Apple Music URL resolution via iTunes Lookup API
    if (/music\.apple\.com\//i.test(q)) {
      let appleId = "";
      try {
        const u = new URL(q);
        appleId = u.searchParams.get("i") || "";
        if (!appleId) {
          const idMatch = u.pathname.match(/\/(\d{6,})\/?$/);
          if (idMatch) appleId = idMatch[1];
        }
      } catch {
        appleId = "";
      }
      if (appleId) {
        const lkUrl = `https://itunes.apple.com/lookup?id=${encodeURIComponent(appleId)}&entity=song`;
        const { status, data } = await fetchJsonSafe(lkUrl, {}, 8000);
        if (status === 200 && Array.isArray(data?.results) && data.results.length) {
          const tracks = data.results.filter((r) => r.wrapperType === "track" || r.kind === "song");
          const list = (tracks.length ? tracks : data.results).slice(0, 6).map((r) => ({
            id: String(r.trackId || r.collectionId || appleId),
            title: r.trackName || r.collectionName || "Apple Music Track",
            artist: r.artistName || "Apple Music",
            album: r.collectionName || "",
            artwork: upgradeItunesArt(r.artworkUrl100),
            durationSec: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : 210,
            previewUrl: r.previewUrl || "",
            mediaType: "music",
            source: "Apple Music",
          }));
          return res.json({ source: "Apple Music", results: list });
        }
      }
    }

    // 3. Movies & TV Shows search via Wikimedia (real theatrical posters) + TVMaze (series posters)
    if (kind === "movie") {
      const [wikiRes, tvRes] = await Promise.all([
        fetchJsonSafe(
          `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
            `${q} film`
          )}&gsrlimit=6&prop=pageimages|description&pilicense=any&piprop=thumbnail&pithumbsize=700&format=json`,
          { headers: { "User-Agent": "MinorTools-Screensaver/1.0" } },
          7000
        ),
        fetchJsonSafe(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`, {}, 6000),
      ]);

      const results = [];
      const wikiPages = Object.values(wikiRes.data?.query?.pages || {}).sort((a, b) => (a.index || 99) - (b.index || 99));
      for (const p of wikiPages) {
        const img = p.thumbnail?.source || "";
        if (!img) continue;
        results.push({
          id: `wiki-${p.pageid}`,
          title: p.title,
          artist: p.description || "Feature Film",
          album: "Movie / Film",
          artwork: img,
          durationSec: 7200,
          previewUrl: "",
          mediaType: "movie",
          source: "Movies & Cinema",
        });
      }

      if (tvRes.status === 200 && Array.isArray(tvRes.data)) {
        for (const entry of tvRes.data.slice(0, 4)) {
          const show = entry.show;
          const img = show?.image?.original || show?.image?.medium || "";
          if (!show || !img) continue;
          const year = show.premiered ? show.premiered.slice(0, 4) : "";
          results.push({
            id: `tv-${show.id}`,
            title: show.name,
            artist: [year, ...(show.genres || []).slice(0, 2)].filter(Boolean).join(" · ") || "TV Series",
            album: show.network?.name || show.webChannel?.name || "Series",
            artwork: img,
            durationSec: (show.averageRuntime || 45) * 60,
            previewUrl: "",
            mediaType: "movie",
            source: "TV & Streaming",
          });
        }
      }

      return res.json({ source: "Movies & TV", results: results.slice(0, 8) });
    }

    // 4. General Song catalog search via Apple Music / iTunes public API
    const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&country=US&media=music&entity=song&limit=8`;
    const { status, data } = await fetchJsonSafe(searchUrl, {}, 8000);
    if (status !== 200 || !Array.isArray(data?.results)) {
      return res.json({ source: "Catalog", results: [] });
    }
    const results = data.results.map((r) => ({
      id: String(r.trackId || r.collectionId || Math.random()),
      title: r.trackName || r.collectionName || q,
      artist: r.artistName || "Unknown Artist",
      album: r.collectionName || r.primaryGenreName || "",
      artwork: upgradeItunesArt(r.artworkUrl100),
      durationSec: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : 210,
      previewUrl: r.previewUrl || "",
      mediaType: "music",
      source: "Apple Music / Catalog",
    }));
    return res.json({ source: "Apple Music", results });
  } catch (err) {
    return res.status(502).json({ error: err.message || "Media lookup failed.", results: [] });
  }
});

app.get("/api/screensaver/lyrics", async (req, res) => {
  const track = String(req.query.track || "").trim();
  const artist = String(req.query.artist || "").trim();
  const album = String(req.query.album || "").trim();
  const duration = Number(req.query.duration || 0);

  if (!track) {
    return res.status(400).json({ found: false, error: "Track name is required." });
  }

  const headers = { "User-Agent": "MinorTools-Screensaver/1.0 (https://github.com/Ian-kwagala/MinorTools)" };

  try {
    let best = null;

    // 1. Try exact LRCLIB /api/get when both track and artist are available
    if (artist) {
      const qs = new URLSearchParams({ track_name: track, artist_name: artist });
      if (album) qs.set("album_name", album);
      if (duration > 10) qs.set("duration", String(Math.round(duration)));
      const exact = await fetchJsonSafe(`https://lrclib.net/api/get?${qs}`, { headers }, 8000);
      if (exact.status === 200 && exact.data && (exact.data.syncedLyrics || exact.data.plainLyrics)) {
        best = exact.data;
      }
    }

    // 2. Fallback to LRCLIB /api/search (preferring entries with syncedLyrics)
    if (!best) {
      const qs = new URLSearchParams();
      if (artist) {
        qs.set("track_name", track);
        qs.set("artist_name", artist);
      } else {
        qs.set("q", track);
      }
      const search = await fetchJsonSafe(`https://lrclib.net/api/search?${qs}`, { headers }, 8000);
      if (search.status === 200 && Array.isArray(search.data) && search.data.length) {
        best =
          search.data.find((r) => r.syncedLyrics && !r.instrumental) ||
          search.data.find((r) => r.plainLyrics && !r.instrumental) ||
          search.data[0];
      }
    }

    // 3. Broad query fallback if artist mismatch prevented a hit
    if (!best && artist) {
      const broad = await fetchJsonSafe(
        `https://lrclib.net/api/search?q=${encodeURIComponent(`${track} ${artist}`)}`,
        { headers },
        8000
      );
      if (broad.status === 200 && Array.isArray(broad.data) && broad.data.length) {
        best =
          broad.data.find((r) => r.syncedLyrics && !r.instrumental) ||
          broad.data.find((r) => r.plainLyrics && !r.instrumental) ||
          broad.data[0];
      }
    }

    if (!best) {
      return res.json({ found: false, synced: false, lines: [], plain: "", instrumental: false });
    }

    const parsed = best.syncedLyrics ? parseLrcText(best.syncedLyrics) : [];
    return res.json({
      found: true,
      synced: parsed.length > 0,
      instrumental: Boolean(best.instrumental),
      trackName: best.trackName || track,
      artistName: best.artistName || artist,
      albumName: best.albumName || album,
      durationSec: Number(best.duration || duration || 0),
      lines: parsed,
      plain: best.plainLyrics || "",
    });
  } catch (err) {
    return res.status(502).json({ found: false, error: err.message || "Lyrics lookup failed." });
  }
});

app.get("/api/screensaver/spotify/now-playing", async (req, res) => {
  const sid = getReqSid(req);
  const sess = sid ? USER_SESSIONS.get(sid) : null;
  const sp = sess?.providers?.spotify;

  let configured = false;
  try {
    getProviderCredentials("spotify", getReqBase(req));
    configured = true;
  } catch {
    configured = false;
  }

  if (!sp || !sp.access_token) {
    return res.json({ connected: false, configured, playing: false, track: null });
  }

  try {
    const r = await fetchJsonSafe(
      "https://api.spotify.com/v1/me/player/currently-playing",
      { headers: { Authorization: `Bearer ${sp.access_token}` } },
      8000
    );
    if (r.status === 204 || !r.data || !r.data.item) {
      return res.json({ connected: true, configured, playing: false, track: null });
    }
    if (r.status === 401) {
      delete sess.providers.spotify;
      return res.json({ connected: false, configured, playing: false, track: null, expired: true });
    }
    const item = r.data.item;
    const images = item.album?.images || [];
    const artwork = images[0]?.url || "";
    return res.json({
      connected: true,
      configured,
      playing: Boolean(r.data.is_playing),
      progressMs: Number(r.data.progress_ms || 0),
      track: {
        id: item.id || "",
        title: item.name || "",
        artist: (item.artists || []).map((a) => a.name).join(", "),
        album: item.album?.name || "",
        artwork,
        durationSec: Math.round((item.duration_ms || 0) / 1000),
        mediaType: "music",
        source: "Spotify Live",
      },
    });
  } catch (err) {
    return res.status(502).json({ connected: true, configured, playing: false, error: err.message });
  }
});

// Live Audio Recognition (Shazam WASM fingerprinting — identifies any playing song + exact playback offset)
async function queryShazamSignature(uri, samplems) {
  const uuid1 = crypto.randomUUID().toUpperCase();
  const uuid2 = crypto.randomUUID().toUpperCase();
  const url =
    `https://amp.shazam.com/discovery/v5/en/US/iphone/-/tag/${uuid1}/${uuid2}` +
    `?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&hubv5minorversion=v5.1&hidelb=true&video=v3`;

  const resp = await fetchJsonSafe(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Shazam/3685 CFNetwork/1197 Darwin/20.0.0",
        "Accept-Language": "en-US",
      },
      body: JSON.stringify({
        geolocation: { altitude: 300, latitude: 45, longitude: 2 },
        signature: { samplems, timestamp: Date.now(), uri },
        timestamp: Date.now(),
        timezone: "America/Chicago",
      }),
    },
    10000
  );
  if (resp.status !== 200 || !resp.data?.track) return null;

  const t = resp.data.track;
  const match = Array.isArray(resp.data.matches) ? resp.data.matches[0] : null;
  let album = "";
  const sections = Array.isArray(t.sections) ? t.sections : [];
  for (const sec of sections) {
    if (Array.isArray(sec.metadata)) {
      const alb = sec.metadata.find((m) => String(m.title || "").toLowerCase() === "album");
      if (alb?.text) {
        album = alb.text;
        break;
      }
    }
  }
  const rawArt = t.images?.coverarthq || t.images?.coverart || "";
  const hdArt = rawArt.replace(/\/\d+x\d+cc\./i, "/600x600cc.");

  return {
    id: String(t.key || ""),
    title: t.title || "",
    artist: t.subtitle || "",
    album,
    artwork: hdArt,
    offsetSec: Number(match?.offset || 0),
  };
}

function decodeMediaTo16kFloat32(rawBuf) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "ffmpeg",
      ["-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 6000 },
      (err, stdout) => {
        if (err) return reject(err);
        if (!stdout || stdout.byteLength < 16000) {
          return reject(new Error("Decoded audio too short."));
        }
        const count = Math.floor(stdout.byteLength / 4);
        const f32 = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          f32[i] = stdout.readFloatLE(i * 4);
        }
        resolve(f32);
      }
    );
    child.stdin.on("error", () => {});
    child.stdin.end(rawBuf);
  });
}

function normalizeAndMeasurePcm(f32) {
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < f32.length; i++) {
    const v = f32[i];
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, f32.length));
  // Normalize quiet speaker/microphone recordings cleanly up to 0.85 peak without clipping
  if (peak > 0.0005 && peak < 0.75) {
    const gain = Math.min(40, 0.85 / peak);
    for (let i = 0; i < f32.length; i++) {
      f32[i] = Math.max(-1, Math.min(1, f32[i] * gain));
    }
  }
  return { rms, peak };
}

app.post(
  "/api/screensaver/recognize",
  express.raw({ type: ["application/octet-stream", "audio/*", "video/webm"], limit: "6mb" }),
  async (req, res) => {
    try {
      const rawBuf = Buffer.isBuffer(req.body) ? req.body : null;
      if (!rawBuf || rawBuf.byteLength < 1024) {
        return res.status(400).json({ matched: false, error: "Audio sample too short." });
      }
      const sr = Math.min(48000, Math.max(8000, Number(req.query.sr || 16000)));
      const format = String(req.query.format || "f32").toLowerCase();

      let uri = "";
      let samplems = 0;
      let rms = 0;

      if (format === "media") {
        // Browser MediaRecorder container (audio/webm;codecs=opus, audio/mp4, audio/ogg)
        const f32 = await decodeMediaTo16kFloat32(rawBuf);
        const stats = normalizeAndMeasurePcm(f32);
        rms = stats.rms;
        if (stats.peak < 0.0006) {
          return res.json({ matched: false, silent: true, rms });
        }
        const sig = DecodedSignature.new(f32, 16000, 1);
        try {
          uri = sig.uri;
          samplems = sig.samplems;
        } finally {
          try { sig.free(); } catch { /* ignore */ }
        }
      } else if (format === "bytes") {
        const sigs = recognizeBytes(new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength), 0, 8);
        try {
          if (sigs.length) {
            uri = sigs[0].uri;
            samplems = sigs[0].samplems;
          }
        } finally {
          for (const s of sigs) {
            try { s.free(); } catch { /* ignore */ }
          }
        }
      } else {
        const sampleCount = Math.floor(rawBuf.byteLength / 4);
        const f32 = new Float32Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          f32[i] = rawBuf.readFloatLE(i * 4);
        }
        const stats = normalizeAndMeasurePcm(f32);
        rms = stats.rms;
        if (stats.peak < 0.0006) {
          return res.json({ matched: false, silent: true, rms });
        }
        const sig = DecodedSignature.new(f32, sr, 1);
        try {
          uri = sig.uri;
          samplems = sig.samplems;
        } finally {
          try { sig.free(); } catch { /* ignore */ }
        }
      }

      if (!uri) {
        return res.json({ matched: false, rms });
      }

      const found = await queryShazamSignature(uri, samplems);
      if (!found || !found.title) {
        return res.json({ matched: false, rms });
      }

      // Enrich duration & artwork fallback from Apple Music / iTunes catalog
      let durationSec = 210;
      let artwork = found.artwork;
      try {
        const itUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
          `${found.title} ${found.artist}`
        )}&country=US&media=music&entity=song&limit=2`;
        const itRes = await fetchJsonSafe(itUrl, {}, 5000);
        const hit = itRes.data?.results?.[0];
        if (hit) {
          if (hit.trackTimeMillis) durationSec = Math.round(hit.trackTimeMillis / 1000);
          if (!artwork && hit.artworkUrl100) artwork = upgradeItunesArt(hit.artworkUrl100);
          if (!found.album && hit.collectionName) found.album = hit.collectionName;
        }
      } catch {
        // optional enrichment
      }

      return res.json({
        matched: true,
        rms,
        track: {
          id: found.id,
          title: found.title,
          artist: found.artist,
          album: found.album,
          artwork,
          offsetSec: found.offsetSec,
          durationSec,
          mediaType: "music",
        },
      });
    } catch (err) {
      return res.status(500).json({ matched: false, error: err.message || "Recognition error." });
    }
  }
);

// Local OS Active Media & App Scanner (works automatically when MinorTools runs locally on macOS / Windows / Linux)
function runExecFileSafe(cmd, args, timeoutMs = 1400) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout || "").trim());
    });
  });
}

app.get("/api/screensaver/system-media", async (_req, res) => {
  const plat = process.platform;
  try {
    if (plat === "darwin") {
      const script = `
        set out to ""
        if application "Spotify" is running then
          tell application "Spotify"
            if player state is playing then
              return "Spotify||" & (name of current track) & "||" & (artist of current track) & "||" & (album of current track) & "||" & (player position as string) & "||" & ((duration of current track) / 1000 as string) & "||" & (artwork url of current track)
            end if
          end tell
        end if
        if application "Music" is running then
          tell application "Music"
            if player state is playing then
              return "Apple Music||" & (name of current track) & "||" & (artist of current track) & "||" & (album of current track) & "||" & (player position as string) & "||" & (duration of current track as string) & "||"
            end if
          end tell
        end if
        if application "zoom.us" is running then
          tell application "System Events"
            if exists (window 1 of process "zoom.us") then
              return "Zoom||Zoom Meeting||Active Call||Video Conference||0||0||"
            end if
          end tell
        end if
        return ""
      `;
      const raw = await runExecFileSafe("osascript", ["-e", script]);
      if (raw && raw.includes("||")) {
        const [appName, title, artist, album, pos, dur, artwork] = raw.split("||");
        return res.json({
          available: true,
          playing: true,
          app: appName,
          track: {
            title,
            artist,
            album,
            artwork: artwork || "",
            positionSec: Number(pos) || 0,
            durationSec: Number(dur) || 0,
            mediaType: appName === "Zoom" ? "meeting" : "music",
            source: appName,
          },
        });
      }
      return res.json({ available: true, playing: false, track: null });
    }

    if (plat === "linux") {
      const raw = await runExecFileSafe("playerctl", [
        "metadata",
        "--format",
        "{{playerName}}||{{status}}||{{title}}||{{artist}}||{{album}}||{{position}}||{{mpris:length}}||{{mpris:artUrl}}",
      ]);
      if (raw && raw.includes("||")) {
        const [player, status, title, artist, album, posUs, lenUs, artUrl] = raw.split("||");
        if (title) {
          const prettyApp = player.charAt(0).toUpperCase() + player.slice(1);
          return res.json({
            available: true,
            playing: status.toLowerCase() === "playing",
            app: prettyApp,
            track: {
              title,
              artist: artist || "",
              album: album || "",
              artwork: /^https:\/\//i.test(artUrl || "") ? artUrl : "",
              positionSec: Math.round((Number(posUs) || 0) / 1e6),
              durationSec: Math.round((Number(lenUs) || 0) / 1e6),
              mediaType: "music",
              source: prettyApp,
            },
          });
        }
      }
      return res.json({ available: false, playing: false, track: null });
    }

    if (plat === "win32") {
      const ps = `
        Add-Type -AssemblyName System.Runtime.WindowsRuntime
        $mgr = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]::RequestAsync().GetAwaiter().GetResult()
        $s = $mgr.GetCurrentSession()
        if ($null -ne $s) {
          $p = $s.TryGetMediaPropertiesAsync().GetAwaiter().GetResult()
          $info = $s.GetPlaybackInfo()
          $tl = $s.GetTimelineProperties()
          Write-Output ($s.SourceAppUserModelId + "||" + $info.PlaybackStatus + "||" + $p.Title + "||" + $p.Artist + "||" + $p.AlbumTitle + "||" + [int]$tl.Position.TotalSeconds + "||" + [int]$tl.EndTime.TotalSeconds)
        }
      `;
      const raw = await runExecFileSafe("powershell", ["-NoProfile", "-Command", ps], 2200);
      if (raw && raw.includes("||")) {
        const [rawApp, status, title, artist, album, pos, dur] = raw.split("||");
        if (title) {
          const appName = /spotify/i.test(rawApp)
            ? "Spotify"
            : /apple|itunes/i.test(rawApp)
            ? "Apple Music"
            : /vlc/i.test(rawApp)
            ? "VLC"
            : /chrome/i.test(rawApp)
            ? "Chrome"
            : /msedge/i.test(rawApp)
            ? "Edge"
            : /firefox/i.test(rawApp)
            ? "Firefox"
            : rawApp.split("!").pop() || "System Media";
          return res.json({
            available: true,
            playing: /playing/i.test(status),
            app: appName,
            track: {
              title,
              artist: artist || "",
              album: album || "",
              artwork: "",
              positionSec: Number(pos) || 0,
              durationSec: Number(dur) || 0,
              mediaType: "music",
              source: appName,
            },
          });
        }
      }
      return res.json({ available: true, playing: false, track: null });
    }
  } catch {
    // Headless or unsupported OS
  }
  return res.json({ available: false, playing: false, track: null });
});

// --- Safe Static Asset Resolver (Blocks dotfiles, server.js, package.json, etc.) ---

app.get("/*", (req, res) => {
  const cleaned = decodeURIComponent(req.path).replace(/^\/+/, "");
  if (!cleaned) {
    return res.sendFile(path.join(ROOT_DIR, "index.html"));
  }
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.some((p) => p.startsWith(".") || p === "__pycache__" || p === "node_modules")) {
    return res.status(404).send("Not found.");
  }

  let candidate = path.resolve(ROOT_DIR, cleaned);
  if (!candidate.startsWith(path.resolve(ROOT_DIR) + path.sep)) {
    return res.status(404).send("Not found.");
  }
  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    candidate = path.join(candidate, "index.html");
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    return res.status(404).send("Tool or resource not found.");
  }
  const ext = path.extname(candidate).toLowerCase();
  if (!SAFE_STATIC_EXTENSIONS.has(ext)) {
    return res.status(404).send("Tool or resource not found.");
  }

  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(candidate);
});

// Sync inline manifest on startup and start Express server
syncManifest();
app.listen(PORT, HOST, () => {
  console.log(`MinorTools Hub (Express) running at http://${HOST}:${PORT}`);
});
