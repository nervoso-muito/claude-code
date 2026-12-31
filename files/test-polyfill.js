// test-polyfill.js -- checks the Bun APIs bun-polyfill.js adds for 2.1.332.
// Usage: node test-polyfill.js /path/to/bun-polyfill.js   (TAP output)
// The xxHash results are compared with xxhsum(1) from sysutils/xxhash.
"use strict";
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

require(path.resolve(process.argv[2]));
const B = globalThis.Bun;
let n = 0, bad = 0;

async function check(name, fn) {
  let res;
  try {
    res = await fn();
  } catch (e) {
    name += `: ${e.message}`;
    res = false;
  }
  n++;
  if (!res) bad++;
  console.log(`${res ? "ok" : "not ok"} ${n} - ${name}`);
}

// xxhsum prints "<hex>  stdin"; -H0 is XXH32, -H1 is XXH64 (seed 0).
function ref(alg, buf) {
  return execFileSync("xxhsum", [`-H${alg}`, "-"], { input: buf }).toString().split(/\s/)[0];
}

const LENS = [1, 3, 4, 7, 8, 15, 16, 17, 31, 32, 33, 63, 64, 100, 257, 4096, 10007];

async function main() {
  await check("xxHash32 known vectors", () =>
    B.hash.xxHash32("") === 0x02cc5d05 && B.hash.xxHash32("abc") === 0x32d153ff);
  await check("xxHash64 known vectors", () =>
    B.hash.xxHash64("") === 0xef46db3751d8e999n &&
    B.hash.xxHash64("abc") === 0x44bc2cf5ad770999n);
  await check(`xxHash32 == xxhsum -H0 on ${LENS.length} lengths`, () => LENS.every((l) => {
    const b = crypto.randomBytes(l);
    return B.hash.xxHash32(b).toString(16).padStart(8, "0") === ref(0, b);
  }));
  await check(`xxHash64 == xxhsum -H1 on ${LENS.length} lengths`, () => LENS.every((l) => {
    const b = crypto.randomBytes(l);
    return B.hash.xxHash64(b).toString(16).padStart(16, "0") === ref(1, b);
  }));
  await check("xxHash32 hashes a typed array's bytes", () => {
    const a = new Int32Array([1, -2, 3, 0x7fffffff]);
    return B.hash.xxHash32(a) === B.hash.xxHash32(Buffer.from(a.buffer));
  });
  await check("xxHash32 on a subarray uses only the view", () => {
    const sub = crypto.randomBytes(64).subarray(5, 40);
    return B.hash.xxHash32(sub) === B.hash.xxHash32(Buffer.from(sub));
  });
  await check("xxHash seeds change the result", () =>
    B.hash.xxHash32("abc", 1) !== B.hash.xxHash32("abc") &&
    B.hash.xxHash64("abc", 1n) !== B.hash.xxHash64("abc") &&
    B.hash.xxHash64("abc", 1) === B.hash.xxHash64("abc", 1n));
  await check("xxHash64 result has toString(36)", () =>
    typeof B.hash.xxHash64("sig").toString(36) === "string");

  await check("crc32 known vector", () => B.hash.crc32("123456789") === 0xcbf43926);
  await check("crc32 is unsigned (fits writeUInt32BE)", () => {
    for (let i = 0; i < 50; i++) Buffer.alloc(4).writeUInt32BE(B.hash.crc32(crypto.randomBytes(37)));
    return true;
  });
  await check("Bun.hash(data) still callable", () => typeof B.hash("x") === "bigint");

  await check("gzipSync returns a gzip Uint8Array that round-trips", () => {
    const src = "hello ".repeat(1000);
    const z = B.gzipSync(src, { level: 1, library: "libdeflate" });
    return z instanceof Uint8Array && z[0] === 0x1f && z[1] === 0x8b &&
      zlib.gunzipSync(z).toString() === src;
  });
  await check("gunzipSync round-trips", () =>
    Buffer.from(B.gunzipSync(B.gzipSync(Buffer.from("abc")))).toString() === "abc");

  await check("shrink is a no-op", () => (B.shrink(), true));

  await check("Archive writes a tar.gz that tar(1) extracts", async () => {
    const long = "dir/" + "x".repeat(150) + ".md";
    const files = {
      "docs/a.txt": "alpha\n", "docs/ü-é.md": "beta ✓\n", [long]: "long\n",
      "docs/bin": new Uint8Array([0, 1, 2, 255]), "docs/blob": new Blob(["blob\n"]),
    };
    const bytes = await new B.Archive(files, { compress: "gzip" }).bytes();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bunarch-"));
    try {
      fs.writeFileSync(path.join(dir, "t.tgz"), bytes);
      execFileSync("tar", ["xzf", "t.tgz"], {
        cwd: dir, env: { ...process.env, LC_ALL: "en_US.UTF-8" } });
      const got = (p) => fs.readFileSync(path.join(dir, p));
      return bytes instanceof Uint8Array &&
        got("docs/a.txt").toString() === "alpha\n" &&
        got("docs/ü-é.md").toString() === "beta ✓\n" &&
        got(long).toString() === "long\n" &&
        got("docs/blob").toString() === "blob\n" &&
        Buffer.compare(got("docs/bin"), Buffer.from([0, 1, 2, 255])) === 0;
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
  await check("Archive without compress is a plain ustar", async () => {
    const b = Buffer.from(await new B.Archive({ a: "1" }).bytes());
    return b.length % 512 === 0 && b.subarray(257, 262).toString() === "ustar";
  });
  await check("Archive.blob() gives the same bytes", async () => {
    const a = new B.Archive({ a: "1" }, { compress: "gzip" });
    return (await a.blob()).size === (await a.bytes()).length;
  });

  await check("ant.ttyName gives a /dev path or null", () => {
    const t = B.ant.ttyName(0);
    return t === null || (typeof t === "string" && t.startsWith("/dev/"));
  });
  await check("ant.ttyName(-1) is null, not a throw", () => B.ant.ttyName(-1) === null);


  // NetBSD's procfs lets files be created through /proc/self/fd/N/name
  // but refuses rename, unlink and rmdir there with EROFS; the Write tool
  // writes through such paths whenever readlink(/proc/self/fd/N) works.
  await check("rename/unlink/rmdir through /proc/self/fd/N", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "procfd-"));
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const P = `/proc/self/fd/${fd}`, Q = `/proc/${process.pid}/fd/${fd}`;
    try {
      fs.writeFileSync(`${P}/a`, "x");
      fs.renameSync(`${P}/a`, `${P}/b`);
      await new Promise((res, rej) => fs.rename(`${Q}/b`, `${P}/c`, (e) => (e ? rej(e) : res())));
      await fs.promises.rename(`${P}/c`, `${dir}/d`);
      fs.writeFileSync(`${P}/e`, "y");
      fs.unlinkSync(`${P}/d`);
      await fs.promises.unlink(`${Q}/e`);
      fs.mkdirSync(`${P}/sub`);
      fs.rmdirSync(`${P}/sub`);
      fs.mkdirSync(`${P}/sub2`);
      await fs.promises.rmdir(`${P}/sub2`);
      return fs.readdirSync(dir).length === 0;
    } finally {
      fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  await check("ENOENT through /proc/self/fd/N stays ENOENT", () => {
    const fd = fs.openSync(os.tmpdir(), fs.constants.O_RDONLY);
    try {
      fs.unlinkSync(`/proc/self/fd/${fd}/no-such-file-${process.pid}`);
      return false;
    } catch (e) {
      return e.code === "ENOENT";
    } finally {
      fs.closeSync(fd);
    }
  });

  console.log(`1..${n}`);
  process.exitCode = bad ? 1 : 0;
}

main();
