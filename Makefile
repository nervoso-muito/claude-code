# $NetBSD$

CLAUDE_VERSION=	2.1.332
DISTNAME=	claude-code-linux-x64-${CLAUDE_VERSION}
PKGNAME=	claude-code-${CLAUDE_VERSION}
PKGREVISION=	1
CATEGORIES=	mate devel
EXTRACT_SUFX=	.tgz

# Upstream ships no JavaScript: @anthropic-ai/claude-code is a wrapper whose
# payload lives in per-platform optionalDependencies, each a Bun-compiled
# native executable.  The Linux one is fetched and the JavaScript is
# recovered from its .bun section at build time.
MASTER_SITES=	https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/
DISTFILES=	${DEFAULT_DISTFILES}

# ws: WebSocket client/server (pure JS, required by CLI bundle)
WS_DISTFILE=		ws-8.21.3.tgz
DISTFILES+=		${WS_DISTFILE}
SITES.${WS_DISTFILE}=	https://registry.npmjs.org/ws/-/

MAINTAINER=	rc_lenzi@yahoo.com.br
HOMEPAGE=	https://claude.ai/
COMMENT=	Claude Code CLI - AI assistant for the terminal
LICENSE=	anthropic-claude-code-license

# Proprietary: upstream grants no redistribution right (npm says
# "SEE LICENSE IN README.md"; LICENSE.md is an all-rights-reserved notice).
RESTRICTED=		Proprietary; no redistribution right granted by upstream
NO_SRC_ON_FTP=		${RESTRICTED}
NO_SRC_ON_CDROM=	${RESTRICTED}
NO_BIN_ON_FTP=		${RESTRICTED}
NO_BIN_ON_CDROM=	${RESTRICTED}

NO_CONFIGURE=	yes
USE_TOOLS+=	tar pax
WRKSRC=		${WRKDIR}/claude-code

ONLY_FOR_PLATFORM=	NetBSD-*-x86_64

# The polyfill maps Bun.zstd* onto the node:zlib zstd primitives, added in
# Node 22.15.
BUILDLINK_API_DEPENDS.nodejs+=	nodejs>=22.15.0
.include "../../lang/nodejs/buildlink3.mk"
.include "../../mate/node-pty/buildlink3.mk"

# esbuild rebundles the recovered module graph as CommonJS for Node.
TOOL_DEPENDS+=	esbuild-[0-9]*:../../www/esbuild

# undici is loaded with require() when an HTTP(S) proxy is set; the wrapper's
# NODE_PATH reaches ${PREFIX}/lib/node_modules.  node-fetch is loaded with
# import() by gaxios (Google/Vertex AI auth), and ES module resolution ignores
# NODE_PATH, so it is symlinked into this package's own node_modules instead.
DEPENDS+=	node-undici>=8.10.2:../../mate/node-undici
DEPENDS+=	node-fetch>=3.3.2:../../mate/node-fetch
DEPENDS+=	node-yaml>=2.1.3:../../mate/node-yaml

# ripgrep is required for the search tools; the bundle has no fallback
# ("ripgrep not found on PATH"), and the embedded copy is in the native
# binary this package does not use.
DEPENDS+=	ripgrep-[0-9]*:../../textproc/ripgrep

# The Bun binary embeds ugrep for the Bash tool; that is turned off here
# (files/no-embedded-search.js), so install the real one alongside.
DEPENDS+=	ugrep-[0-9]*:../../textproc/ugrep

CCDIR=		claude-code
LIBDIR=		${CCDIR}/lib
MODDIR=		${LIBDIR}/node_modules

INSTALLATION_DIRS=	${CCDIR}/lib bin
INSTALLATION_DIRS+=	${CCDIR}/lib/assets
INSTALLATION_DIRS+=	${MODDIR}/ws
INSTALLATION_DIRS+=	${MODDIR}/ws/lib

SUBST_CLASSES+=		prefix
SUBST_STAGE.prefix=	pre-build
SUBST_FILES.prefix=	claude-wrapper.sh
SUBST_VARS.prefix=	PREFIX

NODE=		${BUILDLINK_PREFIX.nodejs}/bin/node
ESBUILD=	${LOCALBASE}/bin/esbuild
HELPER=		${FILESDIR}/bunfs-extract.js
BUNDLE=		claude-code-cli-${CLAUDE_VERSION}.js
WORKER_SRC=	modules/src/plugins/functionHooks/hooks-worker/hooks-worker.js
ESBUILD_ARGS=	--bundle --platform=node --format=cjs --target=node22 \
		--external:ws --external:node-fetch --log-level=warning

# Both npm tarballs unpack into "package/", so each gets its own directory.
# The Bun executable's embedded module graph is then unpacked into
# ${WRKSRC}/modules; offsets and layout are verified by the helper, which
# fails loudly when a Bun release changes them.
do-extract:
	${MKDIR} ${WRKDIR}/npm ${WRKSRC}
	cd ${WRKDIR}/npm && ${TAR} xzf ${DISTDIR}/${DISTNAME}${EXTRACT_SUFX}
	cd ${WRKDIR} && ${TAR} xzf ${DISTDIR}/${WS_DISTFILE}
	${MV} ${WRKDIR}/package ${WRKDIR}/ws
	${NODE} ${HELPER} unpack ${WRKDIR}/npm/package/claude ${WRKSRC}/modules
	${RM} -rf ${WRKDIR}/npm
	${CP} ${FILESDIR}/claude-wrapper.sh ${WRKSRC}/claude-wrapper.sh

# Rewrite Bun module specifiers and import.meta.* to CommonJS.
post-extract:
	${NODE} ${HELPER} rewrite ${WRKSRC}/modules

# The entry point has no extension, which esbuild will not resolve, so give
# it one.  The function-hooks worker runs in its own Node worker thread and
# needs its own bundle.  Then the runtime assets the bundle references are
# staged into ${WRKSRC}/dist together with the bundle.
do-build:
	cd ${WRKSRC}/modules &&						\
	    ${CP} "$$(cat .entry)" cli.entry.mjs &&			\
	    ${ESBUILD} cli.entry.mjs ${ESBUILD_ARGS}			\
		--outfile=${WRKSRC}/${BUNDLE}
	${NODE} ${FILESDIR}/no-embedded-search.js ${WRKSRC}/${BUNDLE}
	cd ${WRKSRC} && if [ -f ${WORKER_SRC} ]; then			\
		${CP} ${WORKER_SRC} modules/hw.entry.mjs &&		\
		cd modules && ${ESBUILD} hw.entry.mjs ${ESBUILD_ARGS}	\
		    --outfile=${WRKSRC}/hooks-worker.js;		\
	else								\
		: > hooks-worker.js;					\
	fi
	cd ${WRKSRC} && ${NODE} ${HELPER} assets ${BUNDLE} modules asset-list.txt
	cd ${WRKSRC} && ${NODE} ${HELPER} stage ${BUNDLE} hooks-worker.js \
		modules asset-list.txt dist ${CLAUDE_VERSION}
	${NODE} ${FILESDIR}/repoint-assets.js ${WRKSRC}/dist \
		${PREFIX}/${LIBDIR}/assets/

do-install:
	${INSTALL_DATA} ${WRKSRC}/dist/${BUNDLE} \
		${DESTDIR}${PREFIX}/${LIBDIR}/claude-code-cli.js
	${INSTALL_DATA} ${FILESDIR}/bun-polyfill.js \
		${DESTDIR}${PREFIX}/${LIBDIR}/bun-polyfill.js
	${INSTALL_SCRIPT} ${WRKSRC}/claude-wrapper.sh \
		${DESTDIR}${PREFIX}/bin/claude
	cd ${WRKSRC}/dist/assets && ${PAX} -rw . \
		${DESTDIR}${PREFIX}/${LIBDIR}/assets
	${INSTALL_DATA} ${WRKDIR}/ws/package.json \
		${DESTDIR}${PREFIX}/${MODDIR}/ws/package.json
	${INSTALL_DATA} ${WRKDIR}/ws/index.js \
		${DESTDIR}${PREFIX}/${MODDIR}/ws/index.js
	cd ${WRKDIR}/ws/lib && for f in *.js; do \
		${INSTALL_DATA} "$$f" \
		    ${DESTDIR}${PREFIX}/${MODDIR}/ws/lib/"$$f"; \
	done
	${LN} -sf ../../../lib/node_modules/node-fetch \
		${DESTDIR}${PREFIX}/${MODDIR}/node-fetch
	${LN} -sf ../../../lib/node_modules/yaml \
		${DESTDIR}${PREFIX}/${MODDIR}/yaml

# Checks the polyfill additions for this version; xxhsum is the reference
# for the xxHash implementations.
TEST_DEPENDS+=	xxhash-[0-9]*:../../devel/xxhash

do-test:
	${NODE} ${FILESDIR}/test-polyfill.js ${FILESDIR}/bun-polyfill.js

.include "../../mk/bsd.pkg.mk"
