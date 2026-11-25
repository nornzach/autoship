set -eu
bun install
cd packages/gui
node -e "require('electron/install.js')"
bun run build:omp
bun scripts/smoke-sidecar.mjs resources/omp
bun run build
xvfb-run -a bun run test:e2e e2e/move-workspace.e2e.ts e2e/real-core.e2e.ts
