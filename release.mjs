import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, lstatSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('.', import.meta.url))
const dest = resolve(process.argv[2])
mkdirSync(dest)
const files = [
  ".gitignore",
  "README.md",
  "LICENSE",
  "images/cover.png",
  "images/dispatch.png",
  "images/overview.png",
  "images/update.png",

  "local-board-backend/native/PersonalWorkBoard.swift",
  "local-board-backend/package.json",
  "local-board-backend/pair.mjs",
  "local-board-backend/scripts/build-app.sh",
  "local-board-backend/scripts/lint.mjs",
  "local-board-backend/src/actions.mjs",
  "local-board-backend/src/aggregator.mjs",
  "local-board-backend/src/config.mjs",
  "local-board-backend/src/identity.mjs",
  "local-board-backend/src/public/app.css",
  "local-board-backend/src/public/app.js",
  "local-board-backend/src/public/index.html",
  "local-board-backend/src/server.mjs",
  "local-board-backend/src/sources/knowledge.mjs",
  "local-board-backend/src/sources/obsidian.mjs",
  "local-board-backend/src/sources/orca.mjs",
  "local-board-backend/src/sources/pipeline-mirror.mjs",
  "local-board-backend/src/sources/reconcile.mjs",
  "local-board-backend/src/sources/reminders.mjs",
  "local-board-backend/src/utils/dates.mjs",
  "local-board-backend/src/utils/delivery-receipt.mjs",
  "local-board-backend/src/utils/dispatch-identity.mjs",
  "local-board-backend/src/writes/conflict-service.mjs",
  "local-board-backend/src/writes/controlled-update-service.mjs",
  "local-board-backend/src/writes/obsidian-writer.mjs",
  "local-board-backend/src/writes/reminders-writer.mjs",
  "local-board-backend/src/writes/store.mjs",
  "local-board-backend/src/writes/task-status-service.mjs",
  "local-board-backend/tests/closeout-backfill.test.mjs",
  "local-board-backend/tests/controlled-update-r2.test.mjs",
  "local-board-backend/tests/first-run-and-create.test.mjs",
  "local-board-backend/tests/mac-home-readback-and-glance-undo.test.mjs",
  "local-board-backend/tests/pair-onboarding.test.mjs",
  "local-board-backend/tests/server-security.test.mjs",
  "plugin/build.mjs",
  "plugin/src/index.html",
  "plugin/src/lib/board-bridge.mjs",
  "plugin/src/lib/mac-home-dispatcher.mjs",
  "plugin/src/lib/orca-adapter.mjs",
  "plugin/src/lib/protocol.mjs",
  "plugin/src/lib/session-opener.mjs",
  "plugin/src/lib/storage-journal.mjs",
  "plugin/src/orca-plugin.json",
  "plugin/src/panel.css",
  "plugin/src/panel.js",
  "plugin/src/worker.mjs",
  "plugin/tests/closeout-paired-integration.test.mjs",
  "plugin/tests/feature1-session-open.test.mjs",
  "plugin/tests/feature2-mac-home-and-glance.test.mjs",
  "plugin/tests/first-run-and-receipt.test.mjs",
  "plugin/tests/onboarding-pairing-identity.test.mjs",
  "plugin/tests/orca-host-contract.test.ts",
  "plugin/tests/paired-integration.test.mjs",
  "release.mjs"
]
for (const rel of files) {
  const src = join(root, rel)
  if (!lstatSync(src).isFile()) throw Error(rel)
  mkdirSync(dirname(join(dest,rel)),{recursive:true})
  copyFileSync(src, join(dest,rel))
}
execFileSync(process.execPath,['build.mjs',join(dest,'out')],{cwd:join(dest,'plugin'),stdio:'inherit'})

import { readdirSync, renameSync, rmdirSync } from 'node:fs'
for (const file of readdirSync(join(dest,'out'))) renameSync(join(dest,'out',file),join(dest,file))
rmdirSync(join(dest,'out'))
