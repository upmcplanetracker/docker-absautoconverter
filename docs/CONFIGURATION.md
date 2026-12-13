# abs-autoconverter: configuration and reference

Everything beyond the quick start. [Back to the README](../README.md).

## How it works

On a cron schedule (default: hourly at minute 20), each cycle:

1. Reads ABS's task list (the cycle is skipped if that fails).
2. Checks the outcome of earlier encodes and embeds, after asking ABS to rescan the book. A multi-file merge succeeded if one file is left; a single-file encode if it is now an `.m4b` at or below the requested bitrate (+10%). Failures count toward `MAX_CONVERSION_FAILURES`.
3. Fills the `MAX_PARALLEL_CONVERSIONS` slots not used by encodes already running in ABS: multi-file books first, then optionally re-encodes, converts or embeds metadata in single-file books.

Only one cycle runs at a time. Encodes run inside ABS, so stopping the container never interrupts one. With `LOG_PROGRESS`, a finished encode or embed is checked as soon as ABS reports it, not at the next cycle.

## Dry run

With `DRY_RUN=true`, a cycle runs at startup (and on schedule) and logs every conversion and metadata embed it would start, ignoring the slot and embed limits. Nothing is converted, embedded, rescanned or pruned, and the state files aren't saved. `SINGLE_FILE_CHECK_BUDGET` still applies, and `BACKFILL_SLOTS` is off. Remove the setting and restart to convert for real.

## Notifications

Needs an [Apprise API](https://github.com/caronc/apprise-api) server the container can reach. Sent: the "All work finished" summary, and each book that reaches `MAX_CONVERSION_FAILURES`. Nothing is sent in a dry run, and a failed send only logs a warning.

- Targets in the request: `APPRISE_URL=http://apprise:8000/notify` plus `APPRISE_URLS` (or `APPRISE_URLS_FILE`, for a secret).
- Config stored on the server: `APPRISE_URL=http://apprise:8000/notify/<key>`.

Audiobookshelf's own Apprise notifications have no encode events, so these come from this container.

## Backfill

By default, slots are filled only when a cycle runs: with 5 slots and 9 books to convert, 5 start now and 4 at the next scheduled run. With `BACKFILL_SLOTS=true`, each finished encode immediately starts the next book until none are left. `MAX_PARALLEL_CONVERSIONS` remains the cap.

- The schedule still finds new books; backfill only starts after an encode begun by this converter finishes.
- A book that fails is not retried by backfill, only by the next scheduled run.
- It uses ABS's Socket.IO feed (admin API key), even with `LOG_PROGRESS=false`. If an event is missed, the next scheduled run fills the slots.
- ABS stays busy until the queue is empty, which matters on a first run over a large library.

## Running

Image: `ghcr.io/upmcplanetracker/docker-absautoconverter` (`linux/amd64`, `linux/arm64`). `latest` follows `main`; pin a version tag (e.g. `:2.1.0`) to control upgrades.

- **Rootless Podman Quadlet:** [`quadlet/abs-autoconverter.container`](../quadlet/abs-autoconverter.container) (Podman 5.0+; install steps at the top of the file)
- **Docker Compose:** [`docker-compose.yml`](../docker-compose.yml)

The two examples are the same container, setting for setting: read-only root with a tmpfs `/tmp`, non-root (uid 1000), no capabilities, PID and memory limits, a 30 s stop timeout and a health check. They differ only where the tools do. The Quadlet maps uid 1000 to your user (`UserNS=keep-id`), passes the token as a Podman secret, logs to the journal and adds `AutoUpdate=registry`. Compose rotates its json-file log. If `DOMAIN` uses ABS's container name, both need ABS's network (commented in each).

**State files.** Mount `/data` (writable by uid 1000) if you use any `*_PATH` setting:

| File | Holds | If lost |
|---|---|---|
| `failures.json` (`FAILURE_PERSIST_PATH`) | Failed attempts per book | Blocked books are retried |
| `scan-cache.json` (`SCAN_CACHE_PATH`) | Books found to need nothing, books this converter encoded, encodes/embeds in flight | Every book is rechecked, in-flight work isn't judged, and a book ABS reports at a stale bitrate can be re-encoded |
| `conversions.log` (`CONVERSION_LOG_PATH`) | JSON line per completed encode/embed | History only |

The container **exits at startup** (code 1) if a configured `*_PATH` or `HEALTH_FILE` can't be written or is a directory, or if a state file exists but can't be read, instead of running without its saved state. Both examples restart it, so the error repeats in the log every 30 s or so until it's fixed.

**API token:** it must belong to an ABS **admin** user. Prefer `TOKEN_FILE` with a secret over `TOKEN`, and point `DOMAIN` at ABS's internal address (e.g. `http://audiobookshelf:80` on a shared network) rather than a public hostname.

**Library IDs:** open the library in the ABS web UI (`/library/<id>/...`) or call `GET /api/libraries`.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DOMAIN` | **required** | ABS URL, e.g. `http://audiobookshelf:80`. Redirects are not followed, so use the final URL |
| `LIBRARY_ID` | **required** | Library ID(s), comma-separated |
| `TOKEN` / `TOKEN_FILE` | **required** (one) | ABS admin API token, or a path to a file containing it |
| `MAX_PARALLEL_CONVERSIONS` | `5` | Max concurrent encodes, including ones already running in ABS |
| `BACKFILL_SLOTS` | `false` | Refill a slot as soon as an encode finishes, instead of waiting for the next cycle. See [Backfill](#backfill) |
| `DRY_RUN` | `false` | Only log what would be converted or embedded. See [Dry run](#dry-run) |
| `APPRISE_URL` | — | Apprise API endpoint; turns notifications on. See [Notifications](#notifications) |
| `APPRISE_URLS` / `APPRISE_URLS_FILE` | — | Apprise target URL(s), comma-separated, for the stateless `/notify` endpoint |
| `CRON_SETTING` | `20 * * * *` | Cron schedule |
| `RUN_ON_START` | `false` | Also run a cycle at startup |
| `BITRATE` | `128k` | Encode bitrate, or `source` to match each book |
| `BITRATE_CAP` | — | Lower of source bitrate and this cap; never upscales. Overrides `BITRATE` |
| `CODEC` | ABS default (`aac`) | `copy` merges/remuxes without re-encoding (and turns `CONVERT_SINGLE_FILES` off, since a copy keeps the bitrate) |
| `MAX_CONVERSION_FAILURES` | `3` | Failed attempts before a book is skipped |
| `FAILURE_PERSIST_PATH` | — | Keep failure counts across restarts, e.g. `/data/failures.json` |
| `SCAN_CACHE_PATH` | — | Remember checked books, encoded books and in-flight encodes/embeds across restarts, e.g. `/data/scan-cache.json`. Strongly recommended |
| `CONVERSION_LOG_PATH` | — | JSON-lines log of completed work, e.g. `/data/conversions.log` |
| `CONVERT_SINGLE_FILES` | `false` | Re-encode single-file books more than 10% above the target bitrate. Turned off with a warning under `CODEC=copy`, or `BITRATE=source` without `BITRATE_CAP` (no target to compare with) |
| `CONVERT_NON_M4B` | `false` | Convert single-file books that aren't `.m4b` |
| `EMBED_METADATA` | `false` | Embed ABS metadata into single-file books whose tags differ |
| `DO_NOT_MERGE_M4B` | `false` | Skip multi-file books that contain an `.m4b` part |
| `LOG_SKIPS` | `false` | Each scheduled cycle, also list the titles not rechecked because they are unchanged. The count is always logged; it covers the books the cycle reached, so it is lower when the slots or `SINGLE_FILE_CHECK_BUDGET` run out first. A book's skip reason is logged when it is first checked; books at the failure limit are not counted (see [Failures](#failures)) |
| `LOG_PROGRESS` | `true` | Log live progress and completions via ABS's Socket.IO feed |
| `PRUNE_DELETED` | `true` | At the end of every cycle, forget cache and failure entries for books no longer in ABS (a few list requests; reported in the cycle summary). Books ABS only marks as missing are still listed, so they are kept. Skipped for that cycle when a listing fails, comes back empty, or the library changes while it is listed. Removing a library from `LIBRARY_ID` also forgets its books |
| `HTTP_TIMEOUT_MS` | `30000` | Timeout for each ABS API request (max `2147483647`) |
| `SINGLE_FILE_CHECK_BUDGET` | `500` | Max single-file books inspected per cycle |
| `MAX_PENDING_EMBEDS` | `10` | Max metadata embeds queued in ABS at once |
| `HEALTH_MAX_CYCLE_MINUTES` | `180` | Health check fails if a cycle runs longer than this |
| `HEALTH_FILE` | `/tmp/abs-autoconverter-health.json` | Heartbeat file read by the health check; must be writable (tmpfs), checked at startup |
| `TZ` | `UTC` | Time zone for logs and the cron schedule |

Every boolean setting accepts `true/1/yes/on` and `false/0/no/off`, in any case (`True`, `YES`, `Off` all work); the examples just use `true`/`false`. Quote them in YAML (`"yes"`), as the Compose example does. Invalid config (including two `*_PATH`/`HEALTH_FILE` settings naming the same file) is reported at startup and the container exits. An unknown `TZ` is a warning: Node falls back to UTC.

## Failures

A book is skipped after `MAX_CONVERSION_FAILURES` failed attempts (no single `.m4b` afterwards, or a 4xx from ABS). Network errors, 5xx responses and ABS's "already processing" answer don't count. **To retry a skipped book, fix its metadata in ABS**: the count resets automatically. Or stop the container, delete the book's entry from `failures.json` (or raise `MAX_CONVERSION_FAILURES`) and start it again; a running container rewrites the file from memory, so editing it live has no effect.

With `SCAN_CACHE_PATH` set, every encode and embed is saved before it is requested, so a restart or crash at any point still checks its outcome instead of starting it again. A start request that gets no answer (timeout, 502-504) is checked the same way; if nothing changed, the book is retried without counting a failure, unless ABS's live feed reported the task, which proves it ran. A live-feed event is matched to the kind of work pending (encode or embed), so another task on the same book can't end an encode early. While ABS is unreachable, outcome checks wait rather than give up.

## Example log

```
[Audiobooks ed02e785] Starting single-file conversion: Dracula (aac @ 196k, 548.2 MB -> m4b @ 64k)
[Audiobooks ed02e785] Encoding: Dracula ███░░░░░░░ 33% (~3m 29s left, ETA 12:12)
[Audiobooks ed02e785] Conversion completed: Dracula (1 file(s), aac @ 196k -> aac @ 65k), 548.2 MB -> 182.0 MB, 366.2 MB (67%) smaller, took 4m 53s
All work finished: 1 converted (548.2 MB -> 182.0 MB, 366.2 MB (67%) smaller), 0 metadata embed(s), 0 failed
```

Multi-file books show the combined size of all parts on the start line, e.g. `Starting conversion: Book (12 files, 412.3 MB, source 128k -> m4b @ 64k)`. A total is only shown when Audiobookshelf reports a size for every file; otherwise the line says `size unknown` and the completion line leaves sizes out. With `DO_NOT_MERGE_M4B=true`, skipped books log the same file count and total: `Skipping (contains an m4b file): Book (4 files, 380.2 MB)`.

## Housekeeping

`CONVERSION_LOG_PATH` grows forever (~1 KB per entry); truncate or delete it any time, or rotate it with `logrotate` and `copytruncate`. Container logs: Compose rotates them (`max-size`/`max-file`), Podman's journal rotates itself. Deleting `scan-cache.json` makes every book get rechecked and forgets in-flight work. A release that changes what the cache records rechecks every book once after the upgrade (the log says so); records of encoded books and in-flight work are kept. `*.corrupt-<timestamp>` (unparseable) and `*.unsupported-<timestamp>` (scan cache from another release, e.g. after a downgrade) files are state files moved aside at startup and can be deleted, as can a `*.tmp` left by a save that failed (e.g. a full disk; the previous file is kept intact).

## Development

```sh
npm ci
npm run lint
npm test
```
