// no-embedded-search.js -- run on the rebundled CLI at build time.
//
// The upstream Bun executable carries bfs and ugrep inside itself and runs
// them as a multicall binary.  Because the bundle believes it is that
// executable, it drops the Grep and Glob tools and, in every Bash command,
// replaces grep and find with shell functions that exec
// $CLAUDE_CODE_EXECPATH as "ugrep"/"bfs".  Under Node that path is
// /usr/pkg/bin/node, which rejects the arguments ("ugrep: bad option: -G").
// Turning the embedded-search gate off restores the ripgrep-backed Grep and
// Glob tools and leaves grep and find to the system.
//
// usage: node no-embedded-search.js bundle.js
"use strict";
var fs = require("fs");
var file = process.argv[2];
var src = fs.readFileSync(file, "utf8");
var gate = /(function [\w$]+\(\) \{\n)(  if \(![\w$]+\("true"\)\) return false;\n  if \([\w$]+\(\)\) return false;\n  return [\w$]+\.CLAUDE_CODE_ENTRYPOINT !== "local-agent";\n\})/g;
var n = 0;
src = src.replace(gate, function (all, head, body) {
	n++;
	return head + "  return false; /* pkgsrc: no embedded bfs/ugrep under Node */\n" + body;
});
if (n !== 1) {
	console.error("no-embedded-search: expected 1 embedded-search gate, found " + n);
	process.exit(1);
}
fs.writeFileSync(file, src);
console.log("no-embedded-search: embedded bfs/ugrep disabled");
