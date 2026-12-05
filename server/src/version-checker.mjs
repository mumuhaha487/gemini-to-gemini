import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { fileURLToPath } from "node:url";
import { createProxyAgent, isDirectProxy } from "./proxy-net.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_UPDATE_REPO = "mumuhaha487/gemini-to-gemini";
export const DEFAULT_VERSION_CACHE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MIN_FORCE_INTERVAL_MS = 10 * 1000;
const REQUEST_TIMEOUT_MS = 6000;
const MAX_JSON_BYTES = 128 * 1024;
const SEMVER_RE = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const VALID_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function normalizeSemver(raw) {
  const s = String(raw ?? "").trim();
  const m = s.match(SEMVER_RE);
  if (!m) return "";
  const base = `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
  return m[4] ? `${base}-${m[4]}` : base;
}

function parseSemverParts(raw) {
  const s = String(raw ?? "").trim();
  const m = s.match(SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

/**
 * Compares two semver strings. Returns 1 if a > b, -1 if a < b, 0 if equal (or invalid).
 */
export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // stable > prerelease
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) > Number(y) ? 1 : -1;
    if (xNum) return -1;
    if (yNum) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function readLocalAppVersion({
  envVersion = process.env.APP_VERSION,
  serverPkgPath = path.resolve(__dirname, "../package.json"),
  rootPkgPath = path.resolve(__dirname, "../../package.json"),
} = {}) {
  const fromEnv = normalizeSemver(envVersion);
  if (fromEnv) return fromEnv;

  for (const pkgPath of [serverPkgPath, rootPkgPath]) {
    try {
      if (!pkgPath || !fs.existsSync(pkgPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const v = normalizeSemver(parsed?.version);
      if (v) return v;
    } catch {
      // Fall through to next candidate
    }
  }
  return "1.0.0";
}

function fetchHttpsJsonOnce(urlStr, { agent = undefined, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    if (parsedUrl.protocol !== "https:") {
      reject(new Error("Only HTTPS URLs are permitted for update checks"));
      return;
    }
    const req = https.request(
      parsedUrl,
      {
        method: "GET",
        agent,
        timeout: timeoutMs,
        headers: {
          "User-Agent": "gemini-to-gemini-version-checker",
          Accept: "application/vnd.github+json, application/json",
        },
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > MAX_JSON_BYTES) {
            req.destroy(new Error("Response exceeds max allowed size"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status, json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Version check request timed out"));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
}

async function defaultFetchJson(urlStr, { proxyUrl = "" } = {}) {
  const hasProxy = Boolean(proxyUrl && !isDirectProxy(proxyUrl));
  if (hasProxy) {
    try {
      const agent = createProxyAgent(proxyUrl);
      const res = await fetchHttpsJsonOnce(urlStr, { agent });
      if (res.status > 0) return res;
    } catch {
      // Fall back to direct connection when proxy cannot reach GitHub
    }
  }
  return fetchHttpsJsonOnce(urlStr);
}

export function createVersionChecker({
  currentVersion = "",
  repo = process.env.UPDATE_CHECK_REPO || DEFAULT_UPDATE_REPO,
  getProxyUrl = () => "",
  fetchJsonFn = defaultFetchJson,
  ttlMs = DEFAULT_VERSION_CACHE_TTL_MS,
  minForceIntervalMs = DEFAULT_MIN_FORCE_INTERVAL_MS,
  nowFn = () => Date.now(),
  disabled = process.env.UPDATE_CHECK_DISABLED === "1",
} = {}) {
  const cleanRepo = VALID_REPO_RE.test(String(repo || "").trim())
    ? String(repo).trim()
    : DEFAULT_UPDATE_REPO;
  const resolvedCurrent = normalizeSemver(currentVersion) || readLocalAppVersion();
  const defaultReleaseUrl = `https://github.com/${cleanRepo}/releases`;
  const repoUrl = `https://github.com/${cleanRepo}`;

  let cachedResult = null;
  let lastCheckedMs = 0;
  let inFlight = null;

  async function probeUpstream() {
    const proxyUrl = typeof getProxyUrl === "function" ? String(getProxyUrl() || "").trim() : "";

    // 1. Primary: GitHub Releases API (canonical semver release tags)
    try {
      const rel = await fetchJsonFn(`https://api.github.com/repos/${cleanRepo}/releases/latest`, { proxyUrl });
      if (rel?.status === 200 && rel.json && typeof rel.json === "object") {
        const latest = normalizeSemver(rel.json.tag_name || rel.json.name);
        if (latest) {
          const rawHtml = String(rel.json.html_url || "").trim();
          const releaseUrl = rawHtml.startsWith("https://github.com/") ? rawHtml : defaultReleaseUrl;
          return {
            latestVersion: latest,
            releaseUrl,
            releaseName: String(rel.json.name || rel.json.tag_name || "").trim().slice(0, 120),
            publishedAt: rel.json.published_at ? String(rel.json.published_at) : null,
            source: "github_release",
          };
        }
      }
    } catch {
      // Fall through to package.json / tags fallback
    }

    // 2. Fallback: GitHub main branch server/package.json or root package.json
    for (const pkgRelPath of ["server/package.json", "package.json"]) {
      try {
        const rawRes = await fetchJsonFn(
          `https://raw.githubusercontent.com/${cleanRepo}/main/${pkgRelPath}`,
          { proxyUrl }
        );
        if (rawRes?.status === 200 && rawRes.json && typeof rawRes.json === "object") {
          const latest = normalizeSemver(rawRes.json.version);
          if (latest) {
            return {
              latestVersion: latest,
              releaseUrl: repoUrl,
              releaseName: `v${latest}`,
              publishedAt: null,
              source: "github_package_json",
            };
          }
        }
      } catch {
        // Try next candidate
      }
    }

    // 3. Fallback: GitHub Tags API (highest semver tag)
    try {
      const tagRes = await fetchJsonFn(`https://api.github.com/repos/${cleanRepo}/tags?per_page=10`, { proxyUrl });
      if (tagRes?.status === 200 && Array.isArray(tagRes.json)) {
        let best = "";
        for (const item of tagRes.json) {
          const v = normalizeSemver(item?.name);
          if (v && (!best || compareSemver(v, best) > 0)) {
            best = v;
          }
        }
        if (best) {
          return {
            latestVersion: best,
            releaseUrl: `${repoUrl}/tags`,
            releaseName: `v${best}`,
            publishedAt: null,
            source: "github_tag",
          };
        }
      }
    } catch {
      // Offline / rate-limited -> degrade silently
    }

    return null;
  }

  async function checkForUpdates({ force = false } = {}) {
    const now = nowFn();
    if (disabled) {
      return {
        ok: true,
        disabled: true,
        currentVersion: resolvedCurrent,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: repoUrl,
        releaseName: "",
        publishedAt: null,
        source: "disabled",
        checkedAt: new Date(now).toISOString(),
        cached: true,
      };
    }

    const cacheValid =
      cachedResult &&
      lastCheckedMs > 0 &&
      (force ? now - lastCheckedMs < minForceIntervalMs : now - lastCheckedMs < ttlMs);
    if (cacheValid) {
      return { ...cachedResult, cached: true };
    }

    if (inFlight) {
      return inFlight;
    }

    inFlight = (async () => {
      try {
        const upstream = await probeUpstream();
        const checkedAt = new Date(nowFn()).toISOString();
        const latestVersion = upstream?.latestVersion || null;
        const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, resolvedCurrent) > 0);
        const result = {
          ok: true,
          currentVersion: resolvedCurrent,
          latestVersion,
          hasUpdate,
          releaseUrl: upstream?.releaseUrl || repoUrl,
          releaseName: upstream?.releaseName || (latestVersion ? `v${latestVersion}` : ""),
          publishedAt: upstream?.publishedAt || null,
          source: upstream?.source || "unreachable",
          checkedAt,
          cached: false,
        };
        cachedResult = result;
        lastCheckedMs = nowFn();
        return { ...result };
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  }

  return {
    getCurrentVersion: () => resolvedCurrent,
    checkForUpdates,
    resetCache: () => {
      cachedResult = null;
      lastCheckedMs = 0;
    },
  };
}
