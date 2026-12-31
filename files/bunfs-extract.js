// bunfs-extract.js -- recover the Claude Code JavaScript bundle from the
// Bun-compiled Linux executable.  Driven by the package Makefile's
// do-extract, post-extract and do-build targets; see ../CLAUDE.md for what
// each step means and why it is needed.
//
// Every layout constant Bun chose is *verified*, not assumed: the section is
// located through the ELF section header table, the trailer is checked
// against its magic, and the module table is cross-checked against the
// declared byte count.  Bun changes these between releases -- when an
// assumption breaks, this exits non-zero with the offending value rather than
// silently producing a corrupt bundle.

"use strict";

const fs = require("fs");
const path = require("path");

const BUN_SECTION = ".bun";
const BUN_MAGIC = "\n---- Bun! ----\n";
const TRAILER_LEN = 56; // magic (16) + the offsets struct before it
const MODULE_STRIDE = 52; // bytes per module table entry
const MODULE_HEADER = 8; // bytes before the first entry
const STRING_SKEW = 8; // constant added to every string pointer
const VFS_PREFIX = "/$bunfs/root/";
const HOOKS_WORKER = "src/plugins/functionHooks/hooks-worker/hooks-worker.js";
// lib/assets/src/plugins/functionHooks/hooks-worker/ -> lib/
const WORKER_POLYFILL = 'require("../../../../../bun-polyfill.js");\n';
// Pre-rewrite copies of every module the rewrite pass touches, so assets can
// be staged as they were extracted.
const ORIG_DIR = ".orig";

function die(msg) {
  process.stderr.write("bunfs-extract: " + msg + "\n");
  process.exit(1);
}

function isSource(name) {
  return /\.(js|mjs|cjs)$/.test(name) || name === "cli";
}

// ---------------------------------------------------------------- ELF ------

// Locate a section by name in an ELF64 little-endian file.  Returns
// { offset, size }.
function findSection(file, wanted) {
  const fd = fs.openSync(file, "r");
  try {
    const ehdr = Buffer.alloc(64);
    fs.readSync(fd, ehdr, 0, 64, 0);
    if (ehdr.toString("latin1", 0, 4) !== "\x7fELF") {
      die(file + " is not an ELF file");
    }
    if (ehdr[4] !== 2 || ehdr[5] !== 1) {
      die("expected a 64-bit little-endian ELF, got class=" + ehdr[4] + " data=" + ehdr[5]);
    }
    const shoff = Number(ehdr.readBigUInt64LE(0x28));
    const shentsize = ehdr.readUInt16LE(0x3a);
    const shnum = ehdr.readUInt16LE(0x3c);
    const shstrndx = ehdr.readUInt16LE(0x3e);

    const shdrs = Buffer.alloc(shentsize * shnum);
    fs.readSync(fd, shdrs, 0, shdrs.length, shoff);

    const strOff = Number(shdrs.readBigUInt64LE(shstrndx * shentsize + 0x18));
    const strSize = Number(shdrs.readBigUInt64LE(shstrndx * shentsize + 0x20));
    const shstr = Buffer.alloc(strSize);
    fs.readSync(fd, shstr, 0, strSize, strOff);

    for (let i = 0; i < shnum; i++) {
      const base = i * shentsize;
      const nameOff = shdrs.readUInt32LE(base);
      const end = shstr.indexOf(0, nameOff);
      const name = shstr.toString("latin1", nameOff, end < 0 ? undefined : end);
      if (name === wanted) {
        return {
          offset: Number(shdrs.readBigUInt64LE(base + 0x18)),
          size: Number(shdrs.readBigUInt64LE(base + 0x20)),
        };
      }
    }
    die("no " + wanted + " section -- is this really a Bun-compiled binary?");
  } finally {
    fs.closeSync(fd);
  }
}

function readSection(file, section) {
  const buf = Buffer.alloc(section.size);
  const fd = fs.openSync(file, "r");
  try {
    let got = 0;
    while (got < section.size) {
      const n = fs.readSync(fd, buf, got, Math.min(1 << 24, section.size - got), section.offset + got);
      if (n <= 0) die("short read of " + BUN_SECTION + " at " + got);
      got += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return buf;
}

// The offsets struct sits immediately before the 16-byte magic.  Field
// positions are relative to the end of the section.
function readTrailer(sec) {
  const size = sec.length;
  const magic = sec.toString("latin1", size - 16);
  if (magic !== BUN_MAGIC) {
    die("trailer magic mismatch: " + JSON.stringify(magic));
  }
  const byteCount = Number(sec.readBigUInt64LE(size - 48));
  const trailer = {
    byteCount: byteCount,
    modulesOffset: sec.readUInt32LE(size - 40),
    modulesLength: sec.readUInt32LE(size - 36),
    entryPointId: sec.readUInt32LE(size - 32),
  };
  if (byteCount !== size - TRAILER_LEN) {
    die(
      "byte_count " + byteCount + " != section size - " + TRAILER_LEN + " (" + (size - TRAILER_LEN) + ")" +
      " -- the trailer layout changed, re-derive it before trusting this script"
    );
  }
  if (trailer.modulesLength % MODULE_STRIDE !== 0) {
    die(
      "module table length " + trailer.modulesLength + " is not a multiple of " + MODULE_STRIDE +
      " -- the entry stride changed"
    );
  }
  if (trailer.modulesOffset + trailer.modulesLength > size) {
    die("module table runs past the end of the section");
  }
  return trailer;
}

// ------------------------------------------------------------- unpack ------

function cmdUnpack(binary, outDir) {
  const section = findSection(binary, BUN_SECTION);
  process.stdout.write(
    BUN_SECTION + " at 0x" + section.offset.toString(16) + ", " + section.size + " bytes\n"
  );
  const sec = readSection(binary, section);
  const trailer = readTrailer(sec);
  const expected = trailer.modulesLength / MODULE_STRIDE;
  process.stdout.write(
    "modules_ptr " + trailer.modulesOffset + "+" + trailer.modulesLength +
    " (" + expected + " entries), entry_point_id " + trailer.entryPointId + "\n"
  );

  fs.rmSync(outDir, { recursive: true, force: true });
  const names = [];
  let bytes = 0;
  const first = trailer.modulesOffset + MODULE_HEADER;
  // The bound is inclusive of the final entry: a bound of
  // `o + STRIDE <= modulesOffset + modulesLength` drops it, and it is a real
  // runtime asset.
  const last = first + trailer.modulesLength;
  for (let o = first; o + MODULE_STRIDE <= last; o += MODULE_STRIDE) {
    const nameOff = sec.readUInt32LE(o);
    const nameLen = sec.readUInt32LE(o + 4);
    const dataOff = sec.readUInt32LE(o + 8);
    const dataLen = sec.readUInt32LE(o + 12);
    const name = sec.toString("utf8", nameOff + STRING_SKEW, nameOff + STRING_SKEW + nameLen);
    if (!name.startsWith(VFS_PREFIX)) {
      die(
        "module " + names.length + " is named " + JSON.stringify(name.slice(0, 80)) +
        " -- expected a " + VFS_PREFIX + " path, so the stride or the +" + STRING_SKEW +
        " string skew is wrong"
      );
    }
    const rel = name.slice(VFS_PREFIX.length);
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, sec.subarray(dataOff + STRING_SKEW, dataOff + STRING_SKEW + dataLen));
    names.push(rel);
    bytes += dataLen;
  }
  if (names.length !== expected) {
    die("extracted " + names.length + " modules, expected " + expected);
  }

  const entry = names[trailer.entryPointId];
  if (entry === undefined) {
    die("entry_point_id " + trailer.entryPointId + " is out of range");
  }
  fs.writeFileSync(path.join(outDir, ".entry"), entry + "\n");
  fs.writeFileSync(path.join(outDir, ".modules"), names.join("\n") + "\n");
  process.stdout.write(
    "extracted " + names.length + " modules, " + bytes + " bytes; entry point " + entry + "\n"
  );
}

// ------------------------------------------------------------ rewrite ------

// Turn Bun's virtual-filesystem module specifiers into relative paths, and
// Bun-only module APIs into their CommonJS equivalents.  Asset path literals
// keep the /$bunfs/root/ prefix on purpose -- the port repoints those at
// build time, which is what keeps the distfile PREFIX-independent.
function cmdRewrite(moduleDir) {
  const list = fs.readFileSync(path.join(moduleDir, ".modules"), "utf8").trim().split("\n");
  const sources = list.filter(isSource);
  const counts = {
    specifiers: 0,
    bareImports: 0,
    metaRequire: 0,
    metaDirname: 0,
    metaDir: 0,
    metaUrl: 0,
  };
  const leftovers = [];
  const binary = [];

  for (const name of sources) {
    const file = path.join(moduleDir, name);
    const raw = fs.readFileSync(file);
    let s = raw.toString("utf8");
    // Not every .js module is JavaScript: chart.umd.min.js,
    // hljsBundle.generated.min.js and mermaid.min.js are zstd blobs that kept
    // their original names.  Decoding one as UTF-8 and writing it back turns
    // every invalid byte into U+FFFD and destroys it, so leave anything that
    // does not survive a UTF-8 round trip exactly as extracted.
    if (!Buffer.from(s, "utf8").equals(raw)) {
      binary.push(name);
      continue;
    }

    s = s.replace(
      /(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(["'])\/\$bunfs\/root\//g,
      (m, head, quote) => {
        counts.specifiers++;
        return head + quote + "./";
      }
    );
    s = s.replace(/(\bimport\s*)(["'])\/\$bunfs\/root\//g, (m, head, quote) => {
      counts.bareImports++;
      return head + quote + "./";
    });

    s = s.replace(/\bimport\.meta\.require\b/g, () => {
      counts.metaRequire++;
      return "require";
    });
    s = s.replace(/\bimport\.meta\.dirname\b/g, () => {
      counts.metaDirname++;
      return "__dirname";
    });
    s = s.replace(/\bimport\.meta\.dir\b/g, () => {
      counts.metaDir++;
      return "__dirname";
    });
    s = s.replace(/\bimport\.meta\.url\b/g, () => {
      counts.metaUrl++;
      return 'require("node:url").pathToFileURL(__filename).href';
    });

    const left = (s.match(/\bimport\.meta\b/g) || []).length;
    if (left > 0) leftovers.push(name + " (" + left + ")");
    if (s !== raw.toString("utf8")) {
      // Keep the original: a module that is bundle input here may also ship
      // as a runtime asset, and the rewrite is only correct for the former.
      const keep = path.join(moduleDir, ORIG_DIR, name);
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.writeFileSync(keep, raw);
      fs.writeFileSync(file, s);
    }
  }

  process.stdout.write(
    "rewrote " + (counts.specifiers + counts.bareImports) + " specifiers in " + sources.length +
    " files (" + counts.specifiers + " from/import()/require(), " + counts.bareImports + " bare)\n"
  );
  process.stdout.write(
    "import.meta.require " + counts.metaRequire + ", .dirname " + counts.metaDirname +
    ", .dir " + counts.metaDir + ", .url " + counts.metaUrl + "\n"
  );
  if (binary.length > 0) {
    process.stdout.write(
      "left " + binary.length + " non-text module(s) untouched: " + binary.join(" ") + "\n"
    );
  }
  if (leftovers.length > 0) {
    // Known-benign leftovers are error-message strings inside the bundled
    // JavaScript parser.  Anything else is a new Bun API that needs a
    // rewrite rule -- esbuild will fail on it, so review before bundling.
    process.stdout.write("remaining bare import.meta in: " + leftovers.join(", ") + "\n");
  }
}

// ------------------------------------------------------------- assets ------

// The bundle refers to its runtime assets by absolute string literal, not by
// import, so bundling does not resolve them.  Scanning those literals is what
// separates the ~200 files that must ship from the thousands of chunks that
// are already inlined.
function cmdAssets(bundle, moduleDir, outFile) {
  const s = fs.readFileSync(bundle, "utf8");
  const have = new Set(
    fs.readFileSync(path.join(moduleDir, ".modules"), "utf8").trim().split("\n")
  );
  const re = /\/\$bunfs\/root\/([A-Za-z0-9._\-\/]+)/g;
  const hits = new Set();
  let m;
  let total = 0;
  while ((m = re.exec(s)) !== null) {
    total++;
    hits.add(m[1]);
  }
  const wanted = [...hits].sort();
  const missing = wanted.filter((n) => !have.has(n));
  if (missing.length > 0) {
    die("bundle references " + missing.length + " assets that were not extracted: " + missing.join(" "));
  }
  fs.writeFileSync(outFile, wanted.join("\n") + "\n");

  const byExt = {};
  for (const n of wanted) {
    const e = path.extname(n) || "(none)";
    byExt[e] = (byExt[e] || 0) + 1;
  }
  const summary = Object.keys(byExt)
    .sort()
    .map((e) => e + " " + byExt[e])
    .join(", ");
  process.stdout.write(
    total + " asset references, " + wanted.length + " distinct files (" + summary + ")\n"
  );
}

// -------------------------------------------------------------- stage ------

function cmdStage(bundle, worker, moduleDir, assetList, stageDir, version) {
  const wanted = fs.readFileSync(assetList, "utf8").trim().split("\n");
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, "assets"), { recursive: true });
  fs.copyFileSync(bundle, path.join(stageDir, "claude-code-cli-" + version + ".js"));

  let bytes = 0;
  let sawWorker = false;
  let pristine = 0;
  for (const rel of wanted) {
    const dest = path.join(stageDir, "assets", rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (rel === HOOKS_WORKER) {
      // The function-hooks worker runs in its own Node worker thread, so it
      // gets its own bundle and has to load the polyfill itself: a worker
      // does not inherit the parent's --require.
      sawWorker = true;
      fs.writeFileSync(dest, WORKER_POLYFILL + fs.readFileSync(worker, "utf8"));
    } else {
      // Assets ship exactly as extracted.  The rewrite pass is for bundle
      // input: turning import.meta.url into require("node:url")... is right
      // for a chunk esbuild will inline, and wrong for runner-scaffold.mjs,
      // which the plugin-eval skill hands to the user to run as an ES module
      // where require and __filename do not exist.
      const orig = path.join(moduleDir, ORIG_DIR, rel);
      if (fs.existsSync(orig)) {
        pristine++;
        fs.copyFileSync(orig, dest);
      } else {
        fs.copyFileSync(path.join(moduleDir, rel), dest);
      }
    }
    bytes += fs.statSync(dest).size;
  }
  if (!sawWorker) {
    process.stdout.write(
      "note: " + HOOKS_WORKER + " is not referenced by this bundle; its separate build was not used\n"
    );
  }
  process.stdout.write(
    "staged " + wanted.length + " assets, " + bytes + " bytes" +
    (pristine > 0
      ? " (" + pristine + (pristine === 1 ? " asset" : " assets") + " restored to the extracted form)"
      : "") + "\n"
  );
}

// ------------------------------------------------------------- bunapi ------

function bunProps(file) {
  const s = fs.readFileSync(file, "utf8");
  const found = new Set();
  const re = /\bBun\.([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = re.exec(s)) !== null) found.add(m[1]);
  return found;
}

// The upgrade checklist in one command: anything listed as new needs its call
// site inspected.  A use guarded by `?.` or `typeof` can be left alone; an
// unguarded one needs a shim in files/bun-polyfill.js.  This is what caught
// Bun.SHA256, Bun.sliceAnsi and Bun.ant.CellSegmenter in 2.1.287.
function cmdBunapi(newBundle, oldBundle, polyfill) {
  const now = bunProps(newBundle);
  const names = [...now].sort();
  process.stdout.write("Bun.* in " + path.basename(newBundle) + ":\n  " + names.join(" ") + "\n");
  if (oldBundle && fs.existsSync(oldBundle)) {
    const before = bunProps(oldBundle);
    const added = names.filter((n) => !before.has(n));
    const gone = [...before].filter((n) => !now.has(n)).sort();
    process.stdout.write("new since " + path.basename(oldBundle) + ": " + (added.join(" ") || "(none)") + "\n");
    process.stdout.write("gone: " + (gone.join(" ") || "(none)") + "\n");
  }
  if (polyfill && fs.existsSync(polyfill)) {
    const text = fs.readFileSync(polyfill, "utf8");
    const unshimmed = names.filter((n) => !new RegExp("\\b" + n + "\\b").test(text));
    process.stdout.write(
      "not mentioned in " + path.basename(polyfill) + ": " + (unshimmed.join(" ") || "(none)") + "\n"
    );
  }
}

// ---------------------------------------------------------------- main -----

function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "unpack":
      if (rest.length !== 2) die("usage: unpack <binary> <moduledir>");
      return cmdUnpack(rest[0], rest[1]);
    case "rewrite":
      if (rest.length !== 1) die("usage: rewrite <moduledir>");
      return cmdRewrite(rest[0]);
    case "assets":
      if (rest.length !== 3) die("usage: assets <bundle.js> <moduledir> <outfile>");
      return cmdAssets(rest[0], rest[1], rest[2]);
    case "stage":
      if (rest.length !== 6) {
        die("usage: stage <bundle.js> <worker.js> <moduledir> <assetlist> <stagedir> <version>");
      }
      return cmdStage(rest[0], rest[1], rest[2], rest[3], rest[4], rest[5]);
    case "bunapi":
      if (rest.length < 1) die("usage: bunapi <new.js> [old.js] [bun-polyfill.js]");
      return cmdBunapi(rest[0], rest[1], rest[2]);
    default:
      die("usage: bunfs-extract.js unpack|rewrite|assets|stage|bunapi ...");
  }
}

main(process.argv.slice(2));
