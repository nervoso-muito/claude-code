// bun-polyfill.js — Shim Bun APIs for Node.js (Claude Code 2.1.332)
// Loaded via: node --require /path/to/bun-polyfill.js claude-code-cli.js
//
// Implements: Bun.spawn, Bun.which, Bun.gc, Bun.serve, Bun.listen,
//   Bun.connect, Bun.file, Bun.version, Bun.Terminal,
//   Bun.generateHeapSnapshot, Bun.zstd*, Bun.unsafe, Bun.stdin, Bun.SHA256,
//   Bun.sleepSync, Bun.sliceAnsi, Bun.hash.{crc32,xxHash32,xxHash64},
//   Bun.{gzip,gunzip,deflate,inflate}Sync, Bun.shrink, Bun.Archive (write),
//   Bun.ant.ttyName, require("bun:ffi"), require("bun:jsc");
//   on NetBSD, rename/unlink/rmdir through /proc/self/fd/N.
//   files/test-polyfill.js checks the 2.1.332 additions (make test).

"use strict";

const child_process = require("child_process");
const fs = require("fs");
const net = require("net");
const http = require("http");
const https = require("https");
const path = require("path");
const v8 = require("v8");

// ── Bun.which ───────────────────────────────────────────────────────
// Bun.which(name, { PATH, cwd }) — the second argument is load-bearing:
// the CLI looks commands up in a PATH it builds itself, not $PATH.
function bunWhich(name, opts) {
  if (!name) return null;
  const searchPath = opts && typeof opts.PATH === "string" ? opts.PATH : process.env.PATH || "";
  const base = opts && opts.cwd ? opts.cwd : process.cwd();
  const executable = (full) => {
    try {
      if (fs.statSync(full).isDirectory()) return false;
      fs.accessSync(full, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (name.includes("/") || name.includes(path.sep)) {
    const full = path.resolve(base, name);
    return executable(full) ? full : null;
  }
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.resolve(base, dir, name);
    if (executable(full)) return full;
  }
  return null;
}

// ── Bun.YAML ────────────────────────────────────────────────────────
// Try the real yaml package (node-yaml) first; fall back to a minimal
// inline parser that handles the frontmatter Claude Code actually uses
// (hyphenated keys, nested values, lists).
function makeYaml() {
  let _yaml = null;
  function getYaml() {
    if (_yaml !== null) return _yaml;
    try { _yaml = require("yaml"); } catch { _yaml = false; }
    return _yaml;
  }
  function fallbackParse(s) {
    try { return JSON.parse(s); } catch {}
    const result = {};
    for (const line of (s || "").split("\n")) {
      const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
      if (m) {
        let val = m[2].trim();
        if (val === "true") val = true;
        else if (val === "false") val = false;
        else if (val === "null") val = null;
        else if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
        result[m[1]] = val;
      }
    }
    return result;
  }
  function fallbackStringify(obj) {
    return Object.entries(obj || {}).map(([k, v]) => `${k}: ${v}`).join("\n") + "\n";
  }
  return {
    parse(s) {
      const y = getYaml();
      if (y) { try { return y.parse(s); } catch {} }
      return fallbackParse(s);
    },
    stringify(obj) {
      const y = getYaml();
      if (y) { try { return y.stringify(obj); } catch {} }
      return fallbackStringify(obj);
    },
  };
}

// ── Bun.file ────────────────────────────────────────────────────────
// Returns a lightweight handle; only used in Bun.spawn stdio arrays
function bunFile(filePath) {
  return { _bunFile: true, path: filePath };
}

// ── Bun.spawn ───────────────────────────────────────────────────────
// Bun.spawn returns: { pid, exited: Promise<code>, signalCode, unref(),
//   kill(sig), stdout (ReadableStream), stdin (WritableStream) }
function bunSpawn(cmd, opts) {
  if (!Array.isArray(cmd)) throw new TypeError("Bun.spawn: first arg must be array");
  const args = cmd.slice(1);
  const file = cmd[0];

  // Build stdio array from opts
  let stdio;
  if (opts && opts.stdio) {
    stdio = opts.stdio.map((s) => {
      if (s === "ignore") return "ignore";
      if (s === "pipe") return "pipe";
      if (s === "inherit") return "inherit";
      if (s && s._bunFile) {
        // Open file fd for stdio redirection
        const fd = fs.openSync(s.path, "a");
        return fd;
      }
      return s;
    });
  } else {
    stdio = [
      opts?.stdin === "pipe" ? "pipe" : opts?.stdin === "inherit" ? "inherit" : "ignore",
      opts?.stdout === "pipe" ? "pipe" : opts?.stdout === "inherit" ? "inherit" : "ignore",
      opts?.stderr === "pipe" ? "pipe" : opts?.stderr === "inherit" ? "inherit" : "ignore",
    ];
  }

  const spawnOpts = {
    stdio,
    cwd: opts?.cwd || undefined,
    env: opts?.env || process.env,
    detached: opts?.detached || false,
    windowsHide: opts?.windowsHide || false,
  };
  if (opts?.argv0) spawnOpts.argv0 = opts.argv0;

  const proc = child_process.spawn(file, args, spawnOpts);

  let _signalCode = null;
  const exitPromise = new Promise((resolve) => {
    proc.on("exit", (code, signal) => {
      _signalCode = signal || null;
      resolve(code ?? -1);
    });
    proc.on("error", () => resolve(-1));
  });

  // Wrap stdout as a web-compatible ReadableStream with .text()
  let stdoutWrapper = null;
  if (proc.stdout) {
    const chunks = [];
    proc.stdout.on("data", (c) => chunks.push(c));
    stdoutWrapper = {
      text() {
        return new Promise((resolve) => {
          if (proc.stdout.destroyed || proc.stdout.readableEnded) {
            resolve(Buffer.concat(chunks).toString("utf8"));
            return;
          }
          proc.stdout.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          proc.stdout.on("error", () => resolve(Buffer.concat(chunks).toString("utf8")));
        });
      },
    };
  }

  const result = {
    pid: proc.pid,
    exited: exitPromise,
    get signalCode() { return _signalCode; },
    unref() { proc.unref(); },
    kill(sig) { try { proc.kill(sig); } catch {} },
    stdout: stdoutWrapper,
    stdin: proc.stdin || null,
    stderr: proc.stderr || null,
  };

  return result;
}

// ── Bun.hash ─────────────────────────────────────────────────────────
// Bun.hash(data, seed?) returns a fast non-crypto 64-bit hash.
// We use a simple FNV-1a style hash that returns a BigInt like Bun does.
const crypto = require("crypto");
function bunHash(data, seed) {
  if (typeof data === "string") data = Buffer.from(data);
  else if (data instanceof ArrayBuffer) data = Buffer.from(data);
  else if (ArrayBuffer.isView(data)) data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const hash = crypto.createHash("md5");
  if (seed !== undefined) {
    const seedBuf = Buffer.alloc(8);
    seedBuf.writeBigUInt64LE(BigInt(seed) & 0xffffffffffffffffn);
    hash.update(seedBuf);
  }
  hash.update(data);
  const digest = hash.digest();
  // Return BigInt from first 8 bytes, matching Bun's return type
  return digest.readBigUInt64LE(0);
}

// ── Bun.gc ──────────────────────────────────────────────────────────
function bunGc(full) {
  if (global.gc) global.gc(full ? { type: "major" } : undefined);
}

// ── Bun.generateHeapSnapshot ────────────────────────────────────────
function bunGenerateHeapSnapshot(format, returnType) {
  const snap = v8.writeHeapSnapshot();
  if (!snap) return new ArrayBuffer(0);
  try {
    const buf = fs.readFileSync(snap);
    fs.unlinkSync(snap);
    if (returnType === "arraybuffer") {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    return buf;
  } catch {
    return new ArrayBuffer(0);
  }
}

// ── Bun.serve ───────────────────────────────────────────────────────
// HTTP server with fetch-style handler: { hostname, port, fetch(req, server), error(err) }
function bunServe(opts) {
  const createServer = opts.tls ? https.createServer : http.createServer;
  const serverOpts = opts.tls ? opts.tls : {};

  const server = createServer(serverOpts, async (nodeReq, nodeRes) => {
    try {
      const url = new URL(nodeReq.url, `http://${nodeReq.headers.host || "localhost"}`);
      const bodyChunks = [];
      for await (const chunk of nodeReq) bodyChunks.push(chunk);
      const body = Buffer.concat(bodyChunks);

      const fetchReq = new Request(url.toString(), {
        method: nodeReq.method,
        headers: nodeReq.headers,
        body: ["GET", "HEAD"].includes(nodeReq.method) ? undefined : body,
      });

      const fetchRes = await opts.fetch(fetchReq, srv);
      nodeRes.writeHead(fetchRes.status, Object.fromEntries(fetchRes.headers.entries()));
      const resBody = Buffer.from(await fetchRes.arrayBuffer());
      nodeRes.end(resBody);
    } catch (err) {
      if (opts.error) {
        try {
          const errRes = opts.error(err);
          if (errRes) {
            nodeRes.writeHead(errRes.status || 500);
            nodeRes.end(await errRes.text());
            return;
          }
        } catch {}
      }
      nodeRes.writeHead(500);
      nodeRes.end("Internal Server Error");
    }
  });

  if (opts.idleTimeout === 0) server.keepAliveTimeout = 0;

  const listenHost = opts.hostname || "0.0.0.0";
  const listenPort = opts.port || 0;

  server.listen(listenPort, listenHost);

  const srv = {
    get port() { return server.address()?.port || listenPort; },
    get hostname() { return listenHost; },
    stop() { server.close(); },
    ref() { server.ref(); },
    unref() { server.unref(); },
  };
  return srv;
}

// ── Bun.listen ──────────────────────────────────────────────────────
// TCP listener with Bun-style socket callbacks: { hostname, port, socket: { open, data, drain, close, error } }
function bunListen(opts) {
  const socketHandlers = opts.socket || {};
  const server = net.createServer((sock) => {
    sock.data = {};
    sock.remotePort = sock.remotePort;
    sock.localPort = sock.localPort;

    // Add Bun-compatible write that returns boolean
    const origWrite = sock.write.bind(sock);
    sock.write = (data) => origWrite(data);
    sock.terminate = () => sock.destroy();
    sock.end = sock.end.bind(sock);

    if (socketHandlers.open) socketHandlers.open(sock);
    sock.on("data", (buf) => { if (socketHandlers.data) socketHandlers.data(sock, buf); });
    sock.on("drain", () => { if (socketHandlers.drain) socketHandlers.drain(sock); });
    sock.on("close", () => { if (socketHandlers.close) socketHandlers.close(sock); });
    sock.on("error", (err) => { if (socketHandlers.error) socketHandlers.error(sock, err); });
  });

  const listenHost = opts.hostname || "127.0.0.1";
  server.listen(opts.port || 0, listenHost);

  return {
    get port() { return server.address()?.port || 0; },
    stop() { server.close(); },
    ref() { server.ref(); },
    unref() { server.unref(); },
  };
}

// ── Bun.connect ─────────────────────────────────────────────────────
// TCP client with Bun-style socket callbacks
function bunConnect(opts) {
  const socketHandlers = opts.socket || {};
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(opts.port, opts.hostname || "127.0.0.1");
    sock.data = {};
    sock.terminate = () => sock.destroy();

    sock.on("connect", () => {
      if (socketHandlers.open) socketHandlers.open(sock);
      resolve(sock);
    });
    sock.on("data", (buf) => { if (socketHandlers.data) socketHandlers.data(sock, buf); });
    sock.on("drain", () => { if (socketHandlers.drain) socketHandlers.drain(sock); });
    sock.on("close", () => { if (socketHandlers.close) socketHandlers.close(sock); });
    sock.on("error", (err) => {
      if (socketHandlers.error) socketHandlers.error(sock, err);
      reject(err);
    });
  });
}

// ── Bun.Terminal ────────────────────────────────────────────────────
// PTY wrapper using node-pty if available, fallback to stub
function BunTerminal(opts) {
  let pty;
  try {
    pty = require("node-pty");
  } catch {
    // node-pty not available; stub that logs warning once
    let warned = false;
    return {
      write(data) {
        if (!warned) {
          warned = true;
          process.stderr.write("[bun-polyfill] Bun.Terminal: node-pty not available, PTY features disabled\n");
        }
      },
      resize(cols, rows) {},
      close() {},
    };
  }

  const term = pty.open({ cols: opts.cols || 80, rows: opts.rows || 24 });
  if (opts.data) {
    term.slave.on("data", (data) => opts.data(null, data));
  }
  return {
    write(data) { term.master.write(data); },
    resize(cols, rows) { term.slave.resize(cols, rows); },
    close() { term.master.destroy(); term.slave.destroy(); },
  };
}

// ── Module shims: bun:ffi, bun:jsc ─────────────────────────────────
// Hook require() to intercept bun: modules
const Module = require("module");
const origResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "bun:ffi") return request;
  if (request === "bun:jsc") return request;
  return origResolveFilename.call(this, request, parent, isMain, options);
};

const origLoad = Module._cache;
// Provide stub modules for bun: requires
require.cache["bun:ffi"] = {
  id: "bun:ffi",
  filename: "bun:ffi",
  loaded: true,
  exports: {
    dlopen() {
      throw new Error("bun:ffi dlopen is not supported under Node.js polyfill");
    },
  },
};

require.cache["bun:jsc"] = {
  id: "bun:jsc",
  filename: "bun:jsc",
  loaded: true,
  exports: {
    heapStats() {
      const mem = process.memoryUsage();
      return {
        objectTypeCounts: {},
        protectedObjectTypeCounts: {},
        heapSize: mem.heapUsed,
        heapCapacity: mem.heapTotal,
        extraMemorySize: mem.external,
        mimalloc: {},
      };
    },
  },
};

// ── Install globalThis.Bun ──────────────────────────────────────────
globalThis.Bun = {
  version: process.env.CLAUDE_CODE_VERSION || "2.1.332",
  spawn: bunSpawn,
  which: bunWhich,
  file: bunFile,
  gc: bunGc,
  hash: bunHash,
  generateHeapSnapshot: bunGenerateHeapSnapshot,
  serve: bunServe,
  listen: bunListen,
  connect: bunConnect,
  Terminal: BunTerminal,
  deepEquals(a, b) {
    try {
      const { isDeepStrictEqual } = require("util");
      return isDeepStrictEqual(a, b);
    } catch {
      return JSON.stringify(a) === JSON.stringify(b);
    }
  },
  semver: {
    satisfies(version, range) {
      // Minimal semver satisfies — handles ">=x.y.z" and exact match
      if (!version || !range) return false;
      if (version === range) return true;
      const clean = (s) => s.replace(/^[v=]+/, "");
      const parts = (s) => clean(s).split(".").map(Number);
      if (range.startsWith(">=")) {
        const [ma, mi, pa] = parts(range.slice(2));
        const [va, vi, vp] = parts(version);
        return va > ma || (va === ma && (vi > mi || (vi === mi && vp >= pa)));
      }
      return clean(version) === clean(range);
    },
    order(a, b) {
      const pa = a.replace(/^v/, "").split(".").map(Number);
      const pb = b.replace(/^v/, "").split(".").map(Number);
      for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) < (pb[i] || 0)) return -1;
        if ((pa[i] || 0) > (pb[i] || 0)) return 1;
      }
      return 0;
    },
  },
  env: process.env,
  argv: process.argv,
  main: process.argv[1] || "",
  isStandaloneExecutable: false,
  stdin: process.stdin,
  // String utilities — simple implementations
  stringWidth(s) {
    if (!s) return 0;
    // Strip ANSI and count, treating wide chars as 2
    const stripped = s.replace(/\x1b\[[0-9;]*m/g, "");
    let w = 0;
    for (const ch of stripped) {
      const cp = ch.codePointAt(0);
      // CJK Unified Ideographs and other wide ranges
      if (cp >= 0x1100 && (
        cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe6f) ||
        (cp >= 0xff01 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x20000 && cp <= 0x2fffd) ||
        (cp >= 0x30000 && cp <= 0x3fffd)
      )) w += 2;
      else w += 1;
    }
    return w;
  },
  stripANSI(s) {
    return s ? s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "") : "";
  },
  wrapAnsi(s) {
    // Pass-through; Bun.wrapAnsi is for word-wrapping ANSI text
    return s || "";
  },
  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  },
  YAML: makeYaml(),
  ant: null,
};

// Strip the @bun bytecode header comment so Node.js doesn't choke
// This is handled by the wrapper script stripping the first line

// --- 2.1.270 addition: zstd -------------------------------------------------
// Claude Code 2.1.270 stores embedded text assets (skills, docs) as .md.zst and
// decompresses them via Bun.zstdDecompressSync. Node >=22.15 exposes the same
// primitives in node:zlib, so map them straight through.
{
  const __zlib = require("node:zlib");
  const B = globalThis.Bun;
  if (B && typeof __zlib.zstdDecompressSync === "function") {
    if (!B.zstdDecompressSync) B.zstdDecompressSync = (d, o) => __zlib.zstdDecompressSync(d, o);
    if (!B.zstdCompressSync)   B.zstdCompressSync   = (d, o) => __zlib.zstdCompressSync(d, o);
    if (!B.zstdDecompress)     B.zstdDecompress     = async (d, o) => __zlib.zstdDecompressSync(d, o);
    if (!B.zstdCompress)       B.zstdCompress       = async (d, o) => __zlib.zstdCompressSync(d, o);
  }
}

// --- 2.1.270 addition: text asset loaders -----------------------------------
// Bun lets you require()/import a text file and get its contents as a string.
// Node's CJS loader tries to parse .md/.txt as JavaScript, so register loaders.
{
  const Module = require("node:module");
  const fs = require("node:fs");
  const zlib = require("node:zlib");
  const text = (m, filename) => { m.exports = fs.readFileSync(filename, "utf8"); };
  for (const ext of [".md", ".txt", ".asset", ".html"]) {
    if (!Module._extensions[ext]) Module._extensions[ext] = text;
  }
  if (!Module._extensions[".zst"]) {
    Module._extensions[".zst"] = (m, filename) => {
      m.exports = zlib.zstdDecompressSync(fs.readFileSync(filename)).toString("utf8");
    };
  }
}

// --- 2.1.270 addition: Bun.unsafe ------------------------------------------
// The 2.1.270 message loop calls `Bun.unsafe.setJITPolicy?.(1)` at three sites
// (agent list, message-loop start, input_ready_ms).  The optional call is on
// setJITPolicy, not on unsafe, so a missing Bun.unsafe throws a TypeError that
// the surrounding code swallows — the process then sits idle forever instead of
// producing output.  This is what made `claude-270 -p` hang.  These are JIT and
// memory hints with no Node.js equivalent, so accept and ignore them.
{
  const B = globalThis.Bun;
  if (B && !B.unsafe) {
    B.unsafe = {
      setJITPolicy() {},
      gcAggressionLevel() {},
      arrayBufferToString(buf) {
        if (typeof buf === "string") return buf;
        if (ArrayBuffer.isView(buf)) {
          return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("utf8");
        }
        return Buffer.from(buf).toString("utf8");
      },
      segfault() {},
      mimallocDump() {},
    };
  }
}

// --- 2.1.270 addition: Bun.stdin as a BunFile ------------------------------
// Bun.stdin is a BunFile, not a Node stream: the CLI reads piped input with
// `Bun.stdin.stream().getReader()` and `new Response(Bun.stdin.stream()).text()`.
// process.stdin has no .stream(), so add the BunFile surface.  The web stream is
// cached because process.stdin may only be converted once.
{
  const { Readable } = require("node:stream");
  const B = globalThis.Bun;
  if (B && B.stdin && typeof B.stdin.stream !== "function") {
    let web = null;
    const defs = {
      stream() {
        if (!web) web = Readable.toWeb(process.stdin);
        return web;
      },
      async text() {
        const chunks = [];
        for await (const c of process.stdin) chunks.push(c);
        return Buffer.concat(chunks).toString("utf8");
      },
      async arrayBuffer() {
        const chunks = [];
        for await (const c of process.stdin) chunks.push(c);
        const b = Buffer.concat(chunks);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      async json() {
        return JSON.parse(await B.stdin.text());
      },
    };
    for (const [k, v] of Object.entries(defs)) {
      if (typeof B.stdin[k] !== "function") {
        Object.defineProperty(B.stdin, k, { value: v, enumerable: false, configurable: true });
      }
    }
  }
}

// --- 2.1.287 addition: Bun.SHA256 -------------------------------------------
// 2.1.287 hashes prompt-cache block ranges with `Bun.SHA256.hash(buf,"base64")`
// on an unguarded path.  Bun exposes SHA256 both as a one-shot static and as an
// incremental hasher, so provide both over node:crypto.
{
  const { createHash } = require("crypto");
  class BunSHA256 {
    constructor() {
      this._h = createHash("sha256");
    }
    update(data) {
      this._h.update(data);
      return this;
    }
    digest(encoding) {
      const d = this._h.digest();
      return encoding ? d.toString(encoding) : new Uint8Array(d);
    }
    static hash(data, encoding) {
      const d = createHash("sha256").update(data).digest();
      return encoding ? d.toString(encoding) : new Uint8Array(d);
    }
  }
  BunSHA256.byteLength = 32;
  globalThis.Bun.SHA256 = BunSHA256;
}

// --- 2.1.287 addition: Bun.sleepSync ---------------------------------------
// Used as the backoff inside the terminal input drain loop.  Node has no
// blocking sleep; Atomics.wait on a throwaway SharedArrayBuffer is the standard
// equivalent and, unlike a spin loop, does not burn the CPU.
globalThis.Bun.sleepSync = function sleepSync(ms) {
  const deadline = Date.now() + Number(ms || 0);
  const cell = new Int32Array(new SharedArrayBuffer(4));
  let left;
  while ((left = deadline - Date.now()) > 0) {
    Atomics.wait(cell, 0, 0, left);
  }
};

// --- 2.1.287 addition: Bun.sliceAnsi ---------------------------------------
// Slice a string by *visible* character index while preserving the SGR state:
// escape sequences inside the slice are kept, sequences still in effect at
// `begin` are re-emitted in front, and a reset is appended when the slice ends
// with styling open.  Indices count code points, not display columns -- the
// callers correct for wide characters themselves by shrinking `end` until
// Bun.stringWidth() of the result fits.
globalThis.Bun.sliceAnsi = function sliceAnsi(input, begin, end) {
  const str = String(input === undefined || input === null ? "" : input);
  const from = begin === undefined ? 0 : Math.max(0, begin | 0);
  const to = end === undefined ? Number.MAX_SAFE_INTEGER : end | 0;
  if (to <= from) {
    return "";
  }

  // Match one escape sequence at `i`, or return "" if there is none.
  const escapeAt = (s, i) => {
    const c = s.charCodeAt(i);
    if (c !== 0x1b && c !== 0x9b) {
      return "";
    }
    let j = i + (c === 0x1b ? 1 : 0);
    const intro = s[j];
    if (c === 0x9b || intro === "[") {
      // CSI: parameter and intermediate bytes, then a final byte 0x40-0x7e.
      j += c === 0x9b ? 0 : 1;
      while (j < s.length) {
        const b = s.charCodeAt(j);
        if (b >= 0x40 && b <= 0x7e) {
          return s.slice(i, j + 1);
        }
        j++;
      }
      return s.slice(i);
    }
    if (intro === "]") {
      // OSC: terminated by BEL or ST (ESC backslash).  Used for hyperlinks.
      j += 1;
      while (j < s.length) {
        if (s.charCodeAt(j) === 0x07) {
          return s.slice(i, j + 1);
        }
        if (s.charCodeAt(j) === 0x1b && s[j + 1] === "\\") {
          return s.slice(i, j + 2);
        }
        j++;
      }
      return s.slice(i);
    }
    return intro === undefined ? "" : s.slice(i, i + 2);
  };

  const active = [];
  let prefix = null;
  let body = "";
  let visible = 0;
  let i = 0;

  // The loop runs past the visible budget so that escape sequences sitting
  // immediately after the slice -- a closing SGR reset or OSC-8 hyperlink
  // terminator -- are carried along instead of being left unterminated.
  while (i < str.length) {
    const seq = escapeAt(str, i);
    if (seq) {
      // Track SGR state so a slice starting mid-style still renders styled.
      if (seq.endsWith("m")) {
        const params = seq.slice(seq.charCodeAt(0) === 0x9b ? 1 : 2, -1);
        if (params === "" || /^0+$/.test(params)) {
          active.length = 0;
        } else {
          active.push(seq);
        }
      }
      if (visible >= from && visible <= to) {
        body += seq;
      }
      i += seq.length;
      continue;
    }
    if (visible >= to) {
      break;
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    if (visible === from && prefix === null) {
      prefix = active.join("");
    }
    if (visible >= from) {
      body += ch;
    }
    visible++;
    i += ch.length;
  }

  if (prefix === null) {
    prefix = "";
  }
  const out = prefix + body;
  return active.length > 0 && out !== "" ? out + "\x1b[0m" : out;
};

// --- 2.1.287 addition: Bun.ant.CellSegmenter ------------------------------
// 2.1.287 moved the ink renderer onto a native terminal cell model.  The
// renderer hard-fails without it:
//
//   Error: This build of @anthropic-ai/bun-internal has no
//          Bun.ant.CellSegmenter; src/ink needs bun-internal >= ...
//
// which makes interactive mode unusable (print mode never reaches the
// renderer).  @anthropic-ai/bun-internal is not published, so the class is
// reimplemented here against the contract the bundle expects:
//
//   new CellSegmenter({ ambiguousIsNarrow, substitute, screen })
//     .graphemes      string[]  interned grapheme clusters, index 0 = " ",
//                               index 1 = "" (the wide-char spacer); the
//                               indices must line up with the renderer's
//                               char pool, which pre-seeds exactly those two
//     .sgrKeys        string[]  NUL-joined SGR open sequences per run
//     .sgrCloseKeys   string[]  the matching close sequences
//     .uris           string[]  OSC-8 hyperlink targets, index 0 = none
//     .segment(text, cells, runs, reordered) -> cell count, or -needed when
//                               either output buffer is too small
//     .paint(screenCells, screenWidth, x, y, cells, count, _, charIndices,
//            runWords) -> packed result
//     .setCell(screenCells, screenWidth, x, y, charIndex, word) -> packed
//
//   cells[2i]   grapheme index           runs[2r]   sgrKeys index
//   cells[2i+1] width | TAB<<8 | run<<10 runs[2r+1] uris index
//
//   packed result: endColumn | dirtyStart << 20 | dirtyEnd << 36, where
//   dirtyEnd is exclusive and an empty range means "nothing changed".  The
//   two upper fields are read back with Math.floor() division, so the value
//   is a plain double, not an int32.
{
  const CELL_WIDTH_MASK = 255; // cells[2i+1] bits 0-7:  columns
  const CELL_TAB = 256; // cells[2i+1] bit 8:    tab stop
  const CELL_RUN_SHIFT = 10; // cells[2i+1] bits 10+:  run index
  const DIRTY_START = 1048576; // 1 << 20
  const DIRTY_END = 68719476736; // 1 << 36

  // Zero-width: combining marks, format controls and the Hangul fillers.
  const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff\u200b-\u200f\u2060-\u206f\ufe00-\ufe0f]$/u;
  // East Asian Wide and Fullwidth, plus the emoji blocks terminals render
  // double-width.
  const WIDE =
    /^[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]$/u;
  const WIDE_ASTRAL =
    /^[\u{16FE0}-\u{16FE4}\u{17000}-\u{18CD5}\u{1B000}-\u{1B2FF}\u{1F004}\u{1F0CF}\u{1F18E}\u{1F191}-\u{1F19A}\u{1F200}-\u{1F320}\u{1F32D}-\u{1F335}\u{1F337}-\u{1F37C}\u{1F37E}-\u{1F393}\u{1F3A0}-\u{1F3CA}\u{1F3CF}-\u{1F3D3}\u{1F3E0}-\u{1F3F0}\u{1F3F4}\u{1F3F8}-\u{1F43E}\u{1F440}\u{1F442}-\u{1F4FC}\u{1F4FF}-\u{1F53D}\u{1F54B}-\u{1F54E}\u{1F550}-\u{1F567}\u{1F57A}\u{1F595}\u{1F596}\u{1F5A4}\u{1F5FB}-\u{1F64F}\u{1F680}-\u{1F6C5}\u{1F6CC}\u{1F6D0}-\u{1F6D2}\u{1F6D5}-\u{1F6D7}\u{1F6DD}-\u{1F6DF}\u{1F6EB}\u{1F6EC}\u{1F6F4}-\u{1F6FC}\u{1F7E0}-\u{1F7EB}\u{1F7F0}\u{1F90C}-\u{1F93A}\u{1F93C}-\u{1F945}\u{1F947}-\u{1F9FF}\u{1FA70}-\u{1FAFF}\u{20000}-\u{2FFFD}\u{30000}-\u{3FFFD}]$/u;
  // East Asian Ambiguous: width depends on the terminal's font, so it is a
  // constructor option.
  const AMBIGUOUS =
    /^[\u00a1\u00a4\u00a7\u00a8\u00aa\u00ad\u00ae\u00b0-\u00b4\u00b6-\u00ba\u00bc-\u00bf\u00c6\u00d0\u00d7\u00d8\u00de-\u00e1\u00e6\u00e8-\u00ea\u00ec\u00ed\u00f0\u00f2\u00f3\u00f7-\u00fa\u00fc\u00fe\u0101\u0111\u0113\u011b\u0126\u0127\u012b\u0131-\u0133\u0138\u013f-\u0142\u0144\u0148-\u014b\u014d\u0152\u0153\u0166\u0167\u016b\u01ce\u01d0\u01d2\u01d4\u01d6\u01d8\u01da\u01dc\u0251\u0261\u02c4\u02c7\u02c9-\u02cb\u02cd\u02d0\u02d8-\u02db\u02dd\u02df\u0391-\u03a9\u03b1-\u03c1\u03c3-\u03c9\u0401\u0410-\u044f\u0451\u2010\u2013-\u2016\u2018\u2019\u201c\u201d\u2020-\u2022\u2024-\u2027\u2030\u2032\u2033\u2035\u203b\u203e\u2074\u207f\u2081-\u2084\u20ac\u2103\u2105\u2109\u2113\u2116\u2121\u2122\u2126\u212b\u2153\u2154\u215b-\u215e\u2160-\u216b\u2170-\u2179\u2189\u2190-\u2199\u21b8\u21b9\u21d2\u21d4\u21e7\u2200\u2202\u2203\u2207\u2208\u220b\u220f\u2211\u2215\u221a\u221d-\u2220\u2223\u2225\u2227-\u222c\u222e\u2234-\u2237\u223c\u223d\u2248\u224c\u2252\u2260\u2261\u2264-\u2267\u226a\u226b\u226e\u226f\u2282\u2283\u2286\u2287\u2295\u2299\u22a5\u22bf\u2312\u2460-\u24e9\u24eb-\u254b\u2550-\u2573\u2580-\u258f\u2592-\u2595\u25a0\u25a1\u25a3-\u25a9\u25b2\u25b3\u25b6\u25b7\u25bc\u25bd\u25c0\u25c1\u25c6-\u25c8\u25cb\u25ce-\u25d1\u25e2-\u25e5\u25ef\u2605\u2606\u2609\u260e\u260f\u2614\u2615\u261c\u261e\u2640\u2642\u2660\u2661\u2663-\u2665\u2667-\u266a\u266c\u266d\u266f\u273d\u2776-\u277f\ufffd]$/u;

  const graphemeIterator = (() => {
    try {
      const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      return (s) => {
        const out = [];
        for (const { segment } of seg.segment(s)) {
          out.push(segment);
        }
        return out;
      };
    } catch {
      // Intl.Segmenter is always present on Node >= 16, but fall back to code
      // points rather than crash the renderer if it is ever missing.
      return (s) => Array.from(s);
    }
  })();

  // Chalk's open code -> close code table.  endCode matters beyond cosmetics:
  // the renderer keys "this cell paints a background" off a close code of
  // 49m/27m/24m/29m/55m.
  const closeFor = (code) => {
    if (code === 1 || code === 2) return 22;
    if (code === 3) return 23;
    if (code === 4 || code === 21) return 24;
    if (code === 5 || code === 6) return 25;
    if (code === 7) return 27;
    if (code === 8) return 28;
    if (code === 9) return 29;
    if (code === 53) return 55;
    if ((code >= 30 && code <= 38) || code === 39 || (code >= 90 && code <= 97)) return 39;
    if ((code >= 40 && code <= 48) || code === 49 || (code >= 100 && code <= 107)) return 49;
    return 0;
  };
  const RESET_CODES = new Set([22, 23, 24, 25, 27, 28, 29, 39, 49, 55]);

  class CellSegmenter {
    constructor(options) {
      const opts = options || {};
      const screen = opts.screen || {};
      this.ambiguousIsNarrow = opts.ambiguousIsNarrow !== false;
      this.substitute = Array.isArray(opts.substitute) ? opts.substitute : [];
      this.widthMask = screen.widthMask === undefined ? 3 : screen.widthMask;
      this.narrow = screen.narrow === undefined ? 0 : screen.narrow;
      this.wide = screen.wide === undefined ? 1 : screen.wide;
      this.spacerTail = screen.spacerTail === undefined ? 2 : screen.spacerTail;
      this.spacerHead = screen.spacerHead === undefined ? 3 : screen.spacerHead;
      this.emptyCharIndex = screen.emptyCharIndex === undefined ? 0 : screen.emptyCharIndex;
      this.spacerCharIndex = screen.spacerCharIndex === undefined ? 1 : screen.spacerCharIndex;
      this.emptyWord = screen.emptyWord === undefined ? 0 : screen.emptyWord;
      this.tabWidth = screen.tabWidth === undefined ? 8 : screen.tabWidth;

      // The char pool these indices feed is seeded with " " then "", so the
      // grapheme table has to start the same way.
      this.graphemes = [" ", ""];
      this.sgrKeys = [""];
      this.sgrCloseKeys = [""];
      this.uris = [""];

      this._graphemeMap = new Map([[" ", 0], ["", 1]]);
      this._sgrMap = new Map([["", 0]]);
      this._uriMap = new Map([["", 0]]);

      // Scratch buffers, reused across segment() calls.
      this._char = [];
      this._meta = [];
      this._runSgr = [];
      this._runUri = [];
    }

    _substituted(cp) {
      const ranges = this.substitute;
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        if (cp >= r[0] && cp <= r[1]) return true;
      }
      return false;
    }

    _codePointWidth(cp) {
      if (cp < 32 || (cp >= 127 && cp < 160)) return 0;
      const ch = String.fromCodePoint(cp);
      if (ZERO_WIDTH.test(ch)) return 0;
      if (cp > 0xffff ? WIDE_ASTRAL.test(ch) : WIDE.test(ch)) return 2;
      if (!this.ambiguousIsNarrow && AMBIGUOUS.test(ch)) return 2;
      return 1;
    }

    // Width of a whole grapheme cluster: the widest of its code points, with
    // an emoji presentation selector forcing two columns.
    clusterWidth(cluster) {
      let w = 0;
      let emojiPresentation = false;
      for (const ch of cluster) {
        const cp = ch.codePointAt(0);
        if (cp === 0xfe0f) emojiPresentation = true;
        if (this._substituted(cp)) continue;
        const cw = this._codePointWidth(cp);
        if (cw > w) w = cw;
      }
      if (emojiPresentation && w === 1) w = 2;
      return w;
    }

    _internGrapheme(cluster) {
      const hit = this._graphemeMap.get(cluster);
      if (hit !== undefined) return hit;
      const id = this.graphemes.length;
      this.graphemes.push(cluster);
      this._graphemeMap.set(cluster, id);
      return id;
    }

    _internSgr(openKey, closeKey) {
      if (openKey === "") return 0;
      const hit = this._sgrMap.get(openKey);
      if (hit !== undefined) return hit;
      const id = this.sgrKeys.length;
      this.sgrKeys.push(openKey);
      this.sgrCloseKeys.push(closeKey);
      this._sgrMap.set(openKey, id);
      return id;
    }

    _internUri(uri) {
      if (!uri) return 0;
      const hit = this._uriMap.get(uri);
      if (hit !== undefined) return hit;
      const id = this.uris.length;
      this.uris.push(uri);
      this._uriMap.set(uri, id);
      return id;
    }

    segment(text, cells, runs, reordered) {
      const str = text === undefined || text === null ? "" : String(text);
      const chars = this._char;
      const metas = this._meta;
      const runSgr = this._runSgr;
      const runUri = this._runUri;
      chars.length = 0;
      metas.length = 0;
      runSgr.length = 0;
      runUri.length = 0;

      const open = []; // active SGR open sequences, in application order
      const close = []; // their matching close sequences
      let uri = "";
      let run = -1;
      let runStale = true;

      const currentRun = () => {
        if (!runStale) return run;
        const sgrId = this._internSgr(open.join("\0"), close.join("\0"));
        const uriId = this._internUri(uri);
        if (run >= 0 && runSgr[run] === sgrId && runUri[run] === uriId) {
          runStale = false;
          return run;
        }
        run = runSgr.length;
        runSgr.push(sgrId);
        runUri.push(uriId);
        runStale = false;
        return run;
      };

      const applySgr = (params) => {
        for (const code of parseSgr(params)) {
          if (code.reset) {
            open.length = 0;
            close.length = 0;
            runStale = true;
            continue;
          }
          const endCode = closeFor(code.value);
          if (RESET_CODES.has(code.value)) {
            // A close code clears whatever it closes instead of stacking.
            for (let i = close.length - 1; i >= 0; i--) {
              if (close[i] === "\x1b[" + code.value + "m") {
                open.splice(i, 1);
                close.splice(i, 1);
              }
            }
            runStale = true;
            continue;
          }
          const seq = "\x1b[" + code.text + "m";
          const endSeq = "\x1b[" + endCode + "m";
          for (let i = close.length - 1; i >= 0; i--) {
            if (close[i] === endSeq) {
              open.splice(i, 1);
              close.splice(i, 1);
            }
          }
          open.push(seq);
          close.push(endSeq);
          runStale = true;
        }
      };

      let i = 0;
      while (i < str.length) {
        let j = i;
        while (j < str.length) {
          const cc = str.charCodeAt(j);
          if (cc === 0x1b || cc === 0x9b) break;
          j++;
        }
        if (j > i) {
          const chunk = str.slice(i, j);
          for (const cluster of graphemeIterator(chunk)) {
            if (cluster === "\t") {
              chars.push(this.emptyCharIndex);
              metas.push(CELL_TAB | (currentRun() << CELL_RUN_SHIFT));
              continue;
            }
            if (cluster === "\n" || cluster === "\r") continue;
            const w = this.clusterWidth(cluster);
            if (w === 0) continue;
            chars.push(this._internGrapheme(cluster));
            metas.push((w & CELL_WIDTH_MASK) | (currentRun() << CELL_RUN_SHIFT));
          }
        }
        if (j >= str.length) break;
        const seq = matchEscape(str, j);
        if (!seq) {
          i = j + 1;
          continue;
        }
        if (seq.kind === "sgr") {
          applySgr(seq.params);
        } else if (seq.kind === "osc8") {
          uri = seq.uri;
          runStale = true;
        }
        i = j + seq.length;
      }

      const count = chars.length;
      const runCount = runSgr.length;
      if (cells.length < count * 2 || runs.length < runCount * 2) {
        return -Math.max(count, runCount, 1);
      }
      for (let k = 0; k < count; k++) {
        cells[2 * k] = chars[k];
        cells[2 * k + 1] = metas[k];
      }
      for (let k = 0; k < runCount; k++) {
        runs[2 * k] = runSgr[k];
        runs[2 * k + 1] = runUri[k];
      }
      return count;
    }

    paint(screenCells, screenWidth, x, y, cells, count, _unused, charIndices, runWords) {
      const rowBase = y * screenWidth;
      let col = x;
      let dirtyStart = x;
      let dirtyEnd = x;

      const put = (column, charIndex, word) => {
        if (column < 0 || column >= screenWidth) return;
        const at = (rowBase + column) << 1;
        if (screenCells[at] !== charIndex || screenCells[at + 1] !== word) {
          screenCells[at] = charIndex;
          screenCells[at + 1] = word;
        }
        if (column < dirtyStart) dirtyStart = column;
        if (column + 1 > dirtyEnd) dirtyEnd = column + 1;
      };

      // Painting over the tail of a wide character leaves its lead cell
      // pointing at a glyph that is no longer two columns wide; blank it.
      if (x > 0 && x < screenWidth) {
        const at = (rowBase + x) << 1;
        if ((screenCells[at + 1] & this.widthMask) === this.spacerTail) {
          const lead = (rowBase + x - 1) << 1;
          screenCells[lead] = this.emptyCharIndex;
          screenCells[lead + 1] = this.emptyWord;
          dirtyStart = x - 1;
          if (dirtyEnd < x) dirtyEnd = x;
        }
      }

      for (let k = 0; k < count && col < screenWidth; k++) {
        const meta = cells[2 * k + 1];
        const word = runWords[meta >>> CELL_RUN_SHIFT];
        if ((meta & CELL_TAB) !== 0) {
          let advance = this.tabWidth - (col % this.tabWidth);
          while (advance-- > 0 && col < screenWidth) {
            put(col, this.emptyCharIndex, word | this.narrow);
            col++;
          }
          continue;
        }
        const w = meta & CELL_WIDTH_MASK;
        if (w === 0) continue;
        if (w >= 2) {
          if (col + 1 >= screenWidth) {
            // No room for both halves: leave a blank rather than a glyph that
            // would wrap onto the next row.
            put(col, this.emptyCharIndex, word | this.narrow);
            col++;
            break;
          }
          put(col, charIndices[cells[2 * k]], word | this.wide);
          put(col + 1, this.spacerCharIndex, word | this.spacerTail);
          col += 2;
        } else {
          put(col, charIndices[cells[2 * k]], word | this.narrow);
          col++;
        }
      }

      // Same repair at the trailing edge: a spacer whose lead we just
      // overwrote has to go.
      if (col > x && col < screenWidth) {
        const at = (rowBase + col) << 1;
        if ((screenCells[at + 1] & this.widthMask) === this.spacerTail) {
          screenCells[at] = this.emptyCharIndex;
          screenCells[at + 1] = this.emptyWord;
          if (col + 1 > dirtyEnd) dirtyEnd = col + 1;
        }
      }

      if (dirtyEnd <= dirtyStart) return col;
      return col + dirtyStart * DIRTY_START + dirtyEnd * DIRTY_END;
    }

    setCell(screenCells, screenWidth, x, y, charIndex, word) {
      const at = ((y * screenWidth) + x) << 1;
      if (screenCells[at] === charIndex && screenCells[at + 1] === word) {
        return x + 1;
      }
      screenCells[at] = charIndex;
      screenCells[at + 1] = word;
      return x + 1 + x * DIRTY_START + (x + 1) * DIRTY_END;
    }
  }

  // Split an SGR parameter string into individual codes, keeping the 256-colour
  // and truecolour forms together so they round-trip through sgrKeys.
  function parseSgr(params) {
    const out = [];
    if (params === "") return [{ reset: true }];
    const parts = params.split(";");
    for (let i = 0; i < parts.length; i++) {
      const n = parts[i] === "" ? 0 : Number(parts[i]);
      if (!Number.isFinite(n)) continue;
      if (n === 0) {
        out.push({ reset: true });
        continue;
      }
      if ((n === 38 || n === 48 || n === 58) && parts[i + 1] === "5" && parts[i + 2] !== undefined) {
        out.push({ value: n, text: n + ";5;" + parts[i + 2] });
        i += 2;
        continue;
      }
      if ((n === 38 || n === 48 || n === 58) && parts[i + 1] === "2" && parts[i + 4] !== undefined) {
        out.push({ value: n, text: n + ";2;" + parts[i + 2] + ";" + parts[i + 3] + ";" + parts[i + 4] });
        i += 4;
        continue;
      }
      out.push({ value: n, text: String(n) });
    }
    return out;
  }

  // Classify the escape sequence at `i`; returns null when there is none.
  function matchEscape(s, i) {
    const c = s.charCodeAt(i);
    if (c !== 0x1b && c !== 0x9b) return null;
    const csi = c === 0x9b;
    let j = i + (csi ? 1 : 1);
    const intro = csi ? "[" : s[i + 1];
    if (intro === "[") {
      if (!csi) j = i + 2;
      while (j < s.length) {
        const b = s.charCodeAt(j);
        if (b >= 0x40 && b <= 0x7e) {
          const seq = s.slice(i, j + 1);
          if (s[j] === "m") {
            return { kind: "sgr", length: seq.length, params: s.slice(i + (csi ? 1 : 2), j) };
          }
          return { kind: "csi", length: seq.length };
        }
        j++;
      }
      return { kind: "csi", length: s.length - i };
    }
    if (intro === "]") {
      j = i + 2;
      let end = -1;
      let termLen = 0;
      while (j < s.length) {
        if (s.charCodeAt(j) === 0x07) {
          end = j;
          termLen = 1;
          break;
        }
        if (s.charCodeAt(j) === 0x1b && s[j + 1] === "\\") {
          end = j;
          termLen = 2;
          break;
        }
        j++;
      }
      if (end < 0) return { kind: "osc", length: s.length - i };
      const body = s.slice(i + 2, end);
      const length = end - i + termLen;
      // OSC 8 ; params ; URI  -- an empty URI closes the hyperlink.
      if (body.startsWith("8;")) {
        const semi = body.indexOf(";", 2);
        return { kind: "osc8", length, uri: semi < 0 ? "" : body.slice(semi + 1) };
      }
      return { kind: "osc", length };
    }
    if (intro === undefined) return null;
    return { kind: "esc", length: 2 };
  }

  const antStubs = globalThis.Bun.ant && typeof globalThis.Bun.ant === "object" ? globalThis.Bun.ant : {};
  globalThis.Bun.ant = Object.assign(antStubs, {
    CellSegmenter,
    setDumpable() {},
    memoryPressureLevel() { return 0; },
    getPeerUid() { return -1; },
    getPeerPid() { return -1; },
  });
}

// --- 2.1.287 addition: widths that match the cell model ---------------------
// The renderer measures with Bun.stringWidth in a few places and lays out with
// CellSegmenter everywhere else; if the two disagree, text is clipped or
// overruns its box.  Route both through the same width table, and honour the
// { ambiguousIsNarrow } option the callers pass.
{
  const measure = new globalThis.Bun.ant.CellSegmenter({ ambiguousIsNarrow: true });
  const measureWide = new globalThis.Bun.ant.CellSegmenter({ ambiguousIsNarrow: false });
  globalThis.Bun.stringWidth = function stringWidth(input, options) {
    if (!input) return 0;
    const str = typeof input === "string" ? input : String(input);
    const seg = options && options.ambiguousIsNarrow === false ? measureWide : measure;
    const cells = new Int32Array(Math.max(64, str.length * 2));
    const runs = new Int32Array(64);
    let count = seg.segment(str, cells, runs, false);
    if (count < 0) {
      const grown = new Int32Array(-count * 2);
      const grownRuns = new Int32Array(Math.max(64, -count * 2));
      count = seg.segment(str, grown, grownRuns, false);
      let w = 0;
      for (let i = 0; i < count; i++) {
        const meta = grown[2 * i + 1];
        w += (meta & 256) !== 0 ? 8 - (w % 8) : meta & 255;
      }
      return w;
    }
    let w = 0;
    for (let i = 0; i < count; i++) {
      const meta = cells[2 * i + 1];
      w += (meta & 256) !== 0 ? 8 - (w % 8) : meta & 255;
    }
    return w;
  };
}

// --- worker global: self ---------------------------------------------------
// Bun gives worker threads the Web Worker global scope, so code bundled for a
// worker refers to `self`.  Node's worker_threads does not define it, and the
// function-hooks worker dies with "ReferenceError: self is not defined" before
// it handles its first message.
//
// Define it off the main thread only.  The CLI bundle feature-tests
// `typeof self` in eleven places to decide whether it is running in a
// browser-like environment; on the main thread it has to keep seeing
// undefined, or those branches flip.
try {
  const { isMainThread } = require("node:worker_threads");
  if (!isMainThread && typeof globalThis.self === "undefined") {
    globalThis.self = globalThis;
  }
} catch {
  // worker_threads is always present on supported Node versions; if it is
  // not, the main thread is the only thread and there is nothing to define.
}

// --- Bun.Transpiler --------------------------------------------------------
// Used to load plugin hook files written in TypeScript.  The CLI picks a
// loader from the extension -- .ts -> "ts", .tsx -> "tsx", .jsx -> "jsx",
// .js/.mjs -> "js" -- and only calls the transpiler when the loader is not
// "js":
//
//   new Bun.Transpiler({ loader, macro: false }).transformSync(code)
//
// The REPL path also uses `new Bun.Transpiler({ loader: "js", replMode: true })`
// with scanImports(), to refuse code that pulls in modules inside the sealed
// vm context.
//
// TypeScript is handled by Node's own type stripper (node:module, Node >= 22.6
// for strip, >= 23 for transform).  JSX is not: Node has no JSX transform and
// hand-rolling one that silently mis-parses a user's hook would be worse than
// failing, so .tsx/.jsx files that actually contain JSX get a clear error
// instead of wrong output.  A .tsx file with no JSX in it still works.
{
  const nodeModule = require("node:module");

  // The type stripper is still flagged experimental and warns once per
  // process, on stderr, which would land in the middle of the CLI's output.
  const quietly = (fn) => {
    const previous = process.emitWarning;
    process.emitWarning = function (warning, ...rest) {
      const text = typeof warning === "string" ? warning : (warning && warning.message) || "";
      if (text.indexOf("stripTypeScriptTypes") !== -1) {
        return;
      }
      return previous.call(process, warning, ...rest);
    };
    try {
      return fn();
    } finally {
      process.emitWarning = previous;
    }
  };

  const stripTypes = (code, mode) => {
    if (typeof nodeModule.stripTypeScriptTypes !== "function") {
      throw new Error(
        "Bun.Transpiler: TypeScript hooks need node:module.stripTypeScriptTypes, " +
        "added in Node 22.6 (and Node 23 for enums and namespaces). This is " +
        "Node " + process.versions.node + "."
      );
    }
    return quietly(() => nodeModule.stripTypeScriptTypes(code, { mode: mode }));
  };

  // "strip" blanks type annotations in place, so line and column numbers --
  // and comments -- survive, and a stack trace from a user's hook still points
  // at the right place.  It cannot express enums, namespaces or parameter
  // properties, which is what "transform" is for; that one regenerates the
  // source, so only fall back to it when strip actually fails.
  const toJavaScript = (code) => {
    try {
      return stripTypes(code, "strip");
    } catch (stripError) {
      try {
        return stripTypes(code, "transform");
      } catch (transformError) {
        transformError.stripError = stripError;
        throw transformError;
      }
    }
  };

  const jsxUnsupported = (loader, cause) => {
    const error = new SyntaxError(
      'Bun.Transpiler: the "' + loader + '" loader needs a JSX transform, which this ' +
      "Node build of Claude Code does not provide. Write the hook in plain " +
      "TypeScript or JavaScript (.ts/.js), or precompile the JSX yourself. " +
      "Underlying parse error: " + ((cause && cause.message) || String(cause))
    );
    error.cause = cause;
    return error;
  };

  // Walk the source skipping comments and string/template literals, so an
  // "import(" inside a comment or a string is not mistaken for a real one.
  // Regular-expression literals are not tracked; one containing an import or
  // require call is implausible enough to live with, and the only caller
  // treats a miss as "no imports".
  const scanImports = (input) => {
    const code = String(input === undefined || input === null ? "" : input);
    const found = [];
    const spec = /^\s*\(?\s*(['"])([^'"]*)\1/;
    let i = 0;
    while (i < code.length) {
      const c = code[i];
      const next = code[i + 1];
      if (c === "/" && next === "/") {
        const nl = code.indexOf("\n", i);
        i = nl < 0 ? code.length : nl + 1;
        continue;
      }
      if (c === "/" && next === "*") {
        const close = code.indexOf("*/", i + 2);
        i = close < 0 ? code.length : close + 2;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        const quote = c;
        i += 1;
        while (i < code.length) {
          if (code[i] === "\\") {
            i += 2;
            continue;
          }
          if (code[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      // Keyword candidates only at an identifier boundary.
      const before = i === 0 ? "" : code[i - 1];
      if (!/[A-Za-z0-9_$.]/.test(before)) {
        if (code.startsWith("import", i)) {
          const rest = code.slice(i + 6);
          if (/^\s*\(/.test(rest)) {
            const m = spec.exec(rest);
            found.push({ kind: "dynamic-import", path: m ? m[2] : "" });
          } else if (/^[\s'"{*]/.test(rest)) {
            const from = /\bfrom\s*(['"])([^'"]*)\1/.exec(rest.slice(0, 400));
            const bare = spec.exec(rest);
            found.push({ kind: "import-statement", path: from ? from[2] : bare ? bare[2] : "" });
          }
          i += 6;
          continue;
        }
        if (code.startsWith("require", i) && /^\s*\(/.test(code.slice(i + 7))) {
          const m = spec.exec(code.slice(i + 7));
          found.push({ kind: "require-call", path: m ? m[2] : "" });
          i += 7;
          continue;
        }
        if (code.startsWith("export", i)) {
          const from = /^[^;\n]*\bfrom\s*(['"])([^'"]*)\1/.exec(code.slice(i + 6, i + 406));
          if (from) {
            found.push({ kind: "import-statement", path: from[2] });
          }
          i += 6;
          continue;
        }
      }
      i += 1;
    }
    return found;
  };

  const scanExports = (code) => {
    const names = [];
    const re = /(?:^|[;\s}])export\s+(?:default|(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*))/g;
    let m;
    while ((m = re.exec(String(code || ""))) !== null) {
      names.push(m[1] || m[2] || m[3] || "default");
    }
    return names;
  };

  class Transpiler {
    constructor(options) {
      this.options = options || {};
      // Bun defaults to "jsx"; default to passthrough here instead, so an
      // unspecified loader cannot quietly reformat plain JavaScript.
      this.loader = this.options.loader || "js";
    }

    transformSync(code, loader) {
      const source = String(code === undefined || code === null ? "" : code);
      const which = typeof loader === "string" ? loader : this.loader;
      if (which === "js" || which === "mjs" || which === "cjs") {
        return source;
      }
      if (which === "ts") {
        return toJavaScript(source);
      }
      if (which === "tsx") {
        try {
          return toJavaScript(source);
        } catch (e) {
          throw jsxUnsupported(which, e);
        }
      }
      if (which === "jsx") {
        // No TypeScript to remove, so a successful parse means there is no
        // JSX either: hand back the original bytes rather than a regenerated
        // copy.
        try {
          stripTypes(source, "strip");
          return source;
        } catch (e) {
          throw jsxUnsupported(which, e);
        }
      }
      return source;
    }

    transform(code, loader) {
      try {
        return Promise.resolve(this.transformSync(code, loader));
      } catch (e) {
        return Promise.reject(e);
      }
    }

    scan(code) {
      return { imports: scanImports(code), exports: scanExports(code) };
    }

    scanImports(code) {
      return scanImports(code);
    }
  }

  globalThis.Bun.Transpiler = Transpiler;
}

// --- 2.1.332 additions: Bun.hash.{crc32,xxHash32,xxHash64} ------------------
// 2.1.332 calls these unguarded: xxHash64 keys thinking-block signatures,
// crc32 frames binary request bodies, xxHash32 compares terminal probes.
// Results must be the real algorithms (they are compared across runs and
// with the server), so these follow the xxHash spec and are checked against
// xxhsum(1) by files/test-polyfill.js.
{
  const zlib = require("node:zlib");
  const bytesOf = (data) => {
    if (typeof data === "string") return Buffer.from(data, "utf8");
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return Buffer.from(String(data), "utf8");
  };

  const P32_1 = 2654435761, P32_2 = 2246822519, P32_3 = 3266489917;
  const P32_4 = 668265263, P32_5 = 374761393;
  const rotl32 = (x, r) => ((x << r) | (x >>> (32 - r))) >>> 0;
  const round32 = (acc, lane) => Math.imul(rotl32((acc + Math.imul(lane, P32_2)) >>> 0, 13), P32_1) >>> 0;

  function xxHash32(data, seed = 0) {
    const b = bytesOf(data), len = b.length;
    seed >>>= 0;
    let i = 0, h;
    if (len >= 16) {
      let v1 = (seed + P32_1 + P32_2) >>> 0, v2 = (seed + P32_2) >>> 0;
      let v3 = seed, v4 = (seed - P32_1) >>> 0;
      for (; i <= len - 16; i += 16) {
        v1 = round32(v1, b.readUInt32LE(i));
        v2 = round32(v2, b.readUInt32LE(i + 4));
        v3 = round32(v3, b.readUInt32LE(i + 8));
        v4 = round32(v4, b.readUInt32LE(i + 12));
      }
      h = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
    } else {
      h = (seed + P32_5) >>> 0;
    }
    h = (h + len) >>> 0;
    for (; i <= len - 4; i += 4)
      h = Math.imul(rotl32((h + Math.imul(b.readUInt32LE(i), P32_3)) >>> 0, 17), P32_4) >>> 0;
    for (; i < len; i++)
      h = Math.imul(rotl32((h + Math.imul(b[i], P32_5)) >>> 0, 11), P32_1) >>> 0;
    h = Math.imul(h ^ (h >>> 15), P32_2) >>> 0;
    h = Math.imul(h ^ (h >>> 13), P32_3) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }

  const M64 = (x) => BigInt.asUintN(64, x);
  const P64_1 = 11400714785074694791n, P64_2 = 14029467366897019727n;
  const P64_3 = 1609587929392839161n, P64_4 = 9650029242287828579n;
  const P64_5 = 2870177450012600261n;
  const rotl64 = (x, r) => M64((x << BigInt(r)) | (x >> BigInt(64 - r)));
  const round64 = (acc, lane) => M64(rotl64(M64(acc + M64(lane * P64_2)), 31) * P64_1);
  const merge64 = (acc, v) => M64(M64(acc ^ round64(0n, v)) * P64_1 + P64_4);

  function xxHash64(data, seed = 0n) {
    const b = bytesOf(data), len = b.length;
    const s = M64(BigInt(seed));
    let i = 0, h;
    if (len >= 32) {
      let v1 = M64(s + P64_1 + P64_2), v2 = M64(s + P64_2), v3 = s, v4 = M64(s - P64_1);
      for (; i <= len - 32; i += 32) {
        v1 = round64(v1, b.readBigUInt64LE(i));
        v2 = round64(v2, b.readBigUInt64LE(i + 8));
        v3 = round64(v3, b.readBigUInt64LE(i + 16));
        v4 = round64(v4, b.readBigUInt64LE(i + 24));
      }
      h = M64(rotl64(v1, 1) + rotl64(v2, 7) + rotl64(v3, 12) + rotl64(v4, 18));
      h = merge64(merge64(merge64(merge64(h, v1), v2), v3), v4);
    } else {
      h = M64(s + P64_5);
    }
    h = M64(h + BigInt(len));
    for (; i <= len - 8; i += 8)
      h = M64(rotl64(h ^ round64(0n, b.readBigUInt64LE(i)), 27) * P64_1 + P64_4);
    if (i <= len - 4) {
      h = M64(rotl64(h ^ M64(BigInt(b.readUInt32LE(i)) * P64_1), 23) * P64_2 + P64_3);
      i += 4;
    }
    for (; i < len; i++)
      h = M64(rotl64(h ^ M64(BigInt(b[i]) * P64_5), 11) * P64_1);
    h = M64((h ^ (h >> 33n)) * P64_2);
    h = M64((h ^ (h >> 29n)) * P64_3);
    return h ^ (h >> 32n);
  }

  const hash = globalThis.Bun.hash;
  hash.crc32 = (data, seed = 0) => zlib.crc32(bytesOf(data), seed >>> 0);
  hash.xxHash32 = xxHash32;
  hash.xxHash64 = xxHash64;

  // --- Bun.gzipSync and friends: Bun returns plain Uint8Arrays; its
  // `library` option (zlib or libdeflate) only picks the implementation.
  const plain = (buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const zopts = (o) => {
    if (!o) return undefined;
    const { library, ...rest } = o;
    return rest;
  };
  const B = globalThis.Bun;
  B.gzipSync = (d, o) => plain(zlib.gzipSync(bytesOf(d), zopts(o)));
  B.gunzipSync = (d, o) => plain(zlib.gunzipSync(bytesOf(d), zopts(o)));
  B.deflateSync = (d, o) => plain(zlib.deflateRawSync(bytesOf(d), zopts(o)));
  B.inflateSync = (d, o) => plain(zlib.inflateRawSync(bytesOf(d), zopts(o)));

  // --- Bun.shrink: asks JSC to give memory back; V8 has no equivalent.
  B.shrink = () => {};

  // --- Bun.Archive (writing only): new Bun.Archive({ path: content }, {
  // compress: "gzip" }).bytes() is how 2.1.332 packs documents into a
  // tarball for a container.  Contents may be strings, buffers or Blobs.
  // Names longer than ustar's 100 bytes, or not ASCII, go in a pax header.
  const BLOCK = 512;
  function tarHeader(name, size, type, mtime) {
    const h = Buffer.alloc(BLOCK);
    const octal = (v, off, width) => h.write(v.toString(8).padStart(width - 1, "0") + "\0", off, "ascii");
    h.write(name, 0, 100, "utf8");
    octal(type === "x" ? 0o644 : 0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(size, 124, 12);
    octal(mtime, 136, 12);
    h.write(type, 156, "ascii");
    h.write("ustar\0" + "00", 257, "ascii");
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const c of h) sum += c;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    return h;
  }
  function paxRecord(key, value) {
    const body = ` ${key}=${value}\n`;
    let len = Buffer.byteLength(body);
    len += String(len).length;
    if (String(len).length !== String(len - String(len - String(len).length).length).length) len++;
    return `${len}${body}`;
  }
  const pad = (n) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

  class BunArchive {
    constructor(input, options) {
      if (input === null || typeof input !== "object" || ArrayBuffer.isView(input) ||
          input instanceof ArrayBuffer || input instanceof Blob)
        throw new TypeError("Bun.Archive polyfill: only writing from { path: content } is supported");
      this._entries = Object.entries(input);
      this._options = options || {};
    }
    async _content(v) {
      if (v instanceof Blob) return Buffer.from(await v.arrayBuffer());
      return bytesOf(v);
    }
    async bytes() {
      const mtime = Math.floor(Date.now() / 1000), parts = [];
      for (const [name, value] of this._entries) {
        const data = await this._content(value);
        if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) {
          const pax = Buffer.from(paxRecord("path", name), "utf8");
          parts.push(tarHeader("PaxHeader", pax.length, "x", mtime), pax, pad(pax.length));
        }
        parts.push(tarHeader(name.replace(/[^\x20-\x7e]/g, "_").slice(0, 100), data.length, "0", mtime),
          data, pad(data.length));
      }
      parts.push(Buffer.alloc(BLOCK * 2));
      let out = Buffer.concat(parts);
      const c = this._options.compress;
      if (c === "gzip" || c === true) out = zlib.gzipSync(out, { level: this._options.level });
      else if (c) throw new TypeError(`Bun.Archive polyfill: compress "${c}" not supported`);
      return plain(out);
    }
    async blob() {
      return new Blob([await this.bytes()]);
    }
  }
  B.Archive = BunArchive;

  // --- Bun.ant.ttyName(fd): the device path of a terminal fd, or null.
  // Node has no ttyname(3); match the fd's rdev against the tty nodes.
  B.ant = B.ant || {};
  B.ant.ttyName = (fd) => {
    let st;
    try {
      st = fs.fstatSync(fd);
    } catch {
      return null;
    }
    if (!st.isCharacterDevice()) return null;
    for (const dir of ["/dev/pts", "/dev"]) {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (dir === "/dev" && !/^(tty|pty|console|dty)/.test(n)) continue;
        const p = `${dir}/${n}`;
        try {
          const s = fs.statSync(p);
          if (s.isCharacterDevice() && s.rdev === st.rdev) return p;
        } catch {}
      }
    }
    return null;
  };
}

// --- NetBSD: rename/unlink/rmdir through /proc/self/fd/N --------------------
// The file tools pin a directory with an fd and, when readlink on
// /proc/self/fd/N works (it does on NetBSD's procfs), write through
// "/proc/self/fd/N/name".  NetBSD lets open, mkdir, link and chmod go
// through that path but fails rename, unlink and rmdir with EROFS, so every
// Write left a .tmp file and failed.  On EROFS, retry with the directory the
// fd names (readlink), which is what Linux would have reached.
if (process.platform === "netbsd") {
  const fsp = fs.promises;
  const PROC_FD = /^\/proc\/(self|\d+)\/fd\/(\d+)(\/.+)$/;
  const realPath = (p) => {
    const m = typeof p === "string" && PROC_FD.exec(p);
    if (!m || (m[1] !== "self" && Number(m[1]) !== process.pid)) return null;
    try {
      return fs.readlinkSync(`/proc/self/fd/${m[2]}`) + m[3];
    } catch {
      return null;
    }
  };
  // The arguments with procfs paths replaced, or null when there are none.
  const realArgs = (args, npaths) => {
    let changed = false;
    const out = args.slice();
    for (let i = 0; i < npaths; i++) {
      const r = realPath(out[i]);
      if (r !== null) out[i] = r, changed = true;
    }
    return changed ? out : null;
  };
  const wrap = (name, npaths) => {
    const sync = fs[`${name}Sync`], cb = fs[name], prom = fsp[name];
    fs[`${name}Sync`] = function (...args) {
      try {
        return sync.apply(fs, args);
      } catch (e) {
        const r = e && e.code === "EROFS" && realArgs(args, npaths);
        if (!r) throw e;
        return sync.apply(fs, r);
      }
    };
    fs[name] = function (...args) {
      const done = args[args.length - 1];
      if (typeof done !== "function") return cb.apply(fs, args);
      const rest = args.slice(0, -1);
      return cb.call(fs, ...rest, (e, ...res) => {
        const r = e && e.code === "EROFS" && realArgs(rest, npaths);
        if (!r) return done(e, ...res);
        cb.call(fs, ...r, done);
      });
    };
    fsp[name] = async function (...args) {
      try {
        return await prom.apply(fsp, args);
      } catch (e) {
        const r = e && e.code === "EROFS" && realArgs(args, npaths);
        if (!r) throw e;
        return prom.apply(fsp, r);
      }
    };
  };
  wrap("rename", 2);
  wrap("unlink", 1);
  wrap("rmdir", 1);
  wrap("rm", 1);
}
