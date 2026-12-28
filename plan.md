# Hardening plan

This fork no longer tracks upstream (cutzenfriend/docker-absautoconverter). The
goal is a smaller, safer, testable service with the same feature set.

Sections are in the order the work was done; where a later section changes
something, the later one describes the current code. User-facing behaviour is
documented in `docs/CONFIGURATION.md`.

## Bug fixes

| # | Problem | Fix |
|---|---------|-----|
| 1 | API token sent as `?token=` on encode requests (leaks into ABS / proxy logs) | All requests go through one axios client with `Authorization: Bearer`; query strings built with `URLSearchParams` |
| 2 | No HTTP timeout; cycles can overlap and start duplicate encodes | `HTTP_TIMEOUT_MS` (default 30s) on the shared client; single-flight guard around every cycle (cron + `RUN_ON_START`) and `noOverlap` on the cron task |
| 3 | Failed `encode-m4b` POST still consumed a slot, counted as "started", never recorded as a failure | Slots/counters only move on success; 4xx rejections count toward `MAX_CONVERSION_FAILURES` (network/5xx don't, so an ABS outage can't block books) |
| 4 | Multi-file loop ignored `pendingConversions` and could re-encode an item whose outcome check is pending | Shared `isBusy()` check (active task, queued embed, or pending outcome) for both scans |
| 5 | Persisted failures never reset, despite the log saying "fix metadata and restart" | Each failure entry stores a key of the item's metadata; editing the book in ABS changes the key and resets the count. Success clears the entry |
| 6 | Failure file written non-atomically; corrupt file silently reset to zero | Write to temp file + `rename`; a corrupt file is moved aside to `*.corrupt-<ts>` and logged |
| 7 | Config: exit code 0 on missing vars, NaN ints, unvalidated cron/bitrate/URL, trailing-slash DOMAIN | Pure `loadConfig()` validates everything, reports all errors at once, exits 1 |
| 8 | Task list fetch failure fell back to the full slot count (could overload ABS) | Skip the cycle when the task list can't be read |
| 9 | Multi-file scan used a fragile `limit=` window sized from blocked/skipped counts | Proper pagination (100/page) until slots are filled |
| 10 | Errors logged as bare `error.message` | `describeError()` adds HTTP status and a trimmed response body |

## Structure

```
index.js              entry: config, startup checks, scheduling, backfill, signals, heartbeat
healthcheck.js        container HEALTHCHECK (monotonic heartbeat age, cycle length)
src/config.js         env parsing/validation (pure apart from *_FILE reads)
src/log.js            timestamped logger, error formatting and classification
src/abs-client.js     Audiobookshelf API wrapper (Bearer auth, no redirects, body validation)
src/persist.js        atomic, fsynced JSON state files; corrupt/unsupported files moved aside
src/failures.js       FailureTracker (persisted, auto-reset on metadata change)
src/scan-cache.js     ScanCache (needs-nothing, encoded, pending encodes/embeds)
src/media.js          pure helpers: bitrate choice, tag diff, sizes, outcome evaluation
src/converter.js      Converter: one cycle = outcomes, multi-file, single-file, prune
src/progress-feed.js  ABS Socket.IO feed: task_progress, task_finished, reconnects
src/cycle-retry.js    repeats cycles ABS didn't answer
src/outage-alert.js   reports a refused token or silent ABS, once per outage
src/instance-lock.js  one instance per state file
src/notify.js         Apprise API notifications
src/encode-hours.js   ENCODE_HOURS parsing and window checks
test/*.test.js        node:test unit tests
```

## Packaging

- `node:24-alpine` (now `node:26-alpine`, see below), non-root `node` user, `npm ci --omit=dev` from a committed lockfile
- SIGTERM/SIGINT handling, HEALTHCHECK via heartbeat file in `/tmp`
- `.dockerignore`, OCI labels
- GitHub Actions: manual (`workflow_dispatch`) or `vX.Y.Z` tag push (skipped when that version already exists in GHCR), `linux/amd64` only at the time (now `linux/amd64` + `linux/arm64`), lint + test then push to GHCR
- Dependabot for npm, Actions and the Docker base image
- `docker-compose.yml` and a Podman Quadlet example pointing at the GHCR image
- `TOKEN_FILE` for Podman/Docker secrets

## New / changed env vars

- `TOKEN_FILE`, `HTTP_TIMEOUT_MS`, `SINGLE_FILE_CHECK_BUDGET`, `MAX_PENDING_EMBEDS`, `HEALTH_MAX_CYCLE_MINUTES`
- `TZ` no longer defaults to Europe/Berlin (container default UTC)
- Booleans are strict: `true/1/yes/on` or `false/0/no/off`; anything else is a config error

## Persistent scan cache

**Problem.** `checkedSingleFile` (single-file books found to need nothing) and
`skippedM4b` (multi-file books skipped by `DO_NOT_MERGE_M4B`) are in-memory
`Map`s. Every container restart, including every `AutoUpdate=registry` pull,
empties them, so the next cycles re-inspect the library from the first page,
`SINGLE_FILE_CHECK_BUDGET` books at a time. On a large library with a sparse
cron schedule (e.g. 346 books, every 6 h), a full pass takes most of a day and
a restart partway through means the tail of the library is rarely checked.

**Fix.**

| Piece | Change |
|-------|--------|
| `src/persist.js` (new) | `loadJson(path, log, label)` / `saveJsonAtomic(path, data, log, label)` extracted from `FailureTracker`: temp file + `rename`, corrupt file moved to `*.corrupt-<ts>`. `FailureTracker` switches to these (DRY, no behaviour change) |
| `src/scan-cache.js` (new) | `ScanCache`: `get/set/delete` of `itemId → updatedAt` in two namespaces (`singleFile`, `skippedM4b`), a dirty flag, and `flush()` that saves once if anything changed |
| Config fingerprint | The file stores a fingerprint of the settings that decide "nothing to do" (`BITRATE`, `BITRATE_CAP`, `CODEC`, `CONVERT_SINGLE_FILES`, `CONVERT_NON_M4B`, `EMBED_METADATA`, `DO_NOT_MERGE_M4B`). On load, a different fingerprint discards the cache with a log line, so changing e.g. `BITRATE_CAP` re-checks everything as it does today |
| `src/config.js` | New `SCAN_CACHE_PATH` (default unset = in-memory only, same opt-in model as `FAILURE_PERSIST_PATH`). `SINGLE_FILE_CHECK_BUDGET` default raised 100 → 500 so typical libraries are fully checked in one cycle |
| `src/converter.js` | Replace both `Map`s with the injected `ScanCache`; call `flush()` at the end of every cycle (one write per cycle, not one per book) |
| `index.js` | Construct + `load()` the cache; `flush()` on SIGTERM/SIGINT after the running cycle finishes |
| Pruning | Entries are only an `updatedAt` per item (~60 bytes); deleted books are left in place (since replaced by `PRUNE_DELETED`, see "Prune deleted books"). A changed `updatedAt` already invalidates an entry, so a stale entry can never cause a wrong skip |
| Docs | README env table + behaviour note; quadlet + compose examples set `SCAN_CACHE_PATH=/data/scan-cache.json` |

**Correctness.** ABS bumps `updatedAt` on any metadata edit, rescan or file
change, and every skip compares against it, so a persisted entry is exactly as
safe as the in-memory one. The only new staleness source is a config change
across restarts, which the fingerprint covers.

## Re-encode loop on stale Audiobookshelf bitrates

**Problem.** The single-file scan decides "above target" from Audiobookshelf's
stored `audioFiles[].bitRate`. On pihole1 ABS reported 126k for books this
converter had already encoded to 64k on 2026-11-14 (verified with ffprobe:
64.8k audio stream, file size matching the 64k restic copy). After every
successful encode the converter deletes the book's scan-cache entry so it is
re-checked; the stale 126k then triggers another 64k→64k encode. With a
6-hourly cron those books were re-encoded every cycle, losing a generation of
AAC quality each time, and never reached the cache because they always
looked like they needed work.

**Fix (two independent layers).**

| Piece | Change |
|-------|--------|
| `src/abs-client.js` | New `fileBitrateKbps()`: effective bitrate = lower of ABS's `bitRate` and the file's average rate from `metadata.size × 8 / duration`. The average includes cover art and container overhead, so it is never below the real audio rate and can only correct an over-report. `reportedKbps` is kept for logging |
| `src/scan-cache.js` | New `encoded` namespace: `itemId → kbps` this converter encoded the book at. Survives settings-fingerprint changes (each entry carries its own kbps, so it stays valid) |
| `src/media.js` | `singleFileDecision(config, file, encodedKbps)`: a book already encoded at or below target (+10%) is never converted again, whatever ABS reports |
| `src/converter.js` | Record `encoded` when an encode starts (so a restart that drops the in-memory pending outcome still can't loop); remove it when the outcome check says the encode failed, so failures stay retryable. Logs show `66k (ABS reports 126k)` when the two disagree |
| Tests | abs-client effective bitrate, media decision, scan-cache persistence across fingerprint change, converter loop regression + failed-encode retry |

**Known limit.** If the container stops while an encode is running and that
encode then fails, the `encoded` entry remains and the book is not retried.
Remove its id from `encoded` in the scan cache file to retry it. (Fixed since: pending encodes are saved and re-judged after a restart; see "Review fixes" and "Boundary audit".)

## Encode progress, library labels, dependency refresh

Builds on the persistent scan cache branch.

### 1. Live encode/embed progress

Audiobookshelf (checked against v2.38.0 source) does **not** put progress in
`GET /api/tasks`. `AbMergeManager` (encode-m4b) and `AudioMetadataManager`
(embed-metadata) emit `task_progress` `{ libraryItemId, progress: 0-100 }`
over Socket.IO, to admin sockets only. Sockets authenticate by emitting
`auth` with the same API key/JWT used for REST (`SocketAuthority.authenticateSocket`),
answered by `init` or `auth_failed`.

| Piece | Change |
|-------|--------|
| `src/progress-feed.js` (new) | `ProgressFeed`: socket.io-client connection to `DOMAIN` (path `<base path>/socket.io`, so a reverse-proxy sub-path works), sends `auth`, forwards `task_progress` to a callback. Logs connect / auth failure once (no reconnect spam); stops reconnecting after `auth_failed` (bad key or non-admin). `io` is injectable for tests |
| `Converter.reportProgress(itemId, pct)` | Only for items in `pending` (books this converter started). Logs a line each time the book crosses a 10% step: `[Audiobooks ed02e785] Encoding: Dracula ███████░░░ 70%`. Step state lives on the pending entry, so it is dropped with it |
| Config | `LOG_PROGRESS` (default `true`). Off = no socket connection at all |
| `index.js` | Start the feed after config load; close it on shutdown |
| Dependency | `socket.io-client` (same major as ABS's `socket.io` 4.x) |

Container logs are not a TTY (journald), so the "bar" is a printed line per
10% step rather than a redrawn bar.

### 2. Library labels in logs

`LIBRARY_ID` already accepts a comma-separated list; libraries are processed
in order and the API resolves each library's folders itself, so where the
libraries live on disk doesn't matter. Only the log lines lacked context.

| Piece | Change |
|-------|--------|
| `AbsClient.listLibraries()` | `GET /api/libraries` → `[{ id, name }]` |
| `Converter.resolveLibraryLabels()` | Once per process (retried next cycle if the call fails). Label = `Name xxxxxxxx` (first 8 of the ID); fallback = first 8 of the ID. Logs the resolved list, and warns for a configured ID the token can't see (typo or no access) |
| Logging | Every per-library line (scan, skip, start, outcome, progress, per-library summary) is prefixed `[label]`. `pending` records `libraryId` so outcome lines carry it too. Cycle-wide lines (slots, cycle complete) stay unprefixed |

### 3. Dependency refresh

| Piece | Change |
|-------|--------|
| Base image | `node:24-alpine` → `node:26-alpine` (Node 26 is the current LTS line) |
| CI | `setup-node` 24 → 26 |
| npm | axios 1.21.1, node-cron 4.6.0, eslint 10.16.0, @eslint/js 10.0.1, globals 17.15.0 are already the latest; add socket.io-client 4.8.4 |

The encoder itself is the ffmpeg inside the Audiobookshelf image, not part of
this repo; keeping it current means keeping the ABS image current.

## Rescan before judging an encode

Audiobookshelf's `AbMergeManager` copies the new m4b over the original track
in place (`copyToExisting`) and never rescans the item, so `audioFiles[]`
can still describe the old file when the converter checks the outcome. A good
encode then looks failed: the `encoded` record is dropped, a failure is
counted and the book is re-encoded (up to `MAX_CONVERSION_FAILURES`).
`checkEncodeOutcome` now calls `POST /api/items/:id/scan` first; ABS
re-probes audio files whose mtime/size changed (`BookScanner` →
`AudioFileScanner.executeMediaFileScans`). A rescan error is ignored (later
refined: a rescan with no answer defers the check, see "Boundary audit" #4).

## Four log lines per book

**Request.** One line when a book starts, one at 33%, one at 66%, one when it
is done, instead of a line every 10% and a completion line one cron cycle
(6 h) later.

| Piece | Change |
|-------|--------|
| `src/converter.js` | `PROGRESS_MILESTONES = [33, 66]` replaces the 10% step; one update that jumps past both logs once |
| `src/progress-feed.js` | Forwards ABS's `task_finished` (sent after the m4b is in place) via a new `onFinished` callback |
| `Converter.handleTaskFinished()` | Resolves the encode outcome immediately (rescan, judge, "Conversion completed", conversion log, cache flush). Logs ABS's error text when the task failed. Embeds and unknown items are left to the cycle |
| Race | `pending.resolving` is set before the first await of `checkEncodeOutcome`; `processPending` skips items that are resolving or were resolved since its snapshot, so a completion is logged exactly once |
| `index.js` | Wires `onFinished`, ignored during shutdown |

## Embed completion, file sizes, batch summary

**Problem.** Embeds logged 33% and 66% but never finished: `handleTaskFinished`
returned early for embeds, so "Metadata embedded" waited for the next cron
cycle (6 h), and a restart before then lost it. There was also no summary
when a batch of work ended and no hint of when the next cycle runs.

| Piece | Change |
|-------|--------|
| `Converter.handleTaskFinished` | Resolves embeds as well as encodes (`checkEmbedOutcome`: rescan, compare tags, log, conversion log). ABS's failure reason is logged for both |
| `checkEmbedOutcome` | Wrapped with the `pending.resolving` guard like `checkEncodeOutcome`; `processPending` now skips any resolving item, embeds included, so a completion is logged once |
| `AbsClient.getItemDetails` | Keeps `metadata.size` as `sizeBytes` |
| `media` | `totalSizeBytes` (null unless every size is known), `formatBytes` (1024-based), `describeSizeChange`; `summarizeAudioFiles` gains `sizeBytes` (also lands in the conversion log) |
| Completion line | `…, 548.2 MB -> 182.0 MB, 67% smaller`; omitted when a size is unknown |
| Batch summary | `recordOutcome` replaces the bare `pending.delete` calls and tallies converted / embedded / failed / unknown plus sizes. `maybeFinishBatch` logs `All work finished: …` once `pending` is empty, deferred to the end of a running cycle so work the cycle starts joins the same batch |
| `index.js` | `Next run: <local time>` (node-cron `getNextRun()`) after every cycle and after a summary triggered by `task_finished` |
| `describeConfig` | `MAX_PARALLEL_CONVERSIONS` says it counts encodes only; `MAX_PENDING_EMBEDS` is printed |
| ETA | `describeEta`: elapsed since `startedAt` × (100 − p) / p, using the actual progress value. Checked against a real run (5 parallel encodes): within ~1–2 min at 33% and ~30 s at 66%. Encodes only |
| Duration | Completion line ends with `took 4m 29s` (`startedAt` → outcome check); the conversion log already has both timestamps |
| Clock | `Converter` takes an optional `now()` so ETA and duration are testable |

## Review fixes (Dec 2026)

A review of the whole repo found two bugs, reproduced against the code, plus
hardening and documentation drift.

### Bugs

| # | Problem | Fix |
|---|---------|-----|
| 1 | `listItems` drops results without a title, and both paging loops treat a page shorter than `PAGE_SIZE` as the last one. One untitled book on a page hides every later page (repro: 101 items, one untitled on page 0 → 99 seen, page 1 never fetched). A server that ignored `page` would also loop forever | `listItems` returns `{ items, hasMore }`, decided from the raw result count and ABS's `total`. Loops stop on `!hasMore` and after `MAX_PAGES` as a backstop |
| 2 | `encoded` is saved when ABS accepts an encode, but the pending outcome is memory-only. A restart mid-encode followed by a failed/lost encode leaves the book marked done forever (repro: a 128k `.mp3` logged as "already encoded at 64k … within target 64k") | Pending encodes are saved in the scan cache (`pendingEncodes`, kept across setting changes) and restored at startup, so their outcome is still checked. Independently, an `encoded` record is ignored when the file isn't `.m4b`: ABS's encoder always writes m4b, so a non-m4b file proves the encode never landed |
| 3 | The skip line adds "within target" even when the book is above target and skipped only by the `encoded` guard | Reasons describe the actual bitrate |
| 4 | `CODEC=copy` can't change a bitrate, so single-file outcome checks always fail and books get blocked | `CONVERT_SINGLE_FILES` is disabled with a warning under `CODEC=copy`; with `copy` an encode succeeds on "one m4b" alone |

### Hardening

| Piece | Change |
|-------|--------|
| Heartbeat | Written with `saveJsonAtomic` so the health check never reads a half-written file |
| Shutdown | Compose `stop_grace_period: 30s`; Quadlet `StopTimeout=30` (podman's own default is 10s, shorter than the 20s grace) and `TimeoutStopSec=45` |
| Resource limits | Compose `pids_limit`, `mem_limit`, json-file log rotation; Quadlet `PidsLimit=` and `--memory` |
| Image | npm/npx/corepack/yarn removed from the runtime image (unused, and the usual source of scanner findings); health check by absolute path |
| CI | `latest` only from `main` or a version tag (a manual run from another branch no longer moves `latest`, which `AutoUpdate=registry` would pull); per-job permissions (`check` only reads packages); actions pinned to commit SHAs with the version in a comment (Dependabot keeps them current); `persist-credentials: false` on checkout |

### Docs

- README: housekeeping section (conversion log growth, `*.corrupt-*` files, container log rotation), `HEALTH_FILE` in the env table, `/data` covers all three state files, Node 26, module layout, internal `DOMAIN` advice, restart behaviour of pending encodes
- `docker-compose.yml` / Quadlet list every setting the README documents (optional ones commented)
- Packaging section above is historical; current base is `node:26-alpine` and images are `linux/amd64` + `linux/arm64`

## Boundary audit (Dec 2026)

Every place the process touches the outside world (state files, the ABS API
and socket, clocks, env vars, restarts) was traced for inputs or
interruptions that cause silent data loss, a crash, or duplicate work on
retry. Each row below was reproduced against `main` (`#` = repro number) or
read from the code (`code`). ABS behaviour was checked against its source:
the encode task is registered before the 200, `POST /api/items/:id/scan`
blocks until the rescan ends, a missing item is 404, a library-root item's
rescan is 500, and a second encode/embed for a busy item is
`400 "... already processing"`.

### Restarts and interrupted runs

| # | Problem | Effect | Fix |
|---|---------|--------|-----|
| 1 | `encoded` / `pendingEncodes` are saved only at the end of a cycle. A kill mid-cycle (OOM at 256m, `HealthOnFailure=kill`, SIGKILL after the stop timeout, power loss) after ABS accepted an encode loses both | Encode untracked; a single-file book with a stale ABS bitrate is re-encoded (the loop `encoded` exists to stop) | Write-ahead: the pending entry and `encoded` record are flushed **before** the POST; outcomes flush as they resolve. If the intent can't be saved, the encode is not started |
| 2 | Encode POST times out / connection resets after ABS accepted it | Logged as an error, nothing tracked; re-encoded once ABS reports the stale bitrate | Errors are classified. A definite refusal (4xx, 500, 3xx, connection refused/DNS) drops the intent; no answer (timeout, reset, 502/503/504) keeps it as an *uncertain* pending entry that is judged like any other. An uncertain entry that turns out not converted is retried without a failure count |
| 3 | `400 "already processing"` counted as a failure | A race with a task ABS already runs eats one of `MAX_CONVERSION_FAILURES` | Treated as busy: tracked, not counted |
| 12 | Pending embeds are memory-only | A restart while ABS embeds starts the embed again (ABS hasn't re-read the tags) | Saved in a new `pendingEmbeds` namespace and restored like encodes |
| code | `.tmp` + rename without `fsync` | After a power loss the rename can land before the data: an empty state file, moved aside as corrupt, `encoded` lost (→ #1's re-encodes) | `fsync` the temp file before rename and the directory after (heartbeat excluded) |
| code | `FailureTracker.save()` failure is never retried | Counts lost on restart; blocked books retried | Dirty flag; flushed after every cycle and on shutdown |

### Network / API responses

| # | Problem | Effect | Fix |
|---|---------|--------|-----|
| 4 | Rescan before judging an encode times out (it blocks for the whole scan) and the check uses stale data | Good encode judged failed: failure counted, `encoded` dropped, book re-encoded | Rescan or fetch with no answer (network, 502-504, unexpected body) defers the check to the next cycle without counting. A 4xx/500 rescan (library-root items) still falls through as before |
| 14 | An ABS outage spanning `MAX_OUTCOME_CHECKS` cycles gives up on the outcome | Outcome never checked; a failed encode stays trusted through `encoded` | Transient errors don't count toward giving up |
| 13 | Item deleted from ABS (404) is retried as if transient | Pending entry and records linger | 404 drops the pending entry and the item's cache records |
| 8 | `/api/tasks`, items, libraries or item bodies with an unexpected shape (proxy login page, ABS API change) read as "empty" | `activeCount 0` → slots overfilled, a second encode of a running item; an item with no `audioFiles` key judged "no audio files" | Responses are validated; a bad shape throws (`EBADRESPONSE`), which skips the cycle / defers the check |
| 15 | axios follows redirects | An http→https redirect turns the encode POST into a GET | `maxRedirects: 0`; a 3xx is reported as an error with its status |
| code | An item with zero audio files after an encode is "unknown" at once | One transient ABS view drops the outcome | Retried like a failed check |

### File I/O

| # | Problem | Effect | Fix |
|---|---------|--------|-----|
| 11 | Any read error on a state file (EACCES, EIO) is treated as corruption | A readable-later file is moved aside and the run starts empty → re-checks, failure counts reset, `encoded` lost | Only parse errors move a file aside. A read error stops startup with the path and error |
| 6 | Scan cache with an unknown `version` (after a downgrade) is overwritten | Newer state lost | Moved aside to `*.unsupported-<ts>` before starting fresh |
| code | `/data` not writable (not mounted under `read_only`, wrong owner, SELinux) only warns on each save | Runs without persistence; every restart loses `encoded` / pending → duplicate encodes | Startup probes every configured state path and exits 1 if one can't be written |
| 10 | Conversion log appended after a torn last line (kill mid-append, `copytruncate` race) | Next entry merges into the torn line, both unparseable | A newline is added first when the file doesn't end with one |

### Environment variables

| # | Problem | Effect | Fix |
|---|---------|--------|-----|
| 5 | Two of `FAILURE_PERSIST_PATH`, `SCAN_CACHE_PATH`, `CONVERSION_LOG_PATH`, `HEALTH_FILE` may name the same file | Each overwrites the other: scan cache and failure counts destroyed | Config error |
| 9 | `HTTP_TIMEOUT_MS` above 2^31-1 accepted | Node clamps the timer to 1 ms: every request times out | Upper bound in validation |
| code | Unknown `TZ` | Node silently uses UTC for the schedule and timestamps | Startup warning |

### Timestamps

| # | Problem | Effect | Fix |
|---|---------|--------|-----|
| 7 | An item without `updatedAt` is cached as `null`, which always matches | Never re-inspected while the process runs | `null` is never cached or current |
| 16 | A restored pending entry with an unparseable `startedAt` is accepted | `NaN` ETA / duration in logs | Rejected on restore |
| code | Health check compares wall-clock times | An NTP step can kill a healthy container or hide a wedged one | Heartbeat also carries `CLOCK_MONOTONIC` (`process.hrtime`), which the health check prefers |

### Checked and left as is

- DST: node-cron may run an hourly cycle twice in the repeated hour; cycles are single-flight and idempotent.
- Paging while ABS converts books can shift items across pages; a skipped item is picked up next cycle, a repeated one is caught by `isBusy`/the cache.
- An ABS upgrade that adds a metadata field changes every `metadataKey` and resets failure counts once (by design: reset on metadata change).
- A SIGKILL between writing a conversion-log line and saving the resolved outcome logs that completion twice after restart. Both are synchronous, so only SIGKILL/power loss can land there.
- Socket `task_finished` events missed during a disconnect are resolved by the next cycle.

## Docs and examples consistency (Dec 2026)

Follow-up to the boundary audit, so the docs match the code and the two
deployment examples match each other.

| Piece | Change |
|-------|--------|
| `quadlet/abs-autoconverter.container` | Rewritten as the rootless Podman twin of `docker-compose.yml`: same values and option list in the same order. Tool-specific equivalents: `ReadOnlyTmpfs` for the `/tmp` tmpfs, `LogDriver=journald` for json-file rotation, `Restart=always` + `RestartSec=30` for `unless-stopped`, a Podman secret for the token, `UserNS=keep-id`, health check values from the Dockerfile. Install, log and health commands in the header. Checked with Podman's quadlet generator (`StopTimeout` needs 5.0+) |
| `docker-compose.yml` | Points at the Quadlet twin; commented shared-network block for `DOMAIN=http://audiobookshelf:80`; notes on startup refusal and redirects |
| `docs/CONFIGURATION.md` | Cycle order and success rule match the code; what the two examples share and where they differ; state-file table (what each holds, what losing it costs); startup exit and restart loop; container log rotation |
| `README.md` | "Rootless" label and one line on `/data` |

## Say why books were skipped (Dec 2026)

A new or changed single-file book that needs nothing is logged once, with every
reason: `Single-file skip: <title> (aac @ 64k) — single audio file, already m4b,
within target 64k (+10% tolerance), nothing to do`. Cached books stay silent on
later cycles (deliberately: no per-cycle summary), and the scan cache format is
unchanged.
## Show the try number on retries (Dec 2026)

Failures were logged as `Conversion failed for "X" (1/3)` but the next
`Starting …` line didn't say it was a retry. Start lines now read
`Starting single-file conversion (Try 2/3): X (…)` when the book has earlier
failures; a first attempt is unchanged. The count comes from the existing
failure tracker, so it resets when the book's metadata changes or it succeeds.

## Quiet idle cycles (Dec 2026)

A cycle that starts no conversion or embed now ends with `No audiobooks to
convert` instead of `Conversion cycle complete: 0 conversion(s), 0 metadata
embed(s) started`, and the per-library `No multi-file audiobooks` line is gone
(the cycle line covers it). New books that need nothing still log their
`Single-file skip: … — <reasons>` line first. Cycles that start work keep the
counts line.

## Prune deleted books (Dec 2026)

Cache and failure entries for books removed from ABS were never cleaned up
(they are tiny, but they accumulate). `PRUNE_DELETED` (default on) lists every
item ID in the configured libraries at the end of each cycle, on the existing
cron (no second timer), and forgets `singleFile`, `skippedM4b`, `encoded` and
failure entries for IDs that are gone. The listing is a few requests (100 IDs
per page) and only runs after the scan, so it can't delay conversions.

Safety: nothing is pruned if any listing fails or hits the page backstop, if
the combined listing is empty, or for IDs with an encode/embed in flight
(their outcome checks already handle a 404). Books ABS merely marks as missing
(e.g. an unmounted drive) are still listed, so their entries are kept. The
result shows up in the summary line: `No audiobooks to convert (pruned 3
deleted book(s))` or `…started, pruned 3 deleted book(s)`.

## Size on start and completion lines (Dec 2026)

Completion lines already showed `before -> after, N% smaller`, but the start
line gave no size and the change had no absolute figure. Start lines now carry
the total size of the files being converted (`12 files, 412.3 MB` for
multi-file books, `aac @ 196k, 548.2 MB` for single files, `size unknown` when
any file lacks a size, since a partial total would mislead). Completion and
"All work finished" lines read `548.2 MB -> 182.0 MB, 366.2 MB (67%) smaller`;
a change that rounds to 0% shows as `<1%`, and identical sizes as `same size`.
The `DO_NOT_MERGE_M4B` skip line also shows file count and total size
(`Skipping (contains an m4b file): Book (4 files, 380.2 MB)`), logged once
per book like before. Metadata embeds are unchanged (no re-encode, no meaningful size change). Sizes
come from the existing `getItemDetails` data, so no extra requests.

## Slot backfill (`BACKFILL_SLOTS`)

- Opt-in (default off). When an encode this converter started finishes, run a backfill cycle that refills free slots from the queue until nothing is left.
- `MAX_PARALLEL_CONVERSIONS` stays the cap; it is recomputed from ABS's task list on every backfill.
- A backfill cycle skips pruning, and skips books that failed since the last scheduled run (so retries aren't burned in minutes).
- Needs the Socket.IO feed, so it connects even with `LOG_PROGRESS=false`. Missed events are covered by the next scheduled run.

## Dry run (`DRY_RUN`)

- Log every conversion and embed that would happen; ignore slot and embed limits.
- No encode, embed, rescan or prune requests; state files are loaded but not saved.
- Runs at startup as well as on schedule; backfill is off.

## Apprise notifications

- Opt-in with `APPRISE_URL` (Apprise API); `APPRISE_URLS[_FILE]` for stateless `/notify`.
- Sends batch summaries and books hitting the failure limit. Never throws, never logs URLs.

## Skip visibility

- Scheduled cycles log how many books were skipped as unchanged; `LOG_SKIPS` lists the titles.
- "No audiobooks to convert" is only said when nothing is running.

## Boundary audit follow-up (Dec 2026)

Second pass over every external boundary after the backfill, dry-run and
Apprise features landed. Each row was reproduced against `main` (d28731f) with
a standalone script before fixing.

| # | Boundary | Problem | Effect | Fix |
|---|----------|---------|--------|-----|
| A | File I/O | `saveJsonAtomic` writes with one `fs.writeSync` call and ignores its return value. On a nearly full disk `write(2)` can return a short count | Truncated JSON is fsynced and renamed over the good file; next start moves it aside as corrupt: `encoded`, pending work and failure counts lost → duplicate encodes | Write in a loop until every byte is written; a zero-byte write is an error, so the old file stays |
| B | Socket vs HTTP | `task_finished` can resolve an encode/embed before the start POST answers (slow proxy, short embed). The late 2xx then re-tracks the resolved entry | Outcome checked and logged twice, conversion log line duplicated, batch summary miscounted, an embed slot held | Re-track only if the entry is still the live pending one |
| C | Socket vs HTTP | A start whose POST got no answer stays `uncertain`, and an uncertain failure is never counted, even when ABS's `task_finished` proves it ran | Behind a proxy that always times out the start, a book that always fails is retried forever, ignoring `MAX_CONVERSION_FAILURES` | `task_finished` for the item clears `uncertain` |
| D | Socket | `task_finished` is matched by item only. Any other ABS task naming the item (a user-started embed, a podcast download) judges a running encode | Encode judged failed mid-run: failure counted, `encoded` dropped, completion never logged | Ignore events whose `action` doesn't match the pending work (`encode-m4b` / `embed-metadata`); events without an action keep the old behaviour |
| E | Restarts / state | A single-file book at the failure limit is cached as "needs nothing" (`singleFile`) | Deleting its `failures.json` entry (the documented retry), raising `MAX_CONVERSION_FAILURES`, or unsetting `FAILURE_PERSIST_PATH` never retries it; multi-file books do retry. Since #25, `LOG_SKIPS` also reports it as "unchanged since it last needed nothing" | Blocked books are not cached; the skip line is logged once per book version instead |
| F | API paging | Prune pages with offsets. A book deleted while the listing runs shifts a live book onto a page already read | The live book looks deleted: its `encoded` record and failure count are pruned → stale-bitrate re-encode guard lost, blocked book unblocked | `listItemIds` returns ABS's `total`; prune is skipped unless every page reports the same total and the unique IDs cover it |
| G | Env vars | `loadConfig` trims `HEALTH_FILE`; `healthcheck.js` reads it raw | A stray space makes the health check read a missing file → container killed and restarted in a loop | Health check trims and treats blank as unset, like the app |
| H | Env vars / file I/O | `assertWritable` accepts a directory | `CONVERSION_LOG_PATH` pointing at a directory passes startup, then every append fails (warning only) | Startup refuses a path that is a directory |

### Checked and left as is

- `PRUNE_DELETED` can't tell "deleted from ABS" from "library removed from `LIBRARY_ID`": removing a library forgets its books' records. Documented.
- An ABS restart mid-encode makes ABS drop the task; the outcome is judged failed and counted. Visible in the log, and the count resets on a metadata edit.
- `DOMAIN` with embedded credentials is printed in the startup config line. Out of scope (not loss/crash/duplication); use a header-free URL.

## Length check, exclude tag, encode hours (Dec 2026)

### 1. Length check on finished encodes

**Problem.** ABS writes the new m4b over the original in place. An encode is
judged by file count, `.m4b` and bitrate only, so one that stops early but
exits cleanly passes as converted and the complete book is gone.

| Piece | Change |
|-------|--------|
| `AbsClient.getItemDetails` | Keep each audio file's `duration` (seconds) as `durationSec` |
| `media.summarizeAudioFiles` | `durationSec` = total length, null if any file's is unknown; saved in `pending.before` and the conversion log |
| `media.evaluateEncodeOutcome` | `lengthMatched`: result within `max(1%, 30 s)` of the source; null when either length is unknown (also old pending entries) |
| `Converter.resolveEncodeOutcome` | A wrong length is never "converted": logged as a WARNING with both lengths, conversion-log entry with `lengthMismatch: true`, Apprise `failure` notification, book blocked at once (`FailureTracker.block`) so it is never re-encoded from the damaged file; `encoded` record kept. Counted as "wrong length" in the batch summary |
| Tolerance | Constant, not a setting: merges of many parts add encoder padding per file; a truncation is normally far larger |

### 2. `EXCLUDE_TAG`

| Piece | Change |
|-------|--------|
| Config | `EXCLUDE_TAG`: one or more ABS tags, comma-separated, case-insensitive. Unset = nothing excluded |
| `AbsClient.listItems` | Item gets `tags` from `media.tags` (in ABS's minified and expanded JSON) |
| `Converter` | Multi-file and single-file scans skip a tagged book before any request: no conversion, no metadata embed. Not cached, so removing the tag makes it eligible at once. Skip line logged once per book version (shared with the failure-limit skip line). Work already in flight is still judged |

### 3. `ENCODE_HOURS`

| Piece | Change |
|-------|--------|
| `src/encode-hours.js` (new) | Parse `H-H[,H-H…]` (local hours 0-24, start inclusive, end exclusive, may wrap midnight, e.g. `22-6`); `contains(date)`; `describe()` |
| Config | `ENCODE_HOURS` unset (default) = encode around the clock. Invalid ranges are a config error |
| `Converter.runCycleSteps` | Outside the hours no conversion starts (scheduled or backfill): slots = 0, one log line per scheduled cycle. Metadata embeds (seconds each) and outcome checks still run. Encodes already running finish |
| `index.js` | One extra cron job per range start (`0 H * * *`), so a cycle runs when the window opens even if `CRON_SETTING` doesn't fall inside it |
| Dry run | Ignores the hours like other limits, but says it would be outside them |

### Docs

CONFIGURATION.md (how it works, env table, failures, example log, new sections), Compose, Quadlet.

### 4. `NEW_BOOK_HOLD_MINUTES`

**Problem.** A book added just before a scheduled cycle can be converted
before anyone has time to tag it `EXCLUDE_TAG` (or fix its metadata).

| Piece | Change |
|-------|--------|
| Config | `NEW_BOOK_HOLD_MINUTES`, default `0` (off), max `10080` (a week) |
| `AbsClient.listItems` | Item gets `addedAt` (ABS `createdAt`, ms; in every item JSON shape) |
| `Converter` | Both scans skip a book whose `addedAt` + hold is still ahead: no conversion, no embed, no request. Checked after `EXCLUDE_TAG`, so a tag added during the hold wins. Not cached; logged once per book version with the time the hold ends. Unknown `addedAt` = not held. Earliest hold end of the cycle kept as `nextHoldEnd` |
| `index.js` | A one-shot timer runs a cycle when the earliest hold ends (only moved earlier, never cleared by a cycle that didn't reach the held books), so a 6-hourly `CRON_SETTING` doesn't add hours to the hold. A timer firing during a cycle runs once that cycle ends. `Next run` includes it |
| State | None: the hold is computed from ABS's own timestamp, so restarts don't reset it |

## Log heartbeat (Dec 2026)

**Problem.** With a sparse `CRON_SETTING` the log is silent for hours, so it
looks the same as a hung container.

| Piece | Change |
|-------|--------|
| `src/log.js` | `log()` records when it last wrote (monotonic); `msSinceLastLog()`; `heartbeatMessage()` |
| `index.js` | The existing 30 s timer logs a heartbeat after 1 h of silence: idle or cycle run time, next check and time until it. `nextRunAt()` shared with `Next run` |

## Configurable log heartbeat (Dec 2026)

`LOG_HEARTBEAT_MINUTES` (default 60, 0 = off) replaces the fixed 1 h quiet period. Non-integers stop startup.

## Boundary audit 3 (Dec 2026)

Third pass, this time against Audiobookshelf's own source (master, 21 Dec
2026): the first two hardened this service's state; what was left is mostly
wrong conclusions about ABS's state after ABS was interrupted. Every row has
a regression test in `test/boundary.test.js` that fails on `main` (e73c524).

ABS facts relied on: `AbMergeManager` copies part 1 and *moves* parts 2..n to
`metadata/cache/items/<id>`, logs and ignores errors while doing so, then
writes the m4b over part 1 in place and renames it. The next encode of the
same item overwrites those cached files. Tasks live in memory only. An embed
rewrites the file in place from `<name>.tmp.<ext>` in the same folder.
`POST /scan` answers 500 for library-root items. The file watcher hides a
just-written file from rescans for 10 s. Rescans rewrite metadata from tags.

| # | Boundary | Problem | Effect | Fix |
|---|----------|---------|--------|-----|
| A | ABS restart / full disk | Length was compared only for encodes that looked successful. Parts moved away, a truncated single file, or parts left beside the m4b counted as an ordinary failure | **Silent loss**: the retry encodes the partial book, passes the length check against that partial book, and overwrites the originals in ABS's cache | `media.isDamaged` on every unsuccessful outcome (length, or file count if unknown); a merge result must be an m4b |
| B | Restart / API | The block on a damaged book lifted on any metadata change, which ABS's rescan itself causes | As A | Entry keeps `expectedSec`; holds until the book has that length again (checked once per book version) |
| C | ABS restart | Embeds had no length check; a cut-off embed also leaves its temp copy, turning the book into a "multi-file" one | **Silent loss**, then a merge of the truncated file and the copy | `before` recorded for embeds, same check |
| D | API values / env | A half-copied file's size gives an absurdly low average, used as encode bitrate; `BITRATE=128000` or `1k` accepted | Book irreversibly encoded at a few kbps, or bloated | 32k floor on source-derived bitrates; env range 8k-1536k |
| E | API response | Files excluded in ABS were counted | A good merge judged failed and redone; the book stays in the "multi" list | Excluded files dropped; fewer than two included files = nothing to merge |
| F | API response | A refused rescan fell through to unchanged data = "failed" | Library-root books re-encoded after a good encode | Unchanged data after a refused rescan is inconclusive, unless ABS reported the failure |
| G | API response | An encode that landed above the requested bitrate was "failed" | Re-encoded up to `MAX_CONVERSION_FAILURES` times, losing quality each time | A rewritten m4b of the right length counts as converted, with the bitrate warning |
| H | API response | 401/403/429, and 404 for missing files, counted against the book; a revoked key used up outcome checks | A non-admin key or an unmounted share blocks the whole library until each book is edited | Only a 4xx about the book counts; an access error ends the scan; access errors are transient for outcome checks |
| I | API response | Books marked missing/invalid were scanned and started | Wasted requests; with H, blocks | Skipped, logged once per version |
| J | Network / health check | An ABS that accepts but never answers costs a timeout per book (500 x 30 s > `HEALTH_MAX_CYCLE_MINUTES`); results saved only at the cycle's end | Container killed mid-cycle, same books rechecked, forever | Scan ends after 3 unanswered requests; cache flushed per page |
| K | API response | `authors: [null]`, non-array fields or a non-string path threw | One odd book aborts every cycle before the books after it | Fields normalised |
| L | Timestamps | `addedAt` far in the future sets a timer beyond 2^31-1 ms, which Node fires at once | Cycles in a tight loop against ABS | Add time more than a day ahead is ignored; timer clamped |
| M | Socket / timing | Checks seconds apart (task_finished, backfill) used up the 3 tries; an inconclusive check waited for the next cron run | Good encode given up as "unknown", or judged hours late | Only scheduled cycles count; rechecks after 15 s and 60 s |
| N | File I/O | A corrupt or newer state file that couldn't be moved aside was overwritten | State lost | Startup error |
| O | Network / restart | Notifications sent once, and cut off by shutdown | A data-loss warning silently lost | Two retries when certainly undelivered; shutdown waits for them within the grace period |
| P | Restart | A cycle kept starting encodes during the shutdown grace period | Needless uncertain starts | Scan stops on shutdown |
| Q | Env | Repeated `LIBRARY_ID` scanned twice | Duplicate requests, double counts in a dry run | Deduplicated |
| - | Schedule | An `ENCODE_HOURS` opening during a running cycle was skipped (no unit test: `index.js`) | With a sparse cron, a night without conversions | Queued like the end of a hold |

### Checked and left as is

- Without `SCAN_CACHE_PATH`, a host reboot mid-encode loses the recorded length, so A can't be detected. Documented as strongly recommended.
- If ABS can't probe a truncated file it keeps the old length, so the book looks unchanged; the retry then fails inside ABS before anything is overwritten, and the book is blocked after `MAX_CONVERSION_FAILURES`.
- An encode task whose cache folder can't be created stays in ABS's task list until ABS restarts and holds a slot. ABS bug; can't be told from a slow encode here.
- Two instances sharing one `/data` overwrite each other's state. Not guarded.
- `TOKEN_FILE` is read once: a rotated key needs a restart (each cycle logs the 401).
- DST: an `ENCODE_HOURS` range opening in the skipped spring hour gets no opening run that day; scheduled runs inside the range still work.

## Boundary audit 4 (Dec 2026)

Fourth pass, against Audiobookshelf 3.0.1's source (a77c777). Every row has a
test in `test/boundary4.test.js` that fails on `main` (bbc71f0).

| # | Boundary | Problem | Effect | Fix |
|---|----------|---------|--------|-----|
| A | API response | Only 502-504 counted as "no answer". Cloudflare answers 520-530 when the tunnel or origin drops | A start answered 524 was untracked although ABS runs it: **no length check**, possible second encode. Three checks answered 530 gave up on the outcome | Every status from 502 up is a gateway status; ABS itself only sends 500 |
| B | Network | axios's timeout runs only while no data arrives | A body that trickles in blocks all cycles until the health check kills the container (3 h) | Deadline on the whole request |
| C | API response | Giving up on a book that shows no audio files forgot its length | **Silent loss**: when some files come back, what is left is encoded as if whole | Blocked until the original length is back; lifts by itself |
| D | API response | Any 404 dropped the pending check, `encoded` record and failures. Traefik answers 404 while the ABS container restarts | Damage unnoticed, block lifted | ABS must answer `/api/tasks` and then 404 the item again |
| E | Env / state | Pruning forgot every book not listed, so also those of a library taken out of `LIBRARY_ID` | **Silent loss**: a blocked, damaged book is encoded once the library is back | Each unlisted book is looked up; only a 404 forgets it |
| F | API paging | No `sort`, so ABS leaves the page order to SQLite | Books can repeat or go missing between pages | `sort=addedAt` |
| G | ABS file I/O | ABS renames the m4b over whatever has its name and backs up only the encoded files | **Silent loss** of an m4b excluded in ABS, or of another book in the library root (`X.mp3` over `X.m4b`) | Not started; warning |
| H | File I/O | A state file that can't be parsed meant starting empty. Editing `failures.json` by hand is documented | One stray comma forgets every block and all work in flight | Previous save kept as `.bak` and used |
| I | Env | `user:pass@` in `DOMAIN` makes axios send Basic auth *instead of* the token, and is logged; a token with quotes, `Bearer ` or a line break was accepted; missing state paths were only an info line | Every request 401, password in the log; restart loses blocks | Startup errors that don't echo the value; warnings |
| J | Socket / timing | A failure event during a running check was dropped | Error text lost; library-root books "unknown" instead of failed | Noted before the "already checking" test |
| K | Restart / network | A cycle ABS didn't answer waited for the next scheduled run | Reboot or ABS update at the wrong minute costs up to a whole `CRON_SETTING` interval | Repeated after 1, 5, 15 min and on reconnect (`src/cycle-retry.js`) |
| L | Restart | Events are lost while ABS or this container restarts, and ABS forgets its tasks | Work in flight unjudged, and the `BACKFILL_SLOTS` chain dead, until the next scheduled run | Checked at startup and on reconnect |

### Checked and left as is

- ABS's view of a book can be older than the disk: a folder scanned half-copied (shares without inotify) is merged half, and later parts are then merged onto it, maybe out of order. Only a rescan before each start would tell, but a rescan while a share is unmounted empties the book in ABS. `NEW_BOOK_HOLD_MINUTES` plus ABS's scheduled scan covers most of it.
- Books whose parts share file names across folders (`CD1/01.mp3`, `CD2/01.mp3`) overwrite each other in ABS's cache, so the originals there are incomplete. The m4b isn't affected.
- An encode killed by an ABS restart counts as a failure: not counting it would repeat a book that crashes ABS forever.
- Two instances sharing one `/data` overwrite each other's state. Not guarded.

## Hold default, outage alerts, instance lock, interrupted work (Dec 2026)

Takes up what "Boundary audit 4" left as is.

| Piece | Change |
|-------|--------|
| Hold | `NEW_BOOK_HOLD_MINUTES` defaults to 30 (was 0): the best guard against merging a half-copied book |
| `src/outage-alert.js` | Apprise `failure` when ABS refuses the token (at once) or is silent for 5 min, `success` when over. Fed by `Converter.outage` after every cycle; a lost live feed starts the clock and has ABS checked after 5 min, so a sparse cron doesn't delay it. A non-admin token can read, so only an accepted admin request ends that alert. A feed stopped by `auth_failed` is started again on recovery |
| `src/instance-lock.js` | `<state file>.lock`, rewritten every 10 s. Node has no `flock`; PIDs and clocks don't compare across containers and NFS hosts, so an owner counts as alive only if the file changes while watched (25 s). All locks are watched together: one after the other took 54 s, longer than the stop timeout. An instance that lost its lock while suspended exits without saving |
| Interrupted work | Files untouched, no failure reported, feed down meanwhile: retried without a failure count, 3 times per book (`interrupted` in `failures.json`), then counted. Unlimited would repeat a book that crashes ABS forever |
| `src/progress-feed.js` | Reconnects after `io server disconnect`, which socket.io doesn't do; the feed stayed dead while the log said "reconnecting" |

### Left as is

- Two instances with separate `/data` on the same ABS can't be told apart. ABS refuses a second encode of a running book.
- With `LOG_PROGRESS=false` and no backfill there is no feed, so only a restart of this container is recognised as an interruption.

## Mono books and podcast libraries (v1.4.4)

| Boundary | Problem | Effect | Fix |
|----------|---------|--------|-----|
| ABS encoder options | ABS encodes with `-ac 2` unless `channels` is sent (`ffmpegHelpers.mergeAudioFiles`, 3.0.1); only `bitrate` and `codec` were | Mono books became stereo. Measured with ffmpeg's AAC encoder on a synthetic mono signal at 64k: 8.1 dB signal-to-noise in stereo, 11.4 dB in mono, same size | `channels=1` when every file of the book is mono |
| `LIBRARY_ID` | ABS ignores the track filter for podcast libraries | Every podcast is requested, with a warning, in every cycle; the multi-file pass has no limit on that | Library left out once its `mediaType` is known |

Not changed: books already converted to stereo are not touched; encoding them again would only lose quality.
