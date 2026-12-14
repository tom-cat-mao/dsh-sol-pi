# dsh-sol-pi

Native DeepSeek Harness (dsh) bundle porting the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) efficiency mechanisms:

- **Action Fusion** — `edit`/`write` accept an optional `then_run` follow-up command.
- **Observation Pack** — large tool results are archived and replaced by stable handles after the full sends; `obs_recall` pages exact bytes back.
- **Evidence-Preserving Reducer** — long diagnostic logs become receipts only when every quoted line matches the archive.
- **Online Context Compact** — completed plan steps become compaction candidates under economic/window-pressure checks.

Target dsh release: `0.3.0-rc.2`. See [docs/DESIGN.md](docs/DESIGN.md) and [docs/MIGRATION.md](docs/MIGRATION.md).

## Install

```sh
dsh plugin --profile web add /path/to/dsh-sol-pi
dsh --profile web --dump-config
```

## Configuration

Each mechanism is opt-in (Cordis row config). See `cordis.patch.yml` for row ids and defaults.
