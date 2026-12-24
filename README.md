# abs-autoconverter

Automatically converts audiobooks in [Audiobookshelf](https://www.audiobookshelf.org) (ABS) to single-file `.m4b`, using ABS's own encoder through its API. It can run on a different host than ABS.

Tested and working with Audiobookshelf 3.x.

> Forked from [cutzenfriend/docker-absautoconverter](https://github.com/cutzenfriend/docker-absautoconverter). Thanks to cutzenfriend for the original project and to [Audiobookshelf](https://github.com/advplyr/audiobookshelf). This fork no longer tracks upstream. See **[Changes from the original repo](docs/CHANGES_FROM_ORIGINAL.md)**.

> [!WARNING]
> **AI-written code.** Much of this fork's code, tests and documentation were written with the help of AI (Claude), then reviewed and tested by the maintainer.

## Quick start

Image: `ghcr.io/upmcplanetracker/docker-absautoconverter` (`linux/amd64`, `linux/arm64`). Pin a version tag (e.g. `:1.3.8`) to control upgrades.

- **Rootless Podman Quadlet:** [`quadlet/abs-autoconverter.container`](quadlet/abs-autoconverter.container)
- **Docker Compose:** [`docker-compose.yml`](docker-compose.yml)

Both run the same hardened, non-root container. Mount a writable `/data` for the state files; the container won't start without one if a `*_PATH` is set.

Set at least `DOMAIN` (your ABS URL), `LIBRARY_ID`, and an ABS **admin** API token in `TOKEN_FILE` (or `TOKEN`). By default it runs hourly at minute 20; set `BACKFILL_SLOTS=true` to keep the conversion slots full until the queue is empty.

New books are left alone for 30 minutes after ABS adds them, so half-copied ones aren't converted and there is time to tag or fix them (`NEW_BOOK_HOLD_MINUTES`, `0` turns it off).

## Documentation

See **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)** for how it works, every environment variable, how failures are handled, an example log and housekeeping.

## License

MIT for my own changes only. The original code from [cutzenfriend/docker-absautoconverter](https://github.com/cutzenfriend/docker-absautoconverter) has no open-source license and isn't covered. See [LICENSE](LICENSE).

## Hobby project

I'm a hobbyist. This isn't meant for sale, and I never intend to make money from this fork. No thanks needed: I'm not doing this for attention.
