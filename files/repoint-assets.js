// repoint-assets.js -- rewrite the bundle's embedded asset paths.
//
//   node repoint-assets.js <dir> <assets-prefix>
//
// The bundle and the worker refer to their runtime text assets by absolute
// path literal (/$bunfs/root/...); repoint every one under <dir> to the
// installed assets directory.  Some .js assets are really zstd blobs, so
// anything that does not survive a UTF-8 round trip is left alone rather
// than corrupted.

"use strict";

const fs = require("fs");
const path = require("path");

const FROM = "/$bunfs/root/";

function walk(dir, to) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      n += walk(p, to);
      continue;
    }
    if (!/\.(js|mjs|cjs)$/.test(e.name)) continue;
    const raw = fs.readFileSync(p);
    const s = raw.toString("utf8");
    if (!Buffer.from(s, "utf8").equals(raw)) continue;
    const parts = s.split(FROM);
    if (parts.length === 1) continue;
    n += parts.length - 1;
    fs.writeFileSync(p, parts.join(to));
  }
  return n;
}

const [dir, to] = process.argv.slice(2);
if (!dir || !to) {
  process.stderr.write("usage: repoint-assets.js <dir> <assets-prefix>\n");
  process.exit(1);
}
process.stdout.write("repointed " + walk(dir, to) + " embedded asset paths\n");
