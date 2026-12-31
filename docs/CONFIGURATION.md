# abs-autoconverter: configuration and reference

Everything beyond the quick start. [Back to the README](../README.md).

## How it works

On a cron schedule (default: hourly at minute 20), each cycle:

1. Reads ABS's task list (the cycle is skipped if that fails).
2. Checks the outcome of earlier encodes and embeds, after asking ABS to rescan the book. A multi-file merge succeeded if one `.m4b` is left; a single-file encode if it is now an `.m4b` at or below the requested bitrate (+10%), or an `.m4b` whose size changed (encoding it again would only lose quality; a warning gives the bitrate). Audio files excluded in ABS are ignored, as ABS's encoder does. Either way the result must be as long as the source (see [Length check](#length-check)). Failures count toward `MAX_CONVERSION_FAILURES`.
3. Fills the `MAX_PARALLEL_CONVERSIONS` slots not used by encodes already running in ABS: multi-file books first, then optionally re-encodes, converts or embeds metadata in single-file books. Books with an `EXCLUDE_TAG` tag are left alone, books added less than `NEW_BOOK_HOLD_MINUTES` ago wait, and with `ENCODE_HOURS` no conversion starts outside those hours.

ABS encodes to stereo unless told otherwise. If all of a book's files are mono, the converter asks for mono: stereo would spend part of the bitrate on a second, identical channel. The log then says `m4b @ 64k mono`.

Only one cycle runs at a time. Encodes run inside ABS, so stopping the container never interrupts one. With `LOG_PROGRESS`, a finished encode or embed is checked as soon as ABS reports it, not at the next cycle, and again after 15 and 60 seconds if ABS can't show the new file yet.

Outages don't wait for the next scheduled run either:

- A cycle ABS didn't answer (restarting, not up yet after a reboot) is repeated after 1, 5 and 15 minutes, and as soon as the live feed reconnects.
- Work in flight is checked at startup and when the live feed reconnects, even with `RUN_ON_START=false`. With `BACKFILL_SLOTS`, free slots are refilled at the same time.

After `LOG_HEARTBEAT_MINUTES` (default 60, `0` = off) with no log output, a heartbeat line shows that the container is alive: whether it is idle or how long the current cycle has run, and the next scheduled check with the time left until it (see [Example log](#example-log)).

## Dry run

With `DRY_RUN=true`, a cycle runs at startup (and on schedule) and logs every conversion and metadata embed it would start, ignoring the slot and embed limits. Nothing is converted, embedded, rescanned or pruned, and the state files aren't saved. `SINGLE_FILE_CHECK_BUDGET` still applies, and `BACKFILL_SLOTS` is off. Remove the setting and restart to convert for real.

## Length check

ABS moves the parts of a book to its cache and writes the new `.m4b` over the first one in place; an embed rewrites the file in place. An ABS crash, a full disk or a failed move can leave a partial or doubled book. Before each encode and embed the converter records the book's total length (from ABS's per-file durations); afterwards the result must be within 1% or 30 seconds of it, whichever is larger. A result outside that is **not** counted as converted, whether the job finished, failed or was cut off:

- A `WARNING` with both lengths is logged and sent as a notification, and the conversion log entry has `"lengthMatched": false`.
- The book is blocked at once (no retries): encoding what is left would hide the loss and overwrite the originals in ABS's cache.
- After an encode, look for the originals in ABS's metadata folder under `cache/items/<item id>` (in the warning) **before purging ABS's items cache**; otherwise restore from a backup. Embeds leave no copy there.
- The block lifts by itself once ABS shows the book at its original length again (rescan it after restoring). Editing metadata doesn't lift it. If the new length is right (you replaced the files yourself), stop the container and delete the book's entry from `failures.json`.
- Set `FAILURE_PERSIST_PATH`, or a restart forgets the block.
- The batch summary counts it as "with the wrong length".
- If ABS shows no usable audio files for a book in three scheduled checks, the book is blocked the same way until its original length is back.

If ABS doesn't report a length for every file, a finished encode isn't checked. One that failed or was cut off is then judged by the number of files, and that block lifts when the metadata is edited.

## Chapter check

ABS writes the chapters it has for a book into the new `.m4b`. After an encode, the converter compares how many ABS finds in the file with how many the book had. If some are missing, a `WARNING` with both numbers is logged and sent as a notification, the conversion log entry has `"chaptersMatched": false`, and the batch summary counts it.

The audio is complete, so the book still counts as converted and isn't encoded again. Usually ABS itself still has the chapters: open the book's tools in ABS and choose **Embed Metadata** to write them into the file. If not, the originals may still be in ABS's metadata folder under `cache/items/<item id>`.

## Monthly report

At the first scheduled check of each month, what was done the month before, in the log and as a [notification](#notifications):

```
December 2026: 14 converted (6.2 GB -> 3.1 GB, 3.1 GB (50%) smaller), 5 metadata embed(s). Since 2026-10-07: 212 converted, 88.1 GB saved
```

It is counted from the conversion log, so it needs `CONVERSION_LOG_PATH`, and "since" is the oldest entry there. A month in which nothing was converted gets no report. After the update that brings this feature, the first report covers last month. `MONTHLY_REPORT=false` turns it off.

## Files an encode would overwrite

ABS puts the finished file at `<book folder>/<folder name>.m4b` (for a file in the library root: same name, `.m4b`) without checking whether that name is taken, and backs up only the files it encodes. A book is therefore not converted, with a `WARNING`, when that name belongs to a file you excluded in ABS, a file ABS can't use as audio, or another book in the library root. Rename or remove that file, then rescan the book in ABS.

## Excluding books

`EXCLUDE_TAG=no-convert` (or several, comma-separated, any case) makes the converter leave every book with that tag in ABS alone: no conversion and no metadata embed. Add the tag in the book's details in ABS. The skip is logged once per book; removing the tag makes the book eligible on the next cycle. An encode or embed already running is still checked when it finishes.

## Holding new books

A newly added book is left alone for `NEW_BOOK_HOLD_MINUTES` (default `30`, `0` = no hold): no conversion, no metadata embed. That leaves time to finish copying it and to tag it `EXCLUDE_TAG` or fix its metadata. ABS must have seen all its files by then: if ABS can't watch the folder (e.g. NFS), schedule its library scan more often than the hold, or raise the hold.

- The hold counts from when ABS added the book (its `addedAt`), so a restart doesn't reset it. A book ABS reports no add time for isn't held.
- An `EXCLUDE_TAG` added during the hold wins: the book is never converted.
- A cycle runs when the hold ends, so a sparse `CRON_SETTING` doesn't make the book wait for the next scheduled run. `ENCODE_HOURS` still applies.
- The hold is logged once per book, with the time it ends. Maximum `10080` (a week).

## Encode hours

`ENCODE_HOURS` limits the local hours (`TZ`) in which new conversions start, e.g. `1-7` for 01:00 to 06:59, or `22-6,12-14`. A range may wrap past midnight; the end hour is not included. Unset (the default), conversions start at any hour.

- Outside the hours no conversion starts, from the schedule or from `BACKFILL_SLOTS`. Encodes already running in ABS finish; metadata embeds (seconds each) and outcome checks continue.
- A cycle also runs as each range opens, so the hours are used even if no `CRON_SETTING` time falls inside them.
- A dry run still lists everything and says when it is outside the hours.

## Notifications

Needs an [Apprise API](https://github.com/caronc/apprise-api) server the container can reach. Sent: the "All work finished" summary, each book that reaches `MAX_CONVERSION_FAILURES`, each conversion or embed that fails the [length check](#length-check), each conversion that [lost chapters](#chapter-check), the [monthly report](#monthly-report), and trouble reaching ABS:

- **API token refused** (401/403, also a non-admin user's token): at once.
- **ABS unreachable:** after 5 minutes without an answer, so an update or reboot stays quiet. With the live feed on, a lost connection starts the clock; otherwise the first cycle that fails does.
- One more when it is over. Each outage is reported once; a restart of this container forgets what was reported.

Nothing is sent in a dry run. A send that can't have arrived (connection refused, 429, 502, 503) is tried twice more; otherwise a failed send only logs a warning.

- Targets in the request: `APPRISE_URL=http://apprise:8000/notify` plus `APPRISE_URLS` (or `APPRISE_URLS_FILE`, for a secret).
- Config stored on the server: `APPRISE_URL=http://apprise:8000/notify/<key>`.

Audiobookshelf's own Apprise notifications have no encode events, so these come from this container.

## Backfill

By default, slots are filled only when a cycle runs: with 5 slots and 9 books to convert, 5 start now and 4 at the next scheduled run. With `BACKFILL_SLOTS=true`, each finished encode immediately starts the next book until none are left. `MAX_PARALLEL_CONVERSIONS` remains the cap.

- The schedule still finds new books; backfill only starts after an encode begun by this converter finishes.
- A book that fails is not retried by backfill, only by the next scheduled run.
- It uses ABS's Socket.IO feed (admin API key), even with `LOG_PROGRESS=false`. If the connection drops, the slots are refilled when it is back.
- ABS stays busy until the queue is empty, which matters on a first run over a large library.

## Running

Image: `ghcr.io/upmcplanetracker/docker-absautoconverter` (`linux/amd64`, `linux/arm64`). `latest` is the newest release; pin a version tag (e.g. `:1.5.0`) to control upgrades.

- **Rootless Podman Quadlet:** [`quadlet/abs-autoconverter.container`](../quadlet/abs-autoconverter.container) (Podman 5.0+; install steps at the top of the file)
- **Docker Compose:** [`docker-compose.yml`](../docker-compose.yml)

The two examples are the same container, setting for setting: read-only root with a tmpfs `/tmp`, non-root (uid 1000), no capabilities, PID and memory limits, a 30 s stop timeout and a health check. They differ only where the tools do. The Quadlet maps uid 1000 to your user (`UserNS=keep-id`), passes the token as a Podman secret, logs to the journal and adds `AutoUpdate=registry`. Compose rotates its json-file log. If `DOMAIN` uses ABS's container name, both need ABS's network (commented in each).

**State files.** Mount `/data` (writable by uid 1000) if you use any `*_PATH` setting:

| File | Holds | If lost |
|---|---|---|
| `failures.json` (`FAILURE_PERSIST_PATH`) | Failed attempts per book, and books blocked by the [length check](#length-check) | Blocked books are retried, damaged ones included |
| `scan-cache.json` (`SCAN_CACHE_PATH`) | Books found to need nothing, books this converter encoded, encodes/embeds in flight | Every book is rechecked, in-flight work isn't judged, and a book ABS reports at a stale bitrate can be re-encoded |
| `conversions.log` (`CONVERSION_LOG_PATH`) | JSON line per completed encode/embed, and per monthly report sent | History, and the monthly report's totals |

The container **exits at startup** (code 1) if a configured `*_PATH` or `HEALTH_FILE` can't be written or is a directory, or if a state file exists but can't be read, instead of running without its saved state. Both examples restart it, so the error repeats in the log every 30 s or so until it's fixed.

**One instance per `/data`.** Each state file has a `.lock` that its instance keeps refreshing. A second instance using the same file exits at startup with an error. After a kill or power loss the lock is left behind, and the next start waits up to 27 seconds to see that nobody owns it; a normal stop removes it. A dry run takes no lock, so it can run beside the real instance.

**API token:** it must belong to an ABS **admin** user. Prefer `TOKEN_FILE` with a secret over `TOKEN`, and point `DOMAIN` at ABS's internal address (e.g. `http://audiobookshelf:80` on a shared network) rather than a public hostname.

**Library IDs:** open the library in the ABS web UI (`/library/<id>/...`) or call `GET /api/libraries`. Podcast libraries can't be converted; one in `LIBRARY_ID` is ignored with a warning.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DOMAIN` | **required** | ABS URL, e.g. `http://audiobookshelf:80`. Redirects are not followed, so use the final URL. No `user:password@`, `?` or `#` |
| `LIBRARY_ID` | **required** | Library ID(s), comma-separated |
| `TOKEN` / `TOKEN_FILE` | **required** (one) | ABS admin API token, or a path to a file containing it. The bare token: no quotes, no `Bearer ` |
| `MAX_PARALLEL_CONVERSIONS` | `5` | Max concurrent encodes, including ones already running in ABS |
| `BACKFILL_SLOTS` | `false` | Refill a slot as soon as an encode finishes, instead of waiting for the next cycle. See [Backfill](#backfill) |
| `DRY_RUN` | `false` | Only log what would be converted or embedded. See [Dry run](#dry-run) |
| `APPRISE_URL` | — | Apprise API endpoint; turns notifications on. See [Notifications](#notifications) |
| `APPRISE_URLS` / `APPRISE_URLS_FILE` | — | Apprise target URL(s), comma-separated, for the stateless `/notify` endpoint |
| `CRON_SETTING` | `20 * * * *` | Cron schedule |
| `RUN_ON_START` | `false` | Also run a cycle at startup |
| `BITRATE` | `128k` | Encode bitrate (`8k` to `1536k`), or `source` to match each book (at least 32k) |
| `BITRATE_CAP` | — | Lower of source bitrate and this cap (`8k` to `1536k`); never upscales, except that a source under 32k counts as 32k. Overrides `BITRATE` |
| `CODEC` | ABS default (`aac`) | `copy` merges/remuxes without re-encoding (and turns `CONVERT_SINGLE_FILES` off, since a copy keeps the bitrate) |
| `MAX_CONVERSION_FAILURES` | `3` | Failed attempts before a book is skipped |
| `FAILURE_PERSIST_PATH` | — | Keep failure counts across restarts, e.g. `/data/failures.json` |
| `SCAN_CACHE_PATH` | — | Remember checked books, encoded books and in-flight encodes/embeds across restarts, e.g. `/data/scan-cache.json`. Strongly recommended |
| `CONVERSION_LOG_PATH` | — | JSON-lines log of completed work, e.g. `/data/conversions.log` |
| `MONTHLY_REPORT` | `true` | Once a month, what was converted and how much space it saved. Needs `CONVERSION_LOG_PATH`. See [Monthly report](#monthly-report) |
| `CONVERT_SINGLE_FILES` | `false` | Re-encode single-file books more than 10% above the target bitrate. Turned off with a warning under `CODEC=copy`, or `BITRATE=source` without `BITRATE_CAP` (no target to compare with) |
| `CONVERT_NON_M4B` | `false` | Convert single-file books that aren't `.m4b` |
| `EMBED_METADATA` | `false` | Embed ABS metadata into single-file books whose tags differ |
| `DO_NOT_MERGE_M4B` | `false` | Skip multi-file books that contain an `.m4b` part |
| `EXCLUDE_TAG` | — | ABS tag(s), comma-separated, any case: books with one are never converted or embedded. See [Excluding books](#excluding-books) |
| `NEW_BOOK_HOLD_MINUTES` | `30` | Leave a book alone for this many minutes after ABS added it, so it is fully copied and can be tagged first. `0` = off. See [Holding new books](#holding-new-books) |
| `ENCODE_HOURS` | — (any hour) | Local hours in which new conversions may start, e.g. `1-7` or `22-6,12-14`. See [Encode hours](#encode-hours) |
| `LOG_SKIPS` | `false` | Each scheduled cycle, also list the titles not rechecked because they are unchanged. The count is always logged; it covers the books the cycle reached, so it is lower when the slots or `SINGLE_FILE_CHECK_BUDGET` run out first. A book's skip reason is logged when it is first checked; books at the failure limit are not counted (see [Failures](#failures)) |
| `LOG_HEARTBEAT_MINUTES` | `60` | Minutes without log output before a `Heartbeat:` line. `0` turns it off |
| `LOG_PROGRESS` | `true` | Log live progress and completions via ABS's Socket.IO feed |
| `PRUNE_DELETED` | `true` | At the end of every cycle, forget cache and failure entries for books deleted from ABS (a few list requests, plus a lookup of each unlisted book, 25 per cycle; reported in the cycle summary). Books ABS only marks as missing are still listed, so they are kept. Skipped for that cycle when a listing fails, comes back empty, or the library changes while it is listed. Books of a library removed from `LIBRARY_ID` are kept, blocks included |
| `HTTP_TIMEOUT_MS` | `30000` | Time limit for each ABS API request, including the whole answer (max `2147483647`) |
| `SINGLE_FILE_CHECK_BUDGET` | `500` | Max single-file books inspected per cycle |
| `MAX_PENDING_EMBEDS` | `10` | Max metadata embeds queued in ABS at once |
| `HEALTH_MAX_CYCLE_MINUTES` | `180` | Health check fails if a cycle runs longer than this |
| `HEALTH_FILE` | `/tmp/abs-autoconverter-health.json` | Heartbeat file read by the health check; must be writable (tmpfs), checked at startup |
| `TZ` | `UTC` | Time zone for logs and the cron schedule |

Every boolean setting accepts `true/1/yes/on` and `false/0/no/off`, in any case (`True`, `YES`, `Off` all work); the examples just use `true`/`false`. Quote them in YAML (`"yes"`), as the Compose example does. Invalid config (including two `*_PATH`/`HEALTH_FILE` settings naming the same file) is reported at startup and the container exits. An unknown `TZ` is a warning: Node falls back to UTC.

## Failures

A book is skipped after `MAX_CONVERSION_FAILURES` failed attempts (no single `.m4b` afterwards, or a 4xx from ABS about the book), or at once when it fails the [length check](#length-check). Network errors, 5xx responses, access errors (401, 403, 429), 404 and ABS's "already processing" answer don't count. Nor does work cut off by a restart of ABS or this container (files unchanged, no failure reported, live feed interrupted meanwhile), up to 3 times per book until it succeeds: after that it counts, since the book itself may be what brings ABS down. An access error, or three requests in a row without an answer, ends that cycle's scan. Books ABS marks missing or invalid (e.g. an unmounted share) are left alone. **To retry a skipped book, fix its metadata in ABS**: the count resets automatically (not for a book blocked by the length check, see there). Or stop the container, delete the book's entry from `failures.json` (or raise `MAX_CONVERSION_FAILURES`) and start it again; a running container rewrites the file from memory, so editing it live has no effect.

With `SCAN_CACHE_PATH` set, every encode and embed is saved before it is requested, so a restart or crash at any point still checks its outcome instead of starting it again. A start request that gets no answer (timeout, 502 and up, including Cloudflare's 52x) is checked the same way; if nothing changed, the book is retried without counting a failure, unless ABS's live feed reported the task, which proves it ran. A live-feed event is matched to the kind of work pending (encode or embed), so another task on the same book can't end an encode early. While ABS is unreachable, outcome checks wait rather than give up. Without `SCAN_CACHE_PATH` or `FAILURE_PERSIST_PATH` a warning at startup says what a restart loses.

## Example log

```
[Audiobooks ed02e785] Starting single-file conversion: Dracula (aac @ 196k, 548.2 MB -> m4b @ 64k)
[Audiobooks ed02e785] Encoding: Dracula ███░░░░░░░ 33% (~3m 29s left, ETA 12:12)
[Audiobooks ed02e785] Conversion completed: Dracula (1 file(s), aac @ 196k -> aac @ 65k), 548.2 MB -> 182.0 MB, 366.2 MB (67%) smaller, took 4m 53s
All work finished: 1 converted (548.2 MB -> 182.0 MB, 366.2 MB (67%) smaller), 0 metadata embed(s), 0 failed
```

Multi-file books show the combined size of all parts on the start line, e.g. `Starting conversion: Book (12 files, 412.3 MB, source 128k -> m4b @ 64k)`. A total is only shown when Audiobookshelf reports a size for every file; otherwise the line says `size unknown` and the completion line leaves sizes out. With `DO_NOT_MERGE_M4B=true`, skipped books log the same file count and total: `Skipping (contains an m4b file): Book (4 files, 380.2 MB)`.

Other lines you may see:

```
Active conversions: 0, outside ENCODE_HOURS (01:00-07:00), not starting conversions
[Audiobooks ed02e785] Skipping (EXCLUDE_TAG): Dracula
[Audiobooks ed02e785] Skipping: Dracula — new book, held until 18:45 (NEW_BOOK_HOLD_MINUTES)
[2026-12-14 19:21:00] Heartbeat: idle. Next check: 2026-12-15 00:20:00 (in 4h 59m)
WARNING: [Audiobooks ed02e785] Conversion of "Dracula" has the wrong length: 15h 25m before, 2h 10m after. Audiobookshelf replaced the original in place (Audiobookshelf may still have it in its metadata folder, cache/items/li_abc, until that cache is purged); restore it from a backup — item will be skipped until the book is back to its original length
```

## Housekeeping

`CONVERSION_LOG_PATH` grows forever (~1 KB per entry); truncate or delete it any time (the [monthly report](#monthly-report) then counts from there), or rotate it with `logrotate` and `copytruncate`. Container logs: Compose rotates them (`max-size`/`max-file`), Podman's journal rotates itself. Deleting `scan-cache.json` makes every book get rechecked and forgets in-flight work. A release that changes what the cache records rechecks every book once after the upgrade (the log says so); records of encoded books and in-flight work are kept. Each state file has a `.bak`, the save before the last: if the file can't be parsed at startup (say, a typo while editing `failures.json`), the `.bak` is used instead and the log says so. `*.corrupt-<timestamp>` (unparseable) and `*.unsupported-<timestamp>` (scan cache from another release, e.g. after a downgrade) files are state files moved aside at startup and can be deleted, as can a `*.tmp` left by a save that failed (e.g. a full disk; the previous file is kept intact).

## Development

```sh
npm ci
npm run lint
npm test
```
