# Changes from the original repo

**Last compared: 2026-12-31**

| | Original | This fork |
|---|---|---|
| Repo | [cutzenfriend/docker-absautoconverter](https://github.com/cutzenfriend/docker-absautoconverter) | [upmcplanetracker/docker-absautoconverter](https://github.com/upmcplanetracker/docker-absautoconverter) |
| Version compared | `main` at [`32883d2`](https://github.com/cutzenfriend/docker-absautoconverter/commit/32883d205f08de1a01334293d14af387a0413c21) (v1.11.0 plus its MIT license, 2026-12-12) | v1.5.3 |
| License | MIT, since 2026-12-12 | MIT |

The fork split off after the original's v1.9.0 ([`8758bac`](https://github.com/cutzenfriend/docker-absautoconverter/commit/8758bac415fb81088a85cc55c52e02314e4272d2), 2026-10-07) and doesn't merge from it any more. Version numbers are separate: the fork's v1.5.1 is not older than the original's v1.11.0.

Every Monday, [a workflow](../.github/workflows/upstream.yml) opens an issue here if the original has changed since. After comparing, update the table above and `COMPARED` in that file.

## In both

Both merge multi-file books, re-encode or convert single files, embed metadata, cap the bitrate and track failures, using Audiobookshelf's (ABS) own encoder.

Since the split, the original has added its own versions of several things this fork also has, and its commits credit the fork for ideas: live progress with an ETA, request timeouts, the token sent in a header, failure counts that reset when a book is edited, size reporting, a fix for books re-encoded every cycle, and checking work in flight after a restart. Those are **not** differences any more.

## Only in this fork

| Feature | Setting |
|---|---|
| **Length check**: a result that is shorter or longer than the source is reported, and the book is blocked instead of encoded again | always on |
| **Chapter check**: a result with fewer chapters than the book had is reported | always on |
| Won't start an encode that would overwrite another file | always on |
| Leave new books alone for a while after they are added | `NEW_BOOK_HOLD_MINUTES` (default `30`) |
| Leave books with a certain ABS tag alone | `EXCLUDE_TAG` |
| Start conversions only at certain hours | `ENCODE_HOURS` |
| Start the next book as soon as one finishes | `BACKFILL_SLOTS` |
| List what would be done without doing it | `DRY_RUN` |
| Notifications through Apprise: finished batches, failures, ABS outages | `APPRISE_URL` |
| Monthly report: books converted and space saved | `MONTHLY_REPORT`, `CONVERSION_LOG_PATH` |
| Remember checked books across restarts | `SCAN_CACHE_PATH` |
| Read the API token from a file or secret | `TOKEN_FILE` |
| Log line when nothing has happened for a while | `LOG_HEARTBEAT_MINUTES` |

Also:

- A cycle that ABS didn't answer is repeated after 1, 5 and 15 minutes instead of waiting for the next scheduled run.
- Work cut off by a restart isn't counted as a failed attempt (up to 3 times per book).
- Two containers can't use the same state files at once.
- Mono books stay mono. ABS makes them stereo unless told otherwise, which costs quality at the same file size.
- A podcast library in `LIBRARY_ID` is ignored with one warning.
- A book title with line breaks or terminal codes can't fake log lines or change the terminal.

[CONFIGURATION.md](CONFIGURATION.md) explains each of these.

## Container and project

| | Original | This fork |
|---|---|---|
| **Image** | Docker Hub `cutzenfriend/abs-autoconverter` | GHCR `ghcr.io/upmcplanetracker/docker-absautoconverter`, `amd64` + `arm64` |
| **Base image** | `node:latest` | `node:26-alpine`, pinned to a digest |
| **Runs as** | root | uid 1000; the examples add a read-only root and no capabilities |
| **Dependencies** | Resolved at build time | Lockfile |
| **Health check** | None | Yes |
| **Stopping** | No signal handling | Waits up to 20 s for a running cycle |
| **Examples** | Docker Compose | Docker Compose and rootless Podman Quadlet |
| **Automated tests in the repo** | None | Unit tests, lint and a Trivy image scan |
| **Code** | One file, about 1,100 lines | Split into modules under `src/` |

## Switching from the original

Setting names are the same, except `PENDING_PERSIST_PATH`, which this fork ignores: use `SCAN_CACHE_PATH`. An existing `failures.json` can be kept. These defaults and behaviours differ:

| | Original | This fork |
|---|---|---|
| `LOG_PROGRESS` | `false` | `true` |
| `HTTP_TIMEOUT_MS` | `60000` | `30000` |
| `TZ` | `Europe/Berlin` | `UTC` |
| Single-file books checked per cycle | 100, fixed | 500 (`SINGLE_FILE_CHECK_BUDGET`) |
| New books | Converted at the next cycle | Held for 30 minutes; `NEW_BOOK_HOLD_MINUTES=0` turns that off |
| Invalid settings | Mostly not checked | Reported at startup, then the container exits |
| `/data` | Any writable folder | Must be writable by uid 1000, or the container exits |

## When the original is the better choice

You want the project the author maintains, or a single short file that is easy to read, and don't need the extras above.
