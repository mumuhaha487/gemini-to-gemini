import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import {
  normalizeProxyUrl,
  createProxyAgent,
  toChromiumProxyConfig,
  proxyStreamRequest,
} from "../src/proxy-net.mjs";

function readStreamText(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function readNextChunk(stream) {
  return new Promise((resolve, reject) => {
    const onData = (chunk) => {
      cleanup();
      resolve(chunk);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("error", onError);
      stream.off("end", onEnd);
    };
    stream.on("data", onData);
    stream.on("error", onError);
    stream.on("end", onEnd);
  });
}

function listenServer(server, opts) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts, () => {
      server.off("error", reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

describe("normalizeProxyUrl", () => {
  it("defaults empty/whitespace/nullish inputs to direct (native host network)", () => {
    assert.equal(normalizeProxyUrl(), "direct");
    assert.equal(normalizeProxyUrl(null), "direct");
    assert.equal(normalizeProxyUrl(""), "direct");
    assert.equal(normalizeProxyUrl("   \t\n "), "direct");
    assert.equal(createProxyAgent(""), undefined);
    assert.equal(toChromiumProxyConfig("").direct, true);
    assert.equal(toChromiumProxyConfig("").proxy, undefined);
  });

  it("prepends socks5h:// for bare host:port and upgrades socks5:// to socks5h://", () => {
    assert.equal(normalizeProxyUrl("127.0.0.1:10808"), "socks5h://127.0.0.1:10808");
    assert.equal(normalizeProxyUrl("socks5://127.0.0.1:10808"), "socks5h://127.0.0.1:10808");
    assert.equal(normalizeProxyUrl("SOCKS5://10.0.0.2:9050"), "socks5h://10.0.0.2:9050");
  });

  it("preserves socks5h://, http://, and https:// proxy URLs", () => {
    assert.equal(normalizeProxyUrl("socks5h://127.0.0.1:10808"), "socks5h://127.0.0.1:10808");
    assert.equal(normalizeProxyUrl("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    assert.equal(normalizeProxyUrl("https://proxy.example.com:8443"), "https://proxy.example.com:8443");
  });
});

describe("createProxyAgent", () => {
  it("returns SocksProxyAgent with remote DNS (shouldLookup=false) for SOCKS URLs and HttpsProxyAgent for HTTP(S)", () => {
    const socksAgent = createProxyAgent("socks5://127.0.0.1:10808");
    assert.ok(socksAgent instanceof SocksProxyAgent);
    assert.equal(socksAgent.shouldLookup, false);
    assert.deepEqual(socksAgent.proxy, { host: "127.0.0.1", port: 10808, type: 5 });

    const httpAgent = createProxyAgent("http://127.0.0.1:7890");
    assert.ok(httpAgent instanceof HttpsProxyAgent);
  });
});

describe("toChromiumProxyConfig", () => {
  it("converts socks5h:// to Chromium socks5:// and enforces strict MAP * ~NOTFOUND remote DNS rules", () => {
    const cfg = toChromiumProxyConfig("socks5h://127.0.0.1:10808");
    assert.equal(cfg.proxy.server, "socks5://127.0.0.1:10808");
    assert.equal(
      cfg.resolverRule,
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1"
    );
  });

  it("appends deduplicated custom proxy host to EXCLUDE list", () => {
    const cfg = toChromiumProxyConfig("socks5://10.20.30.40:10808");
    assert.equal(cfg.proxy.server, "socks5://10.20.30.40:10808");
    assert.equal(
      cfg.resolverRule,
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1, EXCLUDE 10.20.30.40"
    );

    const ipv6Cfg = toChromiumProxyConfig("socks5h://[::1]:10808");
    assert.equal(ipv6Cfg.proxy.server, "socks5://[::1]:10808");
    assert.equal(
      ipv6Cfg.resolverRule,
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1"
    );
  });
});

describe("proxyStreamRequest", () => {
  let primaryServer;
  let secondaryServer;
  let primaryPort;
  let secondaryPort;

  let releaseSecondChunk = null;
  let blockedHits = 0;
  let preAbortHits = 0;
  let activeAbortCloseResolvers = [];
  let slowHeaderSockets = [];

  const RANGE_PAYLOAD = Buffer.from("0123456789ABCDEF", "utf8");

  before(async () => {
    primaryServer = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${primaryPort}`);

      if (url.pathname === "/stream") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.flushHeaders();
        res.write("chunk-one-");
        const gate = new Promise((resolve) => {
          releaseSecondChunk = resolve;
        });
        gate.then(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.end("chunk-two");
          }
        });
        return;
      }

      if (url.pathname === "/range") {
        if (req.method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Accept-Ranges": "bytes",
            "Content-Length": String(RANGE_PAYLOAD.length),
          });
          res.end();
          return;
        }
        const range = req.headers.range;
        const m = typeof range === "string" && range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = Number(m[1]);
          const end = Number(m[2]);
          const slice = RANGE_PAYLOAD.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${RANGE_PAYLOAD.length}`,
            "Content-Length": String(slice.length),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(RANGE_PAYLOAD.length),
        });
        res.end(RANGE_PAYLOAD);
        return;
      }

      if (url.pathname === "/redir-1") {
        res.writeHead(302, { Location: "/redir-2" });
        res.end("redirect 1 body");
        return;
      }

      if (url.pathname === "/redir-2") {
        res.writeHead(307, { Location: `http://127.0.0.1:${primaryPort}/final` });
        res.end("redirect 2 body");
        return;
      }

      if (url.pathname === "/redir-303") {
        res.writeHead(303, { Location: "/method-echo" });
        res.end();
        return;
      }

      if (url.pathname === "/method-echo") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ method: req.method }));
        return;
      }

      if (url.pathname === "/not-modified") {
        res.writeHead(304, { ETag: '"v1"' });
        res.end();
        return;
      }

      if (url.pathname === "/redir-loop") {
        res.writeHead(302, { Location: "/redir-loop" });
        res.end();
        return;
      }

      if (url.pathname === "/final") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("final-ok");
        return;
      }

      if (url.pathname === "/redir-same-site") {
        res.writeHead(302, { Location: `http://127.0.0.1:${primaryPort}/echo-headers` });
        res.end();
        return;
      }

      if (url.pathname === "/redir-cross-site") {
        res.writeHead(302, { Location: `http://localhost:${secondaryPort}/echo-headers` });
        res.end();
        return;
      }

      if (url.pathname === "/echo-headers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.headers));
        return;
      }

      if (url.pathname === "/redir-disallowed") {
        res.writeHead(302, { Location: `http://localhost:${secondaryPort}/should-not-hit` });
        res.end();
        return;
      }

      if (url.pathname === "/redir-metadata-http") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }

      if (url.pathname === "/redir-metadata-https") {
        res.writeHead(302, { Location: "https://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }

      if (url.pathname === "/redir-file") {
        res.writeHead(302, { Location: "file:///etc/passwd" });
        res.end();
        return;
      }

      if (url.pathname === "/pre-abort") {
        preAbortHits++;
        res.writeHead(200);
        res.end("unexpected");
        return;
      }

      if (url.pathname === "/slow-headers") {
        slowHeaderSockets.push(req.socket);
        return;
      }

      if (url.pathname === "/hang-stream") {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.flushHeaders();
        res.write("first-frame");
        res.on("close", () => {
          const resolvers = activeAbortCloseResolvers.splice(0);
          for (const fn of resolvers) fn();
        });
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    secondaryServer = http.createServer((req, res) => {
      const url = new URL(req.url, `http://localhost:${secondaryPort}`);
      if (url.pathname === "/echo-headers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.headers));
        return;
      }
      if (url.pathname === "/should-not-hit") {
        blockedHits++;
        res.writeHead(200);
        res.end("blocked-hit");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const pAddr = await listenServer(primaryServer, { host: "127.0.0.1", port: 0 });
    primaryPort = pAddr.port;
    const sAddr = await listenServer(secondaryServer, { host: "::", port: 0, ipv6Only: false });
    secondaryPort = sAddr.port;
  });

  after(async () => {
    if (releaseSecondChunk) releaseSecondChunk();
    for (const sock of slowHeaderSockets) {
      try {
        sock.destroy();
      } catch {}
    }
    await Promise.all([closeServer(primaryServer), closeServer(secondaryServer)]);
  });

  it("streams response chunks incrementally with zero full-body buffering", async () => {
    releaseSecondChunk = null;
    const result = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/stream`, {
      timeoutMs: 5000,
    });
    assert.equal(result.status, 200);
    assert.equal(result.finalUrl, `http://127.0.0.1:${primaryPort}/stream`);

    // Must receive chunk 1 BEFORE the server has ended the response
    const firstChunk = await readNextChunk(result.stream);
    assert.equal(firstChunk.toString("utf8"), "chunk-one-");
    assert.equal(typeof releaseSecondChunk, "function");

    // Release chunk 2 and verify remainder streams to completion
    releaseSecondChunk();
    const rest = await readStreamText(result.stream);
    assert.equal(rest, "chunk-two");
  });

  it("passes Range headers through for 206 Partial Content and supports HEAD", async () => {
    const partial = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/range`, {
      method: "GET",
      headers: { Range: "bytes=4-11" },
      timeoutMs: 5000,
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers["content-range"], "bytes 4-11/16");
    const slice = await readStreamText(partial.stream);
    assert.equal(slice, "456789AB");

    const headRes = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/range`, {
      method: "HEAD",
      timeoutMs: 5000,
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers["content-length"], "16");
    const headBody = await readStreamText(headRes.stream);
    assert.equal(headBody, "");
  });

  it("follows safe redirects, invokes isAllowedRedirectHost per hop, preserves 304, and enforces maxRedirects", async () => {
    const visitedHops = [];
    const res = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-1`, {
      maxRedirects: 5,
      isAllowedRedirectHost: (host, nextUrl) => {
        visitedHops.push(`${host}${nextUrl.pathname}`);
        return host === "127.0.0.1";
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.finalUrl, `http://127.0.0.1:${primaryPort}/final`);
    assert.deepEqual(visitedHops, ["127.0.0.1/redir-2", "127.0.0.1/final"]);
    assert.equal(await readStreamText(res.stream), "final-ok");

    // 303 converts POST to GET
    const res303 = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-303`, {
      method: "POST",
    });
    assert.equal(res303.status, 200);
    const echo303 = JSON.parse(await readStreamText(res303.stream));
    assert.equal(echo303.method, "GET");

    // 304 is returned directly without redirecting
    const res304 = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/not-modified`);
    assert.equal(res304.status, 304);
    res304.stream.resume();

    // Exceeding maxRedirects rejects cleanly
    await assert.rejects(
      () =>
        proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-loop`, {
          maxRedirects: 2,
        }),
      (err) => err.code === "ERR_TOO_MANY_REDIRECTS" && err.status === 502
    );

    // maxRedirects: 0 must disallow any redirect rather than falling back to default 5
    await assert.rejects(
      () =>
        proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-1`, {
          maxRedirects: 0,
        }),
      (err) => err.code === "ERR_TOO_MANY_REDIRECTS" && err.status === 502
    );
  });

  it("preserves Cookie/Authorization on same-site redirects and strips them on cross-site redirects", async () => {
    const authHeaders = {
      Cookie: "sid=secret-cookie",
      Authorization: "Bearer secret-token",
      Range: "bytes=0-15",
      Accept: "image/png",
    };

    const sameSiteRes = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-same-site`, {
      headers: authHeaders,
    });
    assert.equal(sameSiteRes.status, 200);
    const sameHeaders = JSON.parse(await readStreamText(sameSiteRes.stream));
    assert.equal(sameHeaders.cookie, "sid=secret-cookie");
    assert.equal(sameHeaders.authorization, "Bearer secret-token");
    assert.equal(sameHeaders.range, "bytes=0-15");
    assert.equal(sameHeaders.accept, "image/png");

    const crossSiteRes = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-cross-site`, {
      headers: authHeaders,
      isAllowedRedirectHost: (host) => host === "127.0.0.1" || host === "localhost",
      isSameSiteHost: (hostA, hostB) => hostA === hostB,
    });
    assert.equal(crossSiteRes.status, 200);
    assert.equal(crossSiteRes.finalUrl, `http://localhost:${secondaryPort}/echo-headers`);
    const crossHeaders = JSON.parse(await readStreamText(crossSiteRes.stream));
    assert.equal(crossHeaders.cookie, undefined);
    assert.equal(crossHeaders.authorization, undefined);
    assert.equal(crossHeaders.range, "bytes=0-15");
    assert.equal(crossHeaders.accept, "image/png");
  });

  it("blocks disallowed hosts, private metadata IPs, and non-HTTP(S) schemes on redirect", async () => {
    blockedHits = 0;

    await assert.rejects(
      () =>
        proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-disallowed`, {
          isAllowedRedirectHost: (host) => host === "127.0.0.1",
        }),
      (err) => err.code === "ERR_REDIRECT_BLOCKED" && err.status === 403
    );
    assert.equal(blockedHits, 0);

    await assert.rejects(
      () => proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-metadata-http`),
      (err) => err.code === "ERR_REDIRECT_BLOCKED" && err.status === 403
    );

    await assert.rejects(
      () => proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-metadata-https`),
      (err) => err.code === "ERR_REDIRECT_BLOCKED" && err.status === 403
    );

    await assert.rejects(
      () => proxyStreamRequest(`http://127.0.0.1:${primaryPort}/redir-file`),
      (err) => err.code === "ERR_REDIRECT_BLOCKED" && err.status === 403
    );
  });

  it("cleans up immediately on pre-abort, pre-header abort, mid-stream signal abort, and result.abort()", async () => {
    preAbortHits = 0;
    const preAc = new AbortController();
    preAc.abort(new Error("already cancelled"));
    await assert.rejects(
      () =>
        proxyStreamRequest(`http://127.0.0.1:${primaryPort}/pre-abort`, {
          signal: preAc.signal,
        }),
      (err) => err.name === "AbortError" || err.code === "ABORT_ERR"
    );
    assert.equal(preAbortHits, 0);

    // Abort while awaiting slow response headers
    const slowAc = new AbortController();
    setTimeout(() => slowAc.abort(), 50);
    await assert.rejects(
      () =>
        proxyStreamRequest(`http://127.0.0.1:${primaryPort}/slow-headers`, {
          timeoutMs: 10000,
          signal: slowAc.signal,
        }),
      (err) => err.name === "AbortError" || err.code === "ABORT_ERR"
    );

    // Mid-stream AbortController abort destroys stream & triggers server close
    const midAc = new AbortController();
    let serverClosed1 = new Promise((resolve) => activeAbortCloseResolvers.push(resolve));
    const res1 = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/hang-stream`, {
      signal: midAc.signal,
    });
    const frame1 = await readNextChunk(res1.stream);
    assert.equal(frame1.toString("utf8"), "first-frame");
    midAc.abort();
    assert.equal(res1.stream.destroyed, true);
    await serverClosed1;

    // Direct result.abort() destroys stream & triggers server close (idempotently)
    let serverClosed2 = new Promise((resolve) => activeAbortCloseResolvers.push(resolve));
    const res2 = await proxyStreamRequest(`http://127.0.0.1:${primaryPort}/hang-stream`);
    const frame2 = await readNextChunk(res2.stream);
    assert.equal(frame2.toString("utf8"), "first-frame");
    res2.abort();
    res2.abort();
    assert.equal(res2.stream.destroyed, true);
    await serverClosed2;
  });

  it("routes non-loopback hosts strictly through SOCKS5h with remote DNS (ATYP 0x03)", async () => {
    let observed = null;
    const spyServer = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let stage = 0;

      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0) {
          if (buf.length < 2) return;
          const nmethods = buf[1];
          if (buf.length < 2 + nmethods) return;
          buf = buf.subarray(2 + nmethods);
          stage = 1;
          socket.write(Buffer.from([0x05, 0x00]));
        }
        if (stage === 1 && buf.length >= 4) {
          const ver = buf[0];
          const cmd = buf[1];
          const atyp = buf[3];
          if (atyp === 0x03) {
            if (buf.length < 5) return;
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            const domain = buf.subarray(5, 5 + len).toString("utf8");
            const port = buf.readUInt16BE(5 + len);
            observed = { ver, cmd, atyp, domain, port };
            socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          } else {
            observed = { ver, cmd, atyp };
            socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          }
        }
      });
    });

    const spyAddr = await listenServer(spyServer, { host: "127.0.0.1", port: 0 });
    try {
      await assert.rejects(() =>
        proxyStreamRequest(
          "https://nonexistent.invalid/media.png",
          { timeoutMs: 5000 },
          `socks5://127.0.0.1:${spyAddr.port}`
        )
      );
      assert.deepEqual(observed, {
        ver: 0x05,
        cmd: 0x01,
        atyp: 0x03,
        domain: "nonexistent.invalid",
        port: 443,
      });
    } finally {
      await closeServer(spyServer);
    }
  });
});
