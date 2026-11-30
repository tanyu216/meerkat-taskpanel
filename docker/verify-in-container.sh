#!/usr/bin/env bash
#
# Full verification suite, run *inside* the container.
#
# This is the single source of truth for "is the repository healthy": both CI and
# `npm run verify:docker` invoke exactly this script, so a green local run and a green
# CI run mean the same thing.
#
#   docker run --rm meerkat-taskpanel:verify bash docker/verify-in-container.sh
#   npm run verify:docker:container        # when already inside the image
#
# Each step prints a `== ... ==` header. Any failure exits non-zero immediately.
# Nothing here reaches the network: the project is dependency-free. Three steps install
# into throwaway homes — the agent-kind skill profiles, the server install, and the
# install + first-run end-to-end, which additionally drives the real `taskctl` against a
# real `taskd`.

set -euo pipefail

cd "$(dirname "$0")/.."

step() {
  echo
  echo "== $* =="
}

# The frontend coverage verdict, *before* the suite that depends on it. `node --test` holds
# two legs behind `web/dist` (`blocks.bundle`, `blocks.dom`) and reports `fail 0` when they
# skip — so a webbuild stage that silently emitted an empty `web/dist` would show up only as
# two quiet skips. The image's `webbuild` stage builds `web/dist` itself, so here the bundle
# leg is *required* to be covered, and this step fails closed (exit 3) if it is not. The DOM
# leg is structurally uncovered in the image — no Chromium, the documented §9.1 exception —
# and the step prints that rather than letting it pass as coverage.
step "frontend coverage (web/dist built by the webbuild stage; bundle leg required)"
node scripts/verify/web-dist.mjs --require=bundle

step "node --test"
node --test

step "npm run test:coverage (src/core + src/foundation >= 80% line/branch/function)"
npm run test:coverage

# `npm run verify`, not `npm run check`: the full test suite already ran twice above
# (`node --test`, then under coverage). `check` = `verify` + `npm test`, so using it
# here would run every test a third time for no new verdict. `verify` keeps the
# static half: manifests, version carriers, skill, migrations, paths, signposts,
# business strings and the built frontend.
step "npm run verify (static: manifests, versions, skill, migrations, paths, signposts, business-strings, web-dist)"
npm run verify

step "API contract snapshot (routes + route request shapes + error codes + wire fields)"
node scripts/verify/contract.mjs

step "route request lint (declared schema vs what the handler reads)"
node scripts/verify/route-request.mjs

step "install.sh --target all --dry-run"
bash install.sh --target all --dry-run

step "skill install profiles (all six agent kinds, throwaway home)"
node scripts/verify/profiles.mjs

step "server install (npm/npx + source, throwaway home; tree + launchers + /health)"
node scripts/verify/server-install.mjs

# The release artefact itself: pack, install the tarball offline into a throwaway
# prefix, then boot the installed board. `server-install` proves the *tree*
# installs; this proves the *tarball* does — the thing npm users actually get.
step "tarball install (packed release, offline install, boot /health)"
node scripts/verify/tarball-install.mjs

step "agent-kind runtime claim path (offline mock harness: hook)"
node scripts/verify/kind-runtime.mjs

# The deepest step: a fresh machine's first run — install the skill for all six agent kinds
# with a throwaway HOME, then drive the real `taskctl` against a real `taskd`. It lives
# here, and not only in CI, so `npm run verify:docker` and the CI `docker` job cover
# exactly the same ground: a green local run means a green CI run.
step "install + first-run end-to-end (throwaway HOME)"
bash scripts/verify/install-e2e.sh

echo
echo "== all container checks passed =="
