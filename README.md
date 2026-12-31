# claude-code

Claude Code is Anthropic's official CLI tool for Claude AI.
It runs directly in your terminal, understands your codebase,
edits files, runs commands, and handles entire workflows.

Upstream distributes Claude Code only as Bun-compiled native
executables, and Bun does not run on NetBSD.  This package fetches
the official Linux x86_64 build from the npm registry, recovers the
JavaScript embedded in it, and rebundles it with esbuild.  The result
runs natively under Node.js with a Bun API polyfill layer -- no Linux
emulation is required.

Built for NetBSD with pkgsrc. Drop this directory into your
pkgsrc tree as `mate/claude-code` and run `make install`.

<!-- everything below is preserved across regeneration -->
