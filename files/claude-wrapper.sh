#!/bin/sh
# Claude Code 2.1.332 wrapper -- runs the JS bundle under Node.js with Bun API polyfill.
export NODE_PATH="@PREFIX@/claude-code/lib/node_modules:@PREFIX@/lib/node_modules${NODE_PATH:+:$NODE_PATH}"
export DISABLE_AUTOUPDATER=1
export NODE_COMPILE_CACHE="@PREFIX@/claude-code/lib/.node-compile-cache"
ulimit -c 0
exec @PREFIX@/bin/node \
    --expose-gc \
    --require @PREFIX@/claude-code/lib/bun-polyfill.js \
    @PREFIX@/claude-code/lib/claude-code-cli.js \
    "$@"
