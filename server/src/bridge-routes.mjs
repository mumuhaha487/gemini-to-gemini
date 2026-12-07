import crypto from "node:crypto";
import dns from "node:dns";
import net from "node:net";
import { PassThrough, Readable } from "node:stream";
import express from "express";
import {
  DEFAULT_TMP_TOKEN_TTL_MS,
  MAX_TMP_TOKEN_TTL_MS,
  HOST_OFFLINE_THRESHOLD_MS,
  clampStrictestPermission,
} from "./bridge-store.mjs";
import { renderLocalBridgeInitPrompt } from "./bridge-protocol.mjs";
import { renderBridgeConsoleHtml } from "./bridge-console-page.mjs";

export const BRIDGE_HOST_ID_HEADER = "x-bridge-host-id";
export const BRIDGE_HOST_SECRET_HEADER = "x-bridge-host-secret";

function sendBridgeError(res, err, fallbackStatus = 400, fallbackCode = "FORBIDDEN") {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : fallbackStatus;
  const code = typeof err?.code === "string" && err.code ? err.code : fallbackCode;
  const payload = {
    ok: false,
    code,
    error: String(err?.message || "本地桥接请求失败"),
  };
  if (typeof err?.reason === "string" && err.reason) {
    payload.reason = err.reason;
  }
  res.status(status).json(payload);
}

function decodeMaybeUriComponent(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function readBoundedStreamBuffer(req, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finishErr = (err) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        const err = new Error(`JSON 文本上传体过大（超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限）`);
        err.status = 413;
        err.code = "PAYLOAD_TOO_LARGE";
        finishErr(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("aborted", () => {
      const err = new Error("上传请求被客户端提前中断");
      err.status = 499;
      err.code = "CLIENT_ABORTED";
      finishErr(err);
    });
    req.on("close", () => {
      if (!done && !req.complete) {
        const err = new Error("上传请求连接提前关闭");
        err.status = 499;
        err.code = "CLIENT_ABORTED";
        finishErr(err);
      }
    });
    req.on("error", finishErr);
    req.resume();
  });
}

/**
 * Zero-disk streaming parser for single-file `multipart/form-data` uploads (e.g. `curl -F "file=@img.png"`).
 * Resolves as soon as the first file part's headers arrive, returning `{ filename, dir, fileStream }`
 * where `fileStream` pipes raw file chunks directly to the EXE without touching disk or buffering the whole file.
 */
function parseMultipartSingleFileStream(req, boundary) {
  return new Promise((resolve, reject) => {
    const startDelim = Buffer.from(`--${boundary}`);
    const nextDelim = Buffer.from(`\r\n--${boundary}`);
    const hdrEndSeq = Buffer.from("\r\n\r\n");

    let mode = "preamble"; // preamble | headers | field | file | done
    let buf = Buffer.alloc(0);
    let currentFieldName = "";
    let currentFilename = "";
    let parsedDir = "";
    let resolved = false;
    let fileStream = null;

    const fail = (status, msg) => {
      const err = new Error(msg);
      err.status = status;
      err.code = "FORBIDDEN";
      if (fileStream && !fileStream.destroyed) {
        fileStream.destroy(err);
      }
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    };

    const parsePartHeaders = (hdrText) => {
      const dispMatch = hdrText.match(/content-disposition\s*:\s*([^\r\n]+)/i);
      const disp = dispMatch ? dispMatch[1] : "";
      const nameMatch = disp.match(/\bname="([^"]*)"/i);
      const fnStarMatch = disp.match(/\bfilename\*=UTF-8''([^;\r\n]+)/i);
      const fnMatch = disp.match(/\bfilename="([^"]*)"/i);
      const fieldName = nameMatch ? nameMatch[1] : "";
      const filename = fnStarMatch
        ? decodeMaybeUriComponent(fnStarMatch[1].trim())
        : fnMatch
          ? fnMatch[1]
          : "";
      return { fieldName, filename };
    };

    const processBuffer = () => {
      while (mode !== "done") {
        if (mode === "preamble") {
          const idx = buf.indexOf(startDelim);
          if (idx === -1) {
            if (buf.length > 65536) {
              fail(400, "无效的 multipart/form-data 边界头");
              return;
            }
            return;
          }
          const after = idx + startDelim.length;
          if (buf.length < after + 2) return;
          if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
            mode = "done";
            fail(400, "multipart 请求中未找到文件字段");
            return;
          }
          if (buf[after] === 0x0d && buf[after + 1] === 0x0a) {
            buf = buf.subarray(after + 2);
            mode = "headers";
            continue;
          }
          buf = buf.subarray(after);
          mode = "headers";
          continue;
        }

        if (mode === "headers") {
          const idx = buf.indexOf(hdrEndSeq);
          if (idx === -1) {
            if (buf.length > 65536) {
              fail(400, "multipart 分段头部过长");
              return;
            }
            return;
          }
          const hdrText = buf.subarray(0, idx).toString("utf8");
          buf = buf.subarray(idx + 4);
          const meta = parsePartHeaders(hdrText);
          currentFieldName = meta.fieldName;
          currentFilename = meta.filename;
          if (currentFilename) {
            mode = "file";
            fileStream = new PassThrough();
            // Prevent uncaught 'error' event if req aborts/truncates before openUploadStream/pipeline attaches!
            fileStream.on("error", () => {});
            if (!resolved) {
              resolved = true;
              resolve({ filename: currentFilename, dir: parsedDir, fileStream });
            }
            continue;
          }
          mode = "field";
          continue;
        }

        if (mode === "field") {
          const idx = buf.indexOf(nextDelim);
          if (idx === -1) {
            if (buf.length > 65536) {
              fail(400, "multipart 表单字段过大");
              return;
            }
            return;
          }
          const val = buf.subarray(0, idx).toString("utf8").trim();
          if (currentFieldName === "dir" && val) parsedDir = val;
          const after = idx + nextDelim.length;
          if (buf.length < after + 2) return;
          if (buf[after] === 0x2d && buf[after + 1] === 0x2d) {
            mode = "done";
            fail(400, "multipart 请求中未包含上传文件");
            return;
          }
          buf = buf.subarray(after + (buf[after] === 0x0d && buf[after + 1] === 0x0a ? 2 : 0));
          mode = "headers";
          continue;
        }

        if (mode === "file") {
          const idx = buf.indexOf(nextDelim);
          if (idx !== -1) {
            if (idx > 0 && !fileStream.destroyed) {
              fileStream.write(buf.subarray(0, idx));
            }
            buf = Buffer.alloc(0);
            mode = "done";
            if (!fileStream.destroyed) fileStream.end();
            return;
          }
          // Keep trailing nextDelim.length bytes in case boundary straddles two chunks
          const safeEmitLen = buf.length - nextDelim.length;
          if (safeEmitLen > 0) {
            const toEmit = buf.subarray(0, safeEmitLen);
            buf = buf.subarray(safeEmitLen);
            if (!fileStream.destroyed) {
              const ok = fileStream.write(toEmit);
              if (!ok) {
                req.pause();
                fileStream.once("drain", () => req.resume());
              }
            }
          }
          return;
        }
      }
    };

    req.on("data", (chunk) => {
      if (mode === "done") return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      processBuffer();
    });
    req.on("end", () => {
      if (mode === "done") return;
      if (mode === "file") {
        // Closing `--boundary` never arrived -> truncated multipart body MUST fail, never silently save partial file!
        fail(400, "multipart 上传流缺少结束边界，文件传输不完整");
      } else {
        fail(400, "multipart 上传流提前结束，未检测到文件数据");
      }
    });
    req.on("aborted", () => {
      if (mode !== "done") {
        fail(499, "multipart 上传流被客户端提前中断");
      }
    });
    req.on("close", () => {
      if (mode !== "done" && !req.complete) {
        fail(499, "multipart 上传连接提前关闭");
      }
    });
    req.on("error", (err) => fail(400, `读取 multipart 流失败: ${err?.message || err}`));
    req.resume();
  });
}

export function createBridgeRouter({
  bridgeStore,
  bridgeGateway,
  requireAuth,
  nodeType = "master",
} = {}) {
  const router = express.Router();
  const isMaster = String(nodeType || "master").trim().toLowerCase() === "master";

  // Lightweight Cloud PowerShell/CMD + File Transfer + Inline Image Preview Console (`GET /bridge-console?token=...`)
  const handleConsolePage = (_req, res) => {
    res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!isMaster) {
      return res
        .status(400)
        .type("text/plain; charset=utf-8")
        .send("集群模式下 /bridge-console 统一由 Master 节点提供服务");
    }
    res.status(200).type("text/html; charset=utf-8").send(renderBridgeConsoleHtml());
  };
  router.get("/bridge-console", handleConsolePage);
  router.get("/bridge-console/", handleConsolePage);

  const sub = express.Router();
  sub.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!isMaster) {
      return res.status(400).json({
        ok: false,
        code: "FORBIDDEN",
        error: "集群模式下 /api/bridge/* 桥接网关统一收口至 Master 节点处理，Slave 节点不承载桥接状态",
      });
    }
    return next();
  });

  // Middleware: authenticates Windows EXE host requests via X-Bridge-Host-Id + X-Bridge-Host-Secret
  function requireHostSecret(req, res, next) {
    const hostId = String(req.headers[BRIDGE_HOST_ID_HEADER] || req.query?.host_id || req.body?.host_id || "").trim();
    const secret = String(req.headers[BRIDGE_HOST_SECRET_HEADER] || req.body?.host_secret || "").trim();
    const verified = bridgeStore.verifyHostSecret(hostId, secret);
    if (!verified) {
      return res.status(401).json({
        ok: false,
        code: "FORBIDDEN",
        error: "主机根密钥校验失败，请重新绑定或轮换密钥",
      });
    }
    req.bridgeHost = verified.host;
    req.bridgeHostId = verified.host.hostId;
    next();
  }

  function extractDirectBearerToken(req) {
    const authHdr = String(req.headers.authorization || "").trim();
    if (/^Bearer\s+/i.test(authHdr)) {
      return authHdr.replace(/^Bearer\s+/i, "").trim();
    }
    const hdrTok = String(req.headers["x-bridge-token"] || "").trim();
    if (hdrTok) return hdrTok;
    const queryTok = String(req.query?.token || "").trim();
    if (queryTok) return queryTok;
    return String(req.body?.token || "").trim();
  }

  function verifyDirectTokenOrReply(req, res, { requireOnline = false } = {}) {
    const presentedToken = extractDirectBearerToken(req);
    if (!presentedToken) {
      res.status(401).json({
        ok: false,
        code: "UNAUTHORIZED",
        reason: "missing_token",
        error: "缺少访问令牌，请在 Authorization: Bearer <token> 或 ?token= 中携带 g2g_tmp_ / g2g_perm_ 令牌",
      });
      return null;
    }
    const auth = bridgeStore.verifyAccessToken(presentedToken, {
      allowDirectTokenAuth: true,
      requireOnline,
    });
    if (!auth.ok) {
      const isAuthErr = [
        "missing_token",
        "invalid_token_prefix",
        "invalid_token_format",
        "token_not_found",
        "invalid_token",
      ].includes(auth.reason);
      const status = isAuthErr ? 401 : auth.reason === "host_offline" ? 503 : 403;
      res.status(status).json({
        ok: false,
        code: isAuthErr ? "UNAUTHORIZED" : status === 503 ? "HOST_OFFLINE" : "FORBIDDEN",
        reason: auth.reason,
        error: `访问令牌校验失败: ${auth.reason}`,
      });
      return null;
    }
    return auth;
  }

  // ==================== ZERO-DISK STREAMING ENDPOINTS (MOUNTED BEFORE express.json!) ====================

  // Internal EXE -> Master file download stream push
  sub.post("/internal/stream-download/:streamId", requireHostSecret, (req, res) => {
    void bridgeGateway.handleHostDownloadStreamPush(req.params.streamId, req.bridgeHostId, req, res);
  });

  // Internal Master -> EXE file upload stream pull (accept POST primarily to defeat CDN Range/prefetch + GET for v1.5.3 EXE compat)
  const handleUploadStreamPull = (req, res) => {
    void bridgeGateway.handleHostUploadStreamPull(req.params.streamId, req.bridgeHostId, req, res);
  };
  sub.post("/internal/stream-upload/:streamId", requireHostSecret, handleUploadStreamPull);
  sub.get("/internal/stream-upload/:streamId", requireHostSecret, handleUploadStreamPull);

  // Internal EXE -> Master upload completion acknowledgement
  sub.post(
    "/internal/stream-upload/:streamId/complete",
    requireHostSecret,
    express.json({ limit: "64kb" }),
    (req, res) => {
      try {
        const out = bridgeGateway.completeHostUploadStream(req.params.streamId, req.bridgeHostId, req.body || {});
        res.json(out);
      } catch (err) {
        sendBridgeError(res, err, 400, "FORBIDDEN");
      }
    }
  );

  // Public v1 Zero-Disk File Download / Inline Image Preview (`GET /api/bridge/v1/file?token=...&path=...&inline=1`)
  sub.get("/v1/file", async (req, res) => {
    const auth = verifyDirectTokenOrReply(req, res, { requireOnline: false });
    if (!auth) return;
    try {
      const host = auth.host;
      const rootWs = auth.effectiveWorkspaceDir || host.workspaceDir || "";
      const permMode = auth.effectivePermissionMode || host.permissionMode || "workspace_standard";
      const session = String(req.query?.session || "").trim();
      const explicitCwd = String(req.query?.cwd || "").trim();
      const activeWs =
        explicitCwd ||
        bridgeGateway.getSessionWorkspace?.(host.hostId, session, auth.token.tokenId) ||
        rootWs;
      const rawPath = String(req.query?.path || "").trim();
      const inline = req.query?.inline === "1" || req.query?.inline === "true";

      await bridgeGateway.openDownloadStream({
        hostId: host.hostId,
        tokenId: auth.token.tokenId,
        callerUserId: auth.token.ownerUserId || host.ownerUserId,
        localConvId: session,
        rawPath,
        permissionMode: permMode,
        workspaceDir: activeWs,
        workspaceRoot: rootWs,
        inline,
        hasRangeHeader: Boolean(req.headers.range),
        browserRes: res,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // Public v1 Zero-Disk File Upload (`POST /api/bridge/v1/upload?token=...&dir=...&filename=...`)
  // Supports raw binary stream, multipart/form-data (`curl -F`), and JSON paste-text (`{ dir, filename, content }`) — ALL zero disk on server!
  sub.post("/v1/upload", async (req, res) => {
    req.pause();
    const auth = verifyDirectTokenOrReply(req, res, { requireOnline: false });
    if (!auth) {
      req.resume();
      return;
    }

    const host = auth.host;
    const rootWs = auth.effectiveWorkspaceDir || host.workspaceDir || "";
    const permMode = auth.effectivePermissionMode || host.permissionMode || "workspace_standard";
    const session = String(req.query?.session || req.headers["x-bridge-session"] || "").trim();
    const activeWs =
      bridgeGateway.getSessionWorkspace?.(host.hostId, session, auth.token.tokenId) || rootWs;

    if (permMode === "read_only") {
      req.resume();
      return res.status(403).json({
        ok: false,
        code: "FORBIDDEN",
        reason: "read_only_mode_denied",
        error: "只读模式（read_only）禁止上传或写入文件",
      });
    }

    let sourceStream = req;
    try {
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      const uploadMode = String(req.headers["x-bridge-upload-mode"] || "").trim().toLowerCase();
      // Express already URL-decodes req.query; only percent-decode ASCII-encoded custom HTTP headers!
      const queryDir = req.query?.dir !== undefined ? String(req.query.dir).trim() : "";
      const headerDir = decodeMaybeUriComponent(req.headers["x-bridge-dir"] ?? "");
      let targetDir = queryDir || headerDir || activeWs || ".";
      const queryFilename = req.query?.filename !== undefined ? String(req.query.filename).trim() : "";
      const headerFilename = decodeMaybeUriComponent(req.headers["x-bridge-filename"] ?? "");
      let filename = queryFilename || headerFilename;
      let contentLength =
        req.headers["content-length"] !== undefined && req.headers["content-length"] !== ""
          ? Number(req.headers["content-length"])
          : null;

      if (uploadMode !== "raw" && contentType.includes("application/json")) {
        const rawBuf = await readBoundedStreamBuffer(req, 16 * 1024 * 1024);
        let parsed = null;
        try {
          parsed = JSON.parse(rawBuf.toString("utf8") || "{}");
        } catch {
          if (filename) {
            // Raw JSON/JSONC file sent with Content-Type: application/json -> preserve exact bytes!
            sourceStream = Readable.from([rawBuf]);
            contentLength = rawBuf.length;
          } else {
            return res.status(400).json({ ok: false, code: "FORBIDDEN", error: "JSON 上传请求体格式无效" });
          }
        }
        if (parsed !== null) {
          const isPasteEnvelope =
            Boolean(parsed) &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            typeof parsed.content === "string";
          if (isPasteEnvelope) {
            if (parsed.dir !== undefined && String(parsed.dir).trim()) {
              targetDir = String(parsed.dir).trim();
            }
            if (parsed.filename !== undefined && String(parsed.filename).trim()) {
              filename = String(parsed.filename).trim();
            }
            const encoding = String(parsed.encoding || "utf8").toLowerCase();
            const payloadBuf =
              encoding === "base64"
                ? Buffer.from(parsed.content, "base64")
                : Buffer.from(parsed.content, "utf8");
            sourceStream = Readable.from([payloadBuf]);
            contentLength = payloadBuf.length;
          } else if (filename) {
            // Arbitrary JSON file (e.g. package.json / config.json) uploaded with Content-Type: application/json!
            sourceStream = Readable.from([rawBuf]);
            contentLength = rawBuf.length;
          } else {
            return res.status(400).json({
              ok: false,
              code: "FORBIDDEN",
              error: "JSON 文本上传必须提供 filename 与字符串类型 content 字段",
            });
          }
        }
      } else if (uploadMode !== "raw" && contentType.includes("multipart/form-data")) {
        const boundaryMatch = String(req.headers["content-type"] || "").match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2] || "").trim() : "";
        if (!boundary) {
          req.resume();
          return res.status(400).json({ ok: false, code: "FORBIDDEN", error: "multipart/form-data 缺少 boundary 参数" });
        }
        const mp = await parseMultipartSingleFileStream(req, boundary);
        if (!filename && mp.filename) filename = mp.filename;
        if (!req.query?.dir && mp.dir) targetDir = mp.dir;
        sourceStream = mp.fileStream;
        contentLength = null;
      }

      const uploaded = await bridgeGateway.openUploadStream({
        hostId: host.hostId,
        tokenId: auth.token.tokenId,
        callerUserId: auth.token.ownerUserId || host.ownerUserId,
        localConvId: session,
        targetDir,
        filename,
        sourceStream,
        contentLength,
        permissionMode: permMode,
        workspaceDir: activeWs,
        workspaceRoot: rootWs,
        browserRes: res,
      });

      if (!res.headersSent && !res.writableEnded) {
        res.status(200).json({
          ok: true,
          hostId: host.hostId,
          permissionMode: permMode,
          ...uploaded,
        });
      }
    } catch (err) {
      if (sourceStream && sourceStream !== req && !sourceStream.destroyed) {
        try {
          sourceStream.destroy();
        } catch {}
      }
      if (!req.destroyed) {
        try {
          req.resume();
        } catch {}
      }
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // JSON body parser for all non-streaming API endpoints below
  sub.use(express.json({ limit: "2mb" }));

  // ==================== WINDOWS EXE HOST CHANNEL ENDPOINTS ====================

  // 1. Primary Transport: HTTP Long-Polling (10s CDN-safe hold; POST primary so CDNs like EdgeOne/CF NEVER retry/prefetch/cache!)
  const handleHostPoll = async (req, res) => {
    res.setHeader("X-Accel-Buffering", "no");
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const rawHold = body.hold_ms ?? body.holdMs ?? req.query?.hold_ms;
      const rawMax = body.max ?? body.maxItems ?? req.query?.max;
      const holdMs = rawHold !== undefined && rawHold !== "" ? Number(rawHold) : undefined;
      const maxItems = rawMax !== undefined && rawMax !== "" ? Number(rawMax) : 4;
      const deviceName = body.device_name ?? body.deviceName ?? req.query?.device_name;
      const osVersion = body.os_version ?? body.osVersion ?? req.query?.os_version;
      const workspaceDir = body.workspace_dir ?? body.workspaceDir ?? req.query?.workspace_dir;
      const { calls, host } = await bridgeGateway.pollCommandsForHost(req.bridgeHostId, {
        holdMs,
        maxItems,
        signal: controller.signal,
        meta: {
          deviceName: deviceName ? String(deviceName) : undefined,
          osVersion: osVersion ? String(osVersion) : undefined,
          workspaceDir: workspaceDir ? String(workspaceDir) : undefined,
          transportMode: "http_poll",
        },
      });
      if (!res.writableEnded && !res.destroyed) {
        res.json({
          ok: true,
          calls,
          host,
          serverTime: Date.now(),
        });
      }
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        sendBridgeError(res, err, 500, "UPSTREAM_BUSY");
      }
    } finally {
      res.off("close", onClose);
    }
  };
  sub.post("/poll", requireHostSecret, handleHostPoll);
  sub.get("/poll", requireHostSecret, handleHostPoll);

  // 2. Host Execution Result Submission (HMAC-SHA256 + ±30s timestamp + anti-replay nonce)
  sub.post("/result", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const out = bridgeGateway.submitHostResult(req.bridgeHostId, {
        ...body,
        timestamp: body.timestamp ?? req.headers["x-bridge-timestamp"],
        nonce: body.nonce ?? req.headers["x-bridge-nonce"],
        signature: body.signature ?? req.headers["x-bridge-signature"],
      });
      res.json(out);
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 3. Host Heartbeat (keeps status online within 35s threshold & syncs live config)
  sub.post("/heartbeat", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.touchHostHeartbeat(req.bridgeHostId, {
        deviceName: body.deviceName ?? body.device_name,
        osVersion: body.osVersion ?? body.os_version,
        workspaceDir: body.workspaceDir ?? body.workspace_dir,
        transportMode: body.transportMode ?? body.transport_mode,
      });
      res.json({ ok: true, host, serverTime: Date.now() });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 4. Host Tray One-Click Pause / Resume Toggle (authenticated directly by Host Secret)
  sub.post("/host/pause", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const nextPaused = Boolean(body.paused);
      const host = bridgeStore.updateHostConfig(
        req.bridgeHostId,
        req.bridgeHost.ownerUserId,
        { paused: nextPaused },
        { fromHostSecret: true }
      );
      if (nextPaused) {
        bridgeGateway.cancelPendingForHost?.(req.bridgeHostId, "host_paused");
      }
      res.json({ ok: true, host });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 5. Host Desktop Config Sync (syncs permissionMode / workspaceDir / deviceName edited in Windows EXE)
  sub.post("/host/sync-config", requireHostSecret, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.updateHostConfig(
        req.bridgeHostId,
        req.bridgeHost.ownerUserId,
        {
          deviceName: body.deviceName ?? body.device_name,
          osVersion: body.osVersion ?? body.os_version,
          workspaceDir: body.workspaceDir ?? body.workspace_dir,
          permissionMode: body.permissionMode ?? body.permission_mode,
          transportMode: body.transportMode ?? body.transport_mode,
        },
        { fromHostSecret: true }
      );
      res.json({ ok: true, host });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  // 6. Direct Token-Authenticated v1 Console & Task Relay Endpoints
  //    - GET  /api/bridge/v1/status   (Host online/offline, permission tier, access scope, persistent cwd)
  //    - GET  /api/bridge/v1/fs/list  (Structured directory listing with automatic cwd sync)
  //    - POST /api/bridge/v1/exec     (Primary v1 persistent PowerShell/CMD & structured action endpoint)
  //    - POST /api/bridge/exec        (Backward-compatible alias for /api/bridge/v1/exec)

  sub.get("/v1/status", (req, res) => {
    const auth = verifyDirectTokenOrReply(req, res, { requireOnline: false });
    if (!auth) return;
    const host = auth.host;
    const rootWs = auth.effectiveWorkspaceDir || host.workspaceDir || "";
    const session = String(req.query?.session || "").trim();
    const currentCwd =
      bridgeGateway.getSessionWorkspace?.(host.hostId, session, auth.token.tokenId) || rootWs;

    res.json({
      ok: true,
      host: {
        hostId: host.hostId,
        deviceName: host.deviceName,
        osVersion: host.osVersion,
        online: host.online,
        status: host.status,
        paused: host.paused,
        transportMode: host.transportMode,
        lastSeenAt: host.lastSeenAt,
      },
      token: {
        tokenId: auth.token.tokenId,
        tokenType: auth.token.tokenType,
        tokenMask: auth.token.tokenMask,
        expiresAt: auth.token.expiresAt,
      },
      permissionMode: auth.effectivePermissionMode || host.permissionMode || "workspace_standard",
      accessScope: auth.effectiveAccessScope || host.accessScope || "owner_only",
      workspaceRoot: rootWs,
      cwd: currentCwd,
      session,
    });
  });

  sub.get("/v1/fs/list", async (req, res) => {
    const auth = verifyDirectTokenOrReply(req, res, { requireOnline: false });
    if (!auth) return;
    try {
      const host = auth.host;
      const rootWs = auth.effectiveWorkspaceDir || host.workspaceDir || "";
      const permMode = auth.effectivePermissionMode || host.permissionMode || "workspace_standard";
      const session = String(req.query?.session || "").trim();
      const activeWs =
        bridgeGateway.getSessionWorkspace?.(host.hostId, session, auth.token.tokenId) || rootWs;
      const targetPath = String(req.query?.path ?? ".").trim() || ".";
      const syncCwd = req.query?.sync_cwd === "1" || req.query?.sync_cwd === "true";

      const result = await bridgeGateway.dispatchCall({
        hostId: host.hostId,
        tokenId: auth.token.tokenId,
        callerUserId: auth.token.ownerUserId || host.ownerUserId,
        localConvId: session,
        callId: `list_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
        action: "fs_list_detail",
        args: { path: targetPath, sync_cwd: syncCwd },
        permissionMode: permMode,
        workspaceDir: activeWs,
        workspaceRoot: rootWs,
      });

      if (result?.status === "denied") {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          reason: result.reason || "sandbox_denied",
          error: result.stderr || result.reason || "拒绝访问目标目录",
        });
      }
      if (result?.status !== "ok") {
        const st = result?.reason === "host_offline" ? 503 : 400;
        return res.status(st).json({
          ok: false,
          code: st === 503 ? "HOST_OFFLINE" : "FS_LIST_FAILED",
          reason: result?.reason || "fs_list_failed",
          error: result?.stderr || result?.reason || "读取目录列表失败",
        });
      }

      let parsed = {};
      try {
        parsed = JSON.parse(String(result.output || "{}"));
      } catch {
        parsed = {};
      }
      const nextCwd =
        bridgeGateway.getSessionWorkspace?.(host.hostId, session, auth.token.tokenId) ||
        parsed.cwd ||
        result.cwd ||
        activeWs;

      res.json({
        ok: true,
        hostId: host.hostId,
        permissionMode: permMode,
        cwd: String(parsed.cwd || nextCwd || ""),
        parent: String(parsed.parent || ""),
        sandboxRoot: String(parsed.sandbox_root || rootWs || ""),
        truncated: Boolean(parsed.truncated_entries || result.truncated),
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  function resolveExecTimeoutMs(action, args, explicitTimeoutMs) {
    if (explicitTimeoutMs !== undefined && explicitTimeoutMs !== null && String(explicitTimeoutMs).trim() !== "") {
      const n = Number(explicitTimeoutMs);
      if (Number.isFinite(n) && n > 0) return n;
    }
    if (String(action || "").toLowerCase() === "shell_exec") {
      const reqSec = Number(args?.timeout_sec);
      if (Number.isFinite(reqSec) && reqSec > 0) {
        return (Math.max(1, Math.min(300, Math.round(reqSec))) + 15) * 1000;
      }
    }
    return undefined;
  }

  const handleDirectExec = async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const auth = verifyDirectTokenOrReply(req, res, { requireOnline: false });
      if (!auth) return;

      const host = auth.host;
      const rootWs = auth.effectiveWorkspaceDir || host.workspaceDir || "";
      const permMode = auth.effectivePermissionMode || host.permissionMode || "workspace_standard";

      const localConvId = String(body.session || body.localConvId || "").trim();
      const initialWs =
        bridgeGateway.getSessionWorkspace?.(host.hostId, localConvId, auth.token.tokenId) || rootWs;

      // Support batch execution (up to 10 sequential calls in one HTTP request) or single action call
      if (Array.isArray(body.calls)) {
        const items = body.calls.slice(0, 10);
        const results = [];
        let activeWs = initialWs;
        const continueOnError = Boolean(body.continueOnError ?? body.continue_on_error);
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i] && typeof items[i] === "object" ? items[i] : {};
          const action = String(item.action || (item.command ? "shell_exec" : "ping")).trim();
          const args =
            item.args && typeof item.args === "object"
              ? item.args
              : item.command
                ? {
                    command: String(item.command),
                    shell: item.shell || "powershell",
                    ...(item.cwd ? { cwd: String(item.cwd) } : {}),
                    ...(item.timeout_sec ? { timeout_sec: Number(item.timeout_sec) } : {}),
                  }
                : {};
          const callId = String(item.call_id || item.callId || `exec_${Date.now()}_${i + 1}`);
          const r = await bridgeGateway.dispatchCall({
            hostId: host.hostId,
            tokenId: auth.token.tokenId,
            callerUserId: auth.token.ownerUserId || host.ownerUserId,
            localConvId,
            callId,
            action,
            args,
            permissionMode: permMode,
            workspaceDir: activeWs,
            workspaceRoot: rootWs,
            timeoutMs: resolveExecTimeoutMs(action, args, item.timeoutMs ?? item.timeout_ms),
          });
          activeWs =
            bridgeGateway.getSessionWorkspace?.(host.hostId, localConvId, auth.token.tokenId) ||
            r?.cwd ||
            activeWs;
          results.push(r);
          if (!continueOnError && r?.status !== "ok") break;
        }
        return res.json({
          ok: true,
          hostId: host.hostId,
          permissionMode: permMode,
          workspaceDir: activeWs,
          cwd: activeWs,
          results,
        });
      }

      // Shorthand support: `{ command: "dir", shell: "cmd", cwd?: "..." }` -> `shell_exec`
      const hasShorthandCmd = !body.action && typeof body.command === "string" && body.command.trim().length > 0;
      const action = hasShorthandCmd ? "shell_exec" : String(body.action || "ping").trim();
      const args = hasShorthandCmd
        ? {
            command: body.command,
            shell: body.shell || "powershell",
            ...(body.cwd ? { cwd: String(body.cwd) } : {}),
            ...(body.timeout_sec ? { timeout_sec: Number(body.timeout_sec) } : {}),
          }
        : body.args && typeof body.args === "object"
          ? body.args
          : {};
      const callId = String(body.call_id || body.callId || `exec_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`);
      const activeWs = initialWs;
      const result = await bridgeGateway.dispatchCall({
        hostId: host.hostId,
        tokenId: auth.token.tokenId,
        callerUserId: auth.token.ownerUserId || host.ownerUserId,
        localConvId,
        callId,
        action,
        args,
        permissionMode: permMode,
        workspaceDir: activeWs,
        workspaceRoot: rootWs,
        timeoutMs: resolveExecTimeoutMs(action, args, body.timeoutMs ?? body.timeout_ms),
      });

      const updatedWs =
        bridgeGateway.getSessionWorkspace?.(host.hostId, localConvId, auth.token.tokenId) ||
        result?.cwd ||
        activeWs;

      if (result?.status === "denied") {
        return res.status(403).json({
          ok: false,
          code: "FORBIDDEN",
          reason: result.reason || "denied",
          error: result.stderr || result.reason || "权限不足，请求已被拒绝",
          hostId: host.hostId,
          permissionMode: permMode,
          workspaceDir: updatedWs,
          cwd: updatedWs,
          result,
        });
      }
      if (result?.reason === "host_offline") {
        return res.status(503).json({
          ok: false,
          code: "HOST_OFFLINE",
          reason: "host_offline",
          error: "本地桥接主机当前离线",
          hostId: host.hostId,
          permissionMode: permMode,
          workspaceDir: updatedWs,
          cwd: updatedWs,
          result,
        });
      }

      return res.json({
        ok: result?.status === "ok",
        hostId: host.hostId,
        permissionMode: permMode,
        workspaceDir: updatedWs,
        cwd: updatedWs,
        result,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  };

  sub.post("/v1/exec", handleDirectExec);
  sub.post("/exec", handleDirectExec);

  // ==================== USER / WEB & DESKTOP MANAGEMENT ENDPOINTS ====================

  sub.get("/hosts", requireAuth, (req, res) => {
    try {
      bridgeStore.sweepOfflineHosts();
      const showAll = req.user.role === "admin" && (req.query?.all === "1" || req.query?.all === "true");
      const hosts = bridgeStore.listHostsForUser(req.user.id, {
        isAdmin: req.user.role === "admin",
        all: showAll,
      });
      res.json({
        ok: true,
        hosts,
        offlineThresholdMs: HOST_OFFLINE_THRESHOLD_MS,
        maxTmpTokenTtlMs: MAX_TMP_TOKEN_TTL_MS,
        gatewayStats: bridgeGateway.getStats(),
      });
    } catch (err) {
      sendBridgeError(res, err, 500, "UPSTREAM_BUSY");
    }
  });

  sub.post("/hosts/bind", requireAuth, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const bound = bridgeStore.registerOrBindHost({
        ownerUserId: req.user.id,
        hostId: body.hostId ?? body.host_id ?? "",
        deviceName: body.deviceName ?? body.device_name ?? "",
        osVersion: body.osVersion ?? body.os_version ?? "",
        workspaceDir: body.workspaceDir ?? body.workspace_dir ?? "",
        permissionMode: body.permissionMode ?? body.permission_mode ?? "workspace_standard",
        accessScope: body.accessScope ?? body.access_scope ?? "owner_only",
        transportMode: body.transportMode ?? body.transport_mode ?? "http_poll",
      });
      res.status(201).json({
        ok: true,
        host: bound.host,
        hostSecret: bound.hostSecret,
        hostSecretSalt: bound.hostSecretSalt,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.patch("/hosts/:hostId", requireAuth, (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.updateHostConfig(
        req.params.hostId,
        req.user.id,
        {
          deviceName: body.deviceName ?? body.device_name,
          osVersion: body.osVersion ?? body.os_version,
          workspaceDir: body.workspaceDir ?? body.workspace_dir,
          permissionMode: body.permissionMode ?? body.permission_mode,
          accessScope: body.accessScope ?? body.access_scope,
          paused: body.paused,
          transportMode: body.transportMode ?? body.transport_mode,
        },
        { isAdmin: req.user.role === "admin" }
      );
      if (body.paused === true) {
        bridgeGateway.cancelPendingForHost?.(req.params.hostId, "host_paused");
      }
      res.json({ ok: true, host });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.post("/hosts/:hostId/rotate-secret", requireAuth, (req, res) => {
    try {
      const rotated = bridgeStore.rotateHostSecret(req.params.hostId, req.user.id, {
        isAdmin: req.user.role === "admin",
      });
      // Immediately terminate active WS/pollers & fail stale commands signed with the old key!
      bridgeGateway.disconnectHost?.(req.params.hostId, "host_secret_rotated");
      res.json({
        ok: true,
        host: rotated.host,
        hostSecret: rotated.hostSecret,
        hostSecretSalt: rotated.hostSecretSalt,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.delete("/hosts/:hostId", requireAuth, (req, res) => {
    try {
      const out = bridgeStore.deleteHost(req.params.hostId, req.user.id, {
        isAdmin: req.user.role === "admin",
      });
      bridgeGateway.disconnectHost?.(req.params.hostId, "host_deleted");
      res.json(out);
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.get("/hosts/:hostId/tokens", requireAuth, (req, res) => {
    try {
      const tokens = bridgeStore.listTokensForHost(req.params.hostId, req.user.id, {
        isAdmin: req.user.role === "admin",
      });
      res.json({ ok: true, tokens });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  function resolveRequestedTtlMs(body = {}) {
    if (body.ttlMs !== undefined && body.ttlMs !== null && String(body.ttlMs).trim() !== "") {
      return Number(body.ttlMs);
    }
    const ttlHours = body.ttlHours ?? body.ttl_hours;
    if (ttlHours !== undefined && ttlHours !== null && String(ttlHours).trim() !== "") {
      return Number(ttlHours) * 3600 * 1000;
    }
    const ttlSeconds = body.ttlSeconds ?? body.ttl_seconds;
    if (ttlSeconds !== undefined && ttlSeconds !== null && String(ttlSeconds).trim() !== "") {
      return Number(ttlSeconds) * 1000;
    }
    return DEFAULT_TMP_TOKEN_TTL_MS;
  }

  const dnsIpCache = new Map(); // hostname -> { ip, ts }

  async function resolvePublicEndpointInfo(req, body = {}) {
    const normalizeOrigin = (raw) => {
      const s = String(raw ?? "").trim();
      if (!s) return "";
      try {
        const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
        if (u.protocol !== "http:" && u.protocol !== "https:") return "";
        return u.origin.replace(/\/+$/, "");
      } catch {
        return "";
      }
    };

    const fwdProto = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim();
    const fwdHost = String(req.headers?.["x-forwarded-host"] || "").split(",")[0].trim();
    const reqHost = String(req.headers?.host || "").trim();
    const reqProto = fwdProto || req.protocol || "http";

    const serverUrl =
      normalizeOrigin(body.serverUrl ?? body.server_url) ||
      normalizeOrigin(req.headers?.origin) ||
      (fwdHost ? normalizeOrigin(`${reqProto}://${fwdHost}`) : "") ||
      (reqHost ? normalizeOrigin(`${reqProto}://${reqHost}`) : "") ||
      normalizeOrigin(process.env.PUBLIC_BASE_URL || "");

    let publicIp = String(process.env.PUBLIC_IP || "").trim();
    if (!publicIp && serverUrl) {
      try {
        const hostname = new URL(serverUrl).hostname.replace(/^\[|\]$/g, "");
        if (net.isIP(hostname)) {
          publicIp = hostname;
        } else if (hostname && hostname !== "localhost") {
          const cached = dnsIpCache.get(hostname);
          if (cached && Date.now() - cached.ts < 5 * 60_000) {
            publicIp = cached.ip;
          } else {
            const looked = await Promise.race([
              dns.promises.lookup(hostname, { family: 4 }).catch(() => dns.promises.lookup(hostname)),
              new Promise((r) => setTimeout(() => r(null), 1200)),
            ]);
            if (looked?.address) {
              publicIp = looked.address;
              dnsIpCache.set(hostname, { ip: publicIp, ts: Date.now() });
            }
          }
        }
      } catch {}
    }

    return { serverUrl, publicIp };
  }

  sub.post("/hosts/:hostId/tokens", requireAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const tokenType = String(body.tokenType ?? body.token_type ?? "tmp").trim().toLowerCase();
      const ttlMs = resolveRequestedTtlMs(body);
      const created = bridgeStore.createAccessToken({
        hostId: req.params.hostId,
        ownerUserId: req.user.id,
        tokenType,
        label: body.label ?? "",
        ttlMs,
        expiresAt: body.expiresAt ?? body.expires_at ?? null,
        permissionModeOverride: body.permissionModeOverride ?? body.permission_mode_override ?? null,
        accessScopeOverride: body.accessScopeOverride ?? body.access_scope_override ?? null,
        workspaceDir: body.workspaceDir ?? body.workspace_dir ?? "",
        isAdmin: req.user.role === "admin",
      });
      const sessionId = String(body.bridgeSessionId ?? body.sessionId ?? "").trim() || `br_${crypto.randomBytes(6).toString("hex")}`;
      const effectivePerm = clampStrictestPermission(
        created.host.permissionMode,
        created.token.permissionModeOverride
      );
      const effectiveWorkspace = created.token.workspaceDir || created.host.workspaceDir || "";
      const { serverUrl, publicIp } = await resolvePublicEndpointInfo(req, body);
      const initPrompt = renderLocalBridgeInitPrompt({
        serverUrl,
        publicIp,
        deviceName: created.host.deviceName,
        hostId: created.host.hostId,
        bridgeSessionId: sessionId,
        bridgeToken: created.plaintextToken,
        tokenType: created.token.tokenType,
        tokenExpiresAt: created.token.expiresAt,
        transportMode: created.host.transportMode,
        osVersion: created.host.osVersion || "Windows 11",
        permissionMode: effectivePerm,
        workspaceDir: effectiveWorkspace,
      });

      res.status(201).json({
        ok: true,
        token: created.token,
        serverUrl,
        publicIp,
        effectiveWorkspaceDir: effectiveWorkspace,
        plaintextToken: created.plaintextToken, // ONE-TIME display only!
        bridgeSessionId: sessionId,
        initPrompt,
        oneTimeNotice:
          tokenType === "perm"
            ? "关闭后无法再次查看明文或重新生成含此令牌的提示词，如需更换请删除重建"
            : "临时访问令牌已生成，到期后自动失效",
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.post("/hosts/:hostId/quick-prompt", requireAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const ttlMs = resolveRequestedTtlMs(body);
      const created = bridgeStore.createAccessToken({
        hostId: req.params.hostId,
        ownerUserId: req.user.id,
        tokenType: "tmp",
        label: String(body.label || "一键连接临时令牌").slice(0, 80),
        ttlMs,
        workspaceDir: body.workspaceDir ?? body.workspace_dir ?? "",
        isAdmin: req.user.role === "admin",
      });
      const sessionId = String(body.bridgeSessionId ?? body.sessionId ?? "").trim() || `br_${crypto.randomBytes(6).toString("hex")}`;
      const effectiveWorkspace = created.token.workspaceDir || created.host.workspaceDir || "";
      const { serverUrl, publicIp } = await resolvePublicEndpointInfo(req, body);
      const initPrompt = renderLocalBridgeInitPrompt({
        serverUrl,
        publicIp,
        deviceName: created.host.deviceName,
        hostId: created.host.hostId,
        bridgeSessionId: sessionId,
        bridgeToken: created.plaintextToken,
        tokenType: "tmp",
        tokenExpiresAt: created.token.expiresAt,
        transportMode: created.host.transportMode,
        osVersion: created.host.osVersion || "Windows 11",
        permissionMode: created.host.permissionMode,
        workspaceDir: effectiveWorkspace,
      });
      res.status(201).json({
        ok: true,
        token: created.token,
        serverUrl,
        publicIp,
        effectiveWorkspaceDir: effectiveWorkspace,
        plaintextToken: created.plaintextToken,
        bridgeSessionId: sessionId,
        initPrompt,
      });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.delete("/tokens/:tokenId", requireAuth, (req, res) => {
    try {
      // Hard-delete by default so deleted keys are purged cleanly from SQLite & list (pass ?hard=0 only if soft-revoke explicitly needed)
      const hardDelete = req.query?.hard !== "0" && req.query?.hard !== "false";
      const out = bridgeStore.revokeToken(req.params.tokenId, req.user.id, {
        isAdmin: req.user.role === "admin",
        hardDelete,
      });
      bridgeGateway.cancelCallsForToken?.(req.params.tokenId, "token_revoked");
      res.json(out);
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.get("/hosts/:hostId/audit", requireAuth, (req, res) => {
    try {
      const logs = bridgeStore.listAuditLogs(req.params.hostId, req.user.id, {
        limit: Number(req.query?.limit || 50),
        isAdmin: req.user.role === "admin",
      });
      res.json({ ok: true, logs });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  sub.post("/hosts/:hostId/dispatch", requireAuth, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const host = bridgeStore.getHostById(req.params.hostId);
      if (!host) {
        return res.status(404).json({ ok: false, code: "NOT_FOUND", error: "桥接主机不存在" });
      }
      const isOwnerOrAdmin = req.user.role === "admin" || host.ownerUserId === req.user.id;
      let tokenId = "";
      let effectivePermissionMode = host.permissionMode;
      let effectiveWorkspaceDir = host.workspaceDir || "";

      if (!isOwnerOrAdmin) {
        // Cross-account callers MUST present a verified active g2g_tmp_ / g2g_perm_ token!
        const presentedToken = String(body.token || req.headers["x-bridge-token"] || "").trim();
        if (!presentedToken) {
          return res.status(403).json({
            ok: false,
            code: "FORBIDDEN",
            error: "跨账号调用本机桥接必须提供有效的访问令牌（g2g_tmp_ / g2g_perm_）",
          });
        }
        const auth = bridgeStore.verifyAccessToken(presentedToken, { callerUserId: req.user.id });
        if (!auth.ok || auth.host?.hostId !== host.hostId) {
          return res.status(403).json({
            ok: false,
            code: "FORBIDDEN",
            error: `访问令牌校验失败: ${auth.reason || "host_mismatch"}`,
          });
        }
        tokenId = auth.token.tokenId;
        effectivePermissionMode = auth.effectivePermissionMode;
        effectiveWorkspaceDir = auth.effectiveWorkspaceDir || host.workspaceDir || "";
      } else if (body.token || req.headers["x-bridge-token"]) {
        const presentedToken = String(body.token || req.headers["x-bridge-token"] || "").trim();
        const auth = bridgeStore.verifyAccessToken(presentedToken, { callerUserId: req.user.id });
        if (auth.ok && auth.host?.hostId === host.hostId) {
          tokenId = auth.token.tokenId;
          effectivePermissionMode = auth.effectivePermissionMode;
          effectiveWorkspaceDir = auth.effectiveWorkspaceDir || host.workspaceDir || "";
        }
      }

      const result = await bridgeGateway.dispatchCall({
        hostId: host.hostId,
        tokenId,
        callerUserId: req.user.id,
        localConvId: String(body.localConvId || ""),
        callId: String(body.callId || ""),
        action: String(body.action || "ping"),
        args: body.args && typeof body.args === "object" ? body.args : {},
        permissionMode: effectivePermissionMode,
        workspaceDir: effectiveWorkspaceDir,
        workspaceRoot: effectiveWorkspaceDir,
        timeoutMs: body.timeoutMs ? Number(body.timeoutMs) : undefined,
      });
      res.json({ ok: true, result });
    } catch (err) {
      sendBridgeError(res, err, 400, "FORBIDDEN");
    }
  });

  router.use("/api/bridge", sub);
  return router;
}
