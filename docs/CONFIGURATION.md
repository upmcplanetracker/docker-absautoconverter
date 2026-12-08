# abs-autoconverter: configuration and reference

Everything beyond the quick start. [Back to the README](../README.md).

## How it works

On a cron schedule (default: hourly at minute 20), each cycle:

1. Counts the encodes already running in ABS and fills the remaining `MAX_PARALLEL_CONVERSIONS` slots.
2. Checks the outcome of earlier encodes: a single `.m4b` afterwards means success. Failures count toward `MAX_CONVERSION_FAILURES`.
3. Merges multi-file books first, then optionally re-encodes, converts or embeds metadata in single-file books.

Only one cycle runs at a time. Encodes run inside ABS, so stopping the container never interrupts one.

## Running

Image: `ghcr.io/upmcplanetracker/docker-absautoconverter` (`linux/amd64`, `linux/arm64`). `latest` follows `main`; pin a version tag (e.g. `:2.1.0`) to control upgrades.

- **Podman Quadlet:** [`quadlet/abs-autoconverter.container`](../quadlet/abs-autoconverter.container)
- **Docker Compose:** [`docker-compose.yml`](../docker-compose.yml)

Both examples run read-only and non-root with a health check. Mount `/data` (writable by uid 1000) if you use any of the `*_PATH` settings. The container refuses to start if a configured `*_PATH` can't be written, or if a state file exists but can't be read, instead of running without its saved state.

**API token:** it must belong to an ABS **admin** user. Prefer `TOKEN_FILE` with a secret over `TOKEN`, and point `DOMAIN` at ABS's internal address (e.g. `http://audiobookshelf:80` on a shared network) rather than a public hostname.

**Library IDs:** open the library in the ABS web UI (`/library/<id>/...`) or call `GET /api/libraries`.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DOMAIN` | **required** | ABS URL, e.g. `http://audiobookshelf:80`. Redirects are not followed, so use the final URL |
| `LIBRARY_ID` | **required** | Library ID(s), comma-separated |
| `TOKEN` / `TOKEN_FILE` | **required** (one) | ABS admin API token, or a path to a file containing it |
| `MAX_PARALLEL_CONVERSIONS` | `5` | Max concurrent encodes, including ones already running in ABS |
| `CRON_SETTING` | `20 * * * *` | Cron schedule |
| `RUN_ON_START` | `false` | Also run a cycle at startup |
| `BITRATE` | `128k` | Encode bitrate, or `source` to match each book |
| `BITRATE_CAP` | — | Lower of source bitrate and this cap; never upscales. Overrides `BITRATE` |
| `CODEC` | ABS default (`aac`) | `copy` merges/remuxes without re-encoding |
| `MAX_CONVERSION_FAILURES` | `3` | Failed attempts before a book is skipped |
| `FAILURE_PERSIST_PATH` | — | Keep failure counts across restarts, e.g. `/data/failures.json` |
| `SCAN_CACHE_PATH` | — | Remember checked books and in-flight encodes across restarts, e.g. `/data/scan-cache.json` |
| `CONVERSION_LOG_PATH` | — | JSON-lines log of completed work, e.g. `/data/conversions.log` |
| `CONVERT_SINGLE_FILES` | `false` | Re-encode single-file books more than 10% above the target bitrate |
| `CONVERT_NON_M4B` | `false` | Convert single-file books that aren't `.m4b` |
| `EMBED_METADATA` | `false` | Embed ABS metadata into single-file books whose tags differ |
| `DO_NOT_MERGE_M4B` | `false` | Skip multi-file books that contain an `.m4b` part |
| `LOG_PROGRESS` | `true` | Log live progress and completions via ABS's Socket.IO feed |
| `HTTP_TIMEOUT_MS` | `30000` | Timeout for each ABS API request (max `2147483647`) |
| `SINGLE_FILE_CHECK_BUDGET` | `500` | Max single-file books inspected per cycle |
| `MAX_PENDING_EMBEDS` | `10` | Max metadata embeds queued in ABS at once |
| `HEALTH_MAX_CYCLE_MINUTES` | `180` | Health check fails if a cycle runs longer than this |
| `HEALTH_FILE` | `/tmp/abs-autoconverter-health.json` | Heartbeat file; must be writable (tmpfs) |
| `TZ` | `UTC` | Time zone for logs and the cron schedule |

Booleans accept `true/1/yes/on` and `false/0/no/off`. Invalid config (including two `*_PATH`/`HEALTH_FILE` settings naming the same file) is reported at startup and the container exits. An unknown `TZ` is a warning: Node falls back to UTC.

## Failures

A book is skipped after `MAX_CONVERSION_FAILURES` failed attempts (no single `.m4b` afterwards, or a 4xx from ABS). Network errors, 5xx responses and ABS's "already processing" answer don't count. **To retry a skipped book, fix its metadata in ABS**: the count resets automatically. You can also delete its entry from `failures.json`.

With `SCAN_CACHE_PATH` set, every encode and embed is saved before it is requested, so a restart or crash at any point still checks its outcome instead of starting it again. A start request that gets no answer (timeout, 502-504) is checked the same way; if nothing changed, the book is retried without counting a failure. While ABS is unreachable, outcome checks wait rather than give up.

## Example log

```
[Audiobooks ed02e785] Starting single-file conversion: Dracula (aac @ 196k -> m4b @ 64k)
[Audiobooks ed02e785] Encoding: Dracula ███░░░░░░░ 33% (~3m 29s left, ETA 12:12)
[Audiobooks ed02e785] Conversion completed: Dracula (1 file(s), aac @ 196k -> aac @ 65k), 548.2 MB -> 182.0 MB, 67% smaller, took 4m 53s
All work finished: 1 converted (548.2 MB -> 182.0 MB, 67% smaller), 0 metadata embed(s), 0 failed
```

## Housekeeping

`CONVERSION_LOG_PATH` grows forever (~1 KB per entry); truncate or delete it any time, or rotate it with `logrotate` and `copytruncate`. Deleting `scan-cache.json` makes every book get rechecked and forgets in-flight work. `*.corrupt-<timestamp>` (unparseable) and `*.unsupported-<timestamp>` (scan cache from another release, e.g. after a downgrade) files are state files moved aside at startup and can be deleted.

## Development

```sh
npm ci
npm run lint
npm test
```
