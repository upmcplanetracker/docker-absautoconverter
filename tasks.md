# Tasks

- [x] `src/config.js` + tests
- [x] `src/log.js`
- [x] `src/abs-client.js` (Bearer auth, timeout, URLSearchParams)
- [x] `src/failures.js` + tests (atomic save, corrupt-file handling, metadata-key reset)
- [x] `src/media.js` + tests (bitrate choice, tag diff, outcome evaluation)
- [x] `src/converter.js` (busy checks, slot accounting, pagination, 4xx failure recording) + tests with a fake client
- [x] `index.js` (single-flight cycles, signals, heartbeat) and `healthcheck.js`
- [x] Dockerfile, `.dockerignore`, lockfile
- [x] `.github/workflows/docker.yml` (manual + `vX.Y.Z` tag push if not already in GHCR, amd64), Dependabot
- [x] Pin `ws` to `^8.23.4` via npm `overrides` (GHSA-37g9-w4hg-h9qr; `engine.io-client` still pins `~8.21.0`)
- [x] `docker-compose.yml`, `quadlet/abs-autoconverter.container`
- [x] ESLint config
- [x] README rewrite
- [x] Verify: lint, tests, production-install smoke test against a mock ABS (docker build runs in CI; Docker Hub is unreachable from the dev sandbox)
- [x] Commit, push, open PR

## Persistent scan cache

- [x] `src/persist.js` (atomic JSON save, corrupt-file handling) + tests
- [x] Refactor `FailureTracker` onto `persist.js`; existing failure tests stay green
- [x] `src/scan-cache.js` (namespaces, dirty flag, flush, config fingerprint) + tests
- [x] `SCAN_CACHE_PATH` in `src/config.js` + `describeConfig` line + config test
- [x] Wire into `Converter` (replace both Maps, flush per cycle) + converter tests (restart keeps skips; fingerprint change re-checks)
- [x] Wire into `index.js` (load at startup, flush on shutdown)
- [x] `SINGLE_FILE_CHECK_BUDGET` default 100 → 500 (+ config test)
- [x] README, quadlet, compose
- [x] Verify: `npm run lint`, `npm test`
- [x] Branch, push, open PR

## Re-encode loop fix

- [x] `fileBitrateKbps()` in `src/abs-client.js` + test
- [x] `encoded` namespace in `src/scan-cache.js` (kept across fingerprint changes) + test
- [x] `singleFileDecision` honours `encodedKbps` + test
- [x] converter records/clears `encoded`, logs reported vs effective bitrate + regression tests
- [x] README: document the guard and the size-based check
- [x] lint + full test run

## Encode progress, library labels, dependency refresh

- [x] `AbsClient.listLibraries()` + test
- [x] Library labels in `Converter` (resolve once, prefix per-library lines, `libraryId` on pending) + tests
- [x] `Converter.reportProgress()` (10% steps, text bar) + tests
- [x] `src/progress-feed.js` (socket.io auth, base path, auth_failed handling) + tests with a fake io
- [x] `LOG_PROGRESS` config + describeConfig + test
- [x] Wire feed into `index.js` (start, close on shutdown)
- [x] Node 26 base image + CI; add socket.io-client
- [x] README, quadlet/compose comments
- [x] Verify: lint, tests, end-to-end against a mock ABS with Socket.IO
- [x] Branch, push, open PR (stacked on #2)

## Rescan before judging an encode

- [x] Land PR #3 (merged into `persistent-scan-cache` by mistake) on `main`
- [x] `checkEncodeOutcome` rescans the item first; rescan errors ignored + test
- [x] README note

## Four log lines per book

- [x] 33/66 milestones in `reportProgress` + test
- [x] `task_finished` forwarding in `ProgressFeed` + test
- [x] `Converter.handleTaskFinished` with single-resolution guard + tests (immediate completion, overlap, failed task)
- [x] `index.js` wiring, README, `LOG_PROGRESS` description
- [x] lint + full test run

## Embed completion, file sizes, batch summary

- [x] `Converter.handleTaskFinished` resolves embeds too (was encode-only), with the same `resolving` guard + tests
- [x] `sizeBytes` per file in `AbsClient.getItemDetails`, total in `summarizeAudioFiles` + tests
- [x] Completion line shows before → after size and % change + tests
- [x] Batch tally (`recordOutcome`) and "All work finished" summary when nothing is pending + tests
- [x] "Next run" after every cycle and after a socket-triggered summary (`index.js`)
- [x] `describeConfig`: say slots are encode-only, show `MAX_PENDING_EMBEDS` + test
- [x] README
- [x] lint + full test run + startup smoke test
- [x] Linear ETA on encode progress lines (actual progress, not the milestone; date shown past midnight); none for embeds + tests
- [x] `took …` on the completion line + tests; injectable clock (`now`) in `Converter`
- [x] `formatClock` / `formatDuration` in `src/log.js` + `test/log.test.js`

## Review fixes

- [x] Pagination: `listItems` → `{ items, hasMore }` from raw count + `total`; `MAX_PAGES` backstop; converter loops + tests (untitled item, server ignoring `page`)
- [x] Persist pending encodes in the scan cache (`pendingEncodes`), restore at startup + tests (restart then failed encode is retried; restart then success is logged)
- [x] Ignore `encoded` when the file isn't m4b + test
- [x] Accurate single-file skip reasons + test
- [x] `CODEC=copy`: disable `CONVERT_SINGLE_FILES` with a warning; outcome = one m4b + tests
- [x] Heartbeat via `saveJsonAtomic`
- [x] Dockerfile: drop npm/yarn/corepack, absolute health check path
- [x] Compose: grace period, limits, log rotation, all env vars
- [x] Quadlet: `StopTimeout`, `TimeoutStopSec`, limits, all env vars
- [x] CI: `latest` gating, per-job permissions, SHA pins, `persist-credentials: false`
- [x] README + plan.md drift, housekeeping section
- [x] Verify: lint, tests, startup smoke test
- [x] Branch, push, open PR

## Boundary audit (Dec 2026)

- [x] Repro script for each finding against `main`
- [x] `src/persist.js`: fsync, read vs parse errors, writability probe, move-aside helper + tests
- [x] `src/scan-cache.js`: unsupported version moved aside, null `updatedAt`, `pendingEmbeds`, `flush()` result + tests
- [x] `src/failures.js`: dirty flag + `flush()` + test
- [x] `src/log.js`: error classification (refused / no answer / busy / not found / transient) + tests
- [x] `src/abs-client.js`: response shape validation, `maxRedirects: 0` + tests
- [x] `src/config.js`: path collisions, `HTTP_TIMEOUT_MS` bound, `TZ` warning + tests
- [x] `src/converter.js`: write-ahead encode/embed intent, uncertain starts, busy 400, transient/404 outcome checks, restore validation, torn conversion-log line + tests
- [x] `index.js`: startup probe, load errors exit 1, monotonic heartbeat, failures flush; `healthcheck.js` monotonic
- [x] Docs: CONFIGURATION.md failure/restart behaviour
- [x] Verify: lint, tests, repro script against the branch

## Docs and examples consistency (Dec 2026)

- [x] Quadlet mirrors `docker-compose.yml` (values, order, hardening, health check), validated with the quadlet generator
- [x] Compose: link to the Quadlet, network block, startup/redirect notes
- [x] CONFIGURATION.md: cycle order, success rule, examples, state files, startup exit
- [x] README: rootless label, `/data` line
- [x] Env cross-check: every variable in config.js is in compose, Quadlet and the docs table
- [x] Boolean spellings: every boolean setting accepts true/1/yes/on, false/0/no/off in any case (regression test); docs say so

## Say why books were skipped

- [x] Skip line starts with "single audio file" (then already m4b / within target / …); logged once per new or changed book, no repeat summaries
- [x] Test: second cycle logs nothing more for the same book
- [x] lint + full test run

## Show the try number on retries

- [x] `FailureTracker.attemptLabel` (empty on a first attempt, ` (Try N/MAX)` after failures) + test
- [x] Used in the "Starting conversion", "Starting single-file conversion" and "Starting metadata embed" lines + test
- [x] lint + full test run

## Quiet idle cycles

- [x] Cycle with nothing started logs `No audiobooks to convert` instead of `Conversion cycle complete: 0 …`; drop `No multi-file audiobooks`
- [x] Tests: idle cycle, new-but-skipped books (reason then the idle line), busy cycle still shows counts
- [x] lint + full test run

## Prune deleted books

- [x] `PRUNE_DELETED` (default true) in config, describeConfig, docs table, Compose, Quadlet + tests
- [x] `AbsClient.listItemIds` (unfiltered, no title requirement) + test
- [x] `Converter.pruneDeleted` at the end of each cycle; skipped on listing error, empty listing, or in-flight books + tests
- [x] Result added to the cycle summary line (`pruned N deleted book(s)`) + tests
- [x] lint + full test run

## Size on start and completion lines

- [x] `media.describeTotalSize` (null on any unknown size) + tests
- [x] `describeSizeChange` adds absolute difference, `<1%` and `same size` cases + tests
- [x] Total size on "Starting conversion" and "Starting single-file conversion" lines, `size unknown` fallback + tests
- [x] Multi-file merge (many → one) completion test: total of all parts vs the single m4b
- [x] `DO_NOT_MERGE_M4B` skip line shows file count and total size + test
- [x] CONFIGURATION.md example log
- [x] lint + full test run
- [x] Branch, push, open PR

## Slot backfill

- [x] `BACKFILL_SLOTS` in `src/config.js` + tests
- [x] Backfill cycle in `src/converter.js` + tests
- [x] Wire into `index.js`
- [x] README, docs, quadlet, compose
- [x] Verify: `npm run lint`, `npm test`, mock-ABS smoke test
- [x] Branch, push, open PR

## Dry run

- [x] `DRY_RUN` config, read-only state, converter path + tests
- [x] Docs, quadlet, compose
- [x] Verify: lint, tests, mock-ABS run

## Apprise notifications

- [x] `src/notify.js`, config, converter/failure hooks + tests
- [x] Docs, quadlet, compose
- [x] Verify: lint, tests, mock Apprise run

## Skip visibility

- [x] Count/list cached skips, reword idle message, `LOG_SKIPS` + tests
- [x] Docs, quadlet, compose
- [x] Verify: lint, tests

## Boundary audit follow-up (Dec 2026)

- [x] Repro script for findings A–H against `main` (all 8 reproduced; all fixed on the branch)
- [x] A: `saveJsonAtomic` full-write loop + test
- [x] B/C/D: `handleTaskFinished` action filter, clears `uncertain`; `sendStart` re-tracks only the live entry + tests
- [x] E: blocked single-file books not cached, skip line once per version + test
- [x] F: `listItemIds` returns `total`; prune checks listing consistency + tests
- [x] G: `healthcheck.js` trims `HEALTH_FILE`
- [x] H: `assertWritable` rejects directories + test
- [x] Docs: CONFIGURATION.md behaviour drift, plan.md module list, `APPRISE_URLS_FILE` in Compose and Quadlet (env cross-check script: no other gaps)
- [x] Rebased onto `main` after #25 (`LOG_SKIPS`); E also stops blocked books being counted as unchanged skips; `LOG_SKIPS` docs row says the count is partial
- [x] Verify: lint, 169 tests (10 new fail on `main`), repro script, startup smoke test
- [x] Branch, push, open PR

## Length check, exclude tag, encode hours (Dec 2026)

- [x] Length: `durationSec` in client/media, `lengthMatched` in outcome, block + warn + notify + log, batch count + tests
- [x] `FailureTracker.block` + test
- [x] `EXCLUDE_TAG`: config, `tags` on list items, skip in both scans, shared once-per-version skip line + tests
- [x] `ENCODE_HOURS`: `src/encode-hours.js` + tests, config, converter gating, cron at window open + tests
- [x] Docs: CONFIGURATION.md, Compose, Quadlet; env cross-check
- [x] Verify: lint, 186 tests, smoke test (bad ENCODE_HOURS exits 1; Next run picks the window opening)
- [x] Branch, push, open PR
- [x] `NEW_BOOK_HOLD_MINUTES`: config, `addedAt` on list items, hold in both scans, cycle when the hold ends + tests
- [x] Docs, Compose, Quadlet; env cross-check; lint, 190 tests, mock-ABS smoke test (held at startup, converted when the hold ended); push to #27

## Log heartbeat (Dec 2026)

- [x] Quiet-log heartbeat with next check and time until it + tests
- [x] Docs; lint, 192 tests, shortened-interval smoke test

## Configurable log heartbeat (Dec 2026)

- [x] Env var, tests, docs

## Boundary audit 3 (Dec 2026)

- [x] Read ABS's merge, embed, scanner, watcher and permission code; list findings A-Q in plan.md
- [x] `test/boundary.test.js` first: 23 of 25 tests fail on `main` (the other two guard existing behaviour)
- [x] `media.js`, `converter.js`, `failures.js`: damage check for encodes and embeds, self-lifting block (A-C)
- [x] Bitrate floor and env range (D); excluded files (E); inconclusive and overshot outcomes (F, G)
- [x] Error classes, missing books, scan stop, per-page flush, odd fields (H-K)
- [x] `index.js`: rechecks, queued hours opening, timer clamp, shutdown (L, M, O, P)
- [x] `persist.js`, `notify.js`, `config.js` (N, O, Q)
- [x] CONFIGURATION.md
- [x] Verify: lint, 218 tests, mock-ABS run with Socket.IO (cut-off encode, hidden file, restart, SIGTERM)

## Boundary audit 4 (Dec 2026)

- [x] Read ABS 3.0.1's merge, embed, scanner, socket, task and list code; findings A-L in plan.md
- [x] `test/boundary4.test.js` first: 20 of 21 tests fail on `main` (the other guards existing behaviour)
- [x] Network and API: gateway statuses, deadline, page order, confirmed 404s, held books, overwrite check (A-G)
- [x] State files and env: `.bak`, `DOMAIN` and token checks, warnings (H, I)
- [x] Restarts: lost failure event, `src/cycle-retry.js`, resume at startup and on reconnect (J-L)
- [x] CONFIGURATION.md
- [x] Verify: lint, 239 tests, mock ABS with Socket.IO restarted mid-encode (next book starts within 4 s; on `main` never before the next scheduled run)

## Hold default, outage alerts, instance lock, interrupted work (Dec 2026)

- [x] `NEW_BOOK_HOLD_MINUTES=30` by default; README, docs, Compose, Quadlet
- [x] Outage alerts + tests
- [x] Instance lock + tests
- [x] Interrupted encodes and embeds not counted, limited + tests
- [x] Verify: lint, 258 tests, real processes against a mock ABS and Apprise (second instance, SIGKILL, SIGTERM while waiting, token revoked and restored)

## Log lines and titles (v1.4.2)

- [x] `log.js`: `oneLine()` for every log line and notification; settings errors logged one per line
- [x] Tests, lint

## Mono books and podcast libraries (v1.4.4)

- [x] `abs-client.js`, `media.js`, `converter.js`; 4 tests that fail on `main`
- [x] CONFIGURATION.md, comparison with the original (unchanged since `32883d2`)
- [x] Verify: lint, 263 tests

## Monthly report and chapter check (v1.5.0)

- [x] `src/monthly-report.js`; the conversion log also remembers which months were reported
- [x] Chapters compared after every encode; reported, not blocked: the audio is complete
- [x] `.github/workflows/upstream.yml`: an issue when the original changes
- [x] Tests, CONFIGURATION.md, comparison with the original

## Pinned base image (v1.5.3)

- [x] Base image pinned to a digest; Dependabot waits a week before it proposes a new version
