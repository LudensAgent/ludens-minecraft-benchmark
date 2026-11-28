# Ludens Minecraft Benchmark

A standalone Minecraft benchmark for models running in the Ludens framework. It runs in its own repository, with zero runtime npm dependencies and no changes to Ludens. Use Node.js 22.18+ or 24. Install development dependencies with `npm ci` to run type checking.

| Track | Measures | Requires |
| --- | --- | --- |
| `track-a` | Tool contracts, action sequences, recovery, risk, and evidence in frozen decisions | Model API |
| `track-a-replay` | Cache, latency, and cost on consecutive recorded calls | Model API |
| `track-b` | Milestones in six controlled Minecraft scenarios | Dedicated Minecraft server and Ludens Control Plane |
| `track-c` | Milestones over a fixed-seed, 60-minute survival session | Dedicated Minecraft server and Ludens Control Plane |

`src/eval-core/` loads and verifies packs, runs the tracks, and builds scorecards and the HTML report. `src/minecraft-pack/` validates Minecraft tool arguments and defines the scenario resets and world-state probes. `packs/minecraft-base/` contains the versioned datasets and live scenario definitions.

## Quickstart

Set `OPENAI_API_KEY` in your shell, then run:

```sh
node src/cli.ts list-packs
node src/cli.ts verify-pack --packs minecraft-base
node src/cli.ts run --packs minecraft-base --suite track-a,track-a-replay --provider openai-official --model YOUR_MODEL
node src/cli.ts report --runs runs --pack minecraft-base@1.0.0 --out runs/leaderboard.html
```

Use `--base-url`, `--api-mode responses|chat_completions`, and `--api-key-env ENV_NAME` for an OpenAI-compatible endpoint. Responses runs also accept `--service-tier`. Each run writes `scorecard.json` and `details.json` under `runs/<runId>/`. Use `--pricing` for models outside the bundled price table. The CLI flags partial cost if a response has usage but neither its resolved model nor the requested model has a pricing entry.

Track A contributes measured checker dimensions. Live tracks contribute observed milestones. Replay contributes usage, cost, and latency. A replay-only scorecard has a zero capability placeholder. The CLI's economic totals use offline provider responses. Live action telemetry is unavailable through the current Control Plane client, so action-based fields use zero placeholders.

## Mine and calibrate packs

```sh
node src/cli.ts mine-cases --pack-id minecraft-example --pack-kind expansion --sources "/path/to/llm-traces,/path/to/other/llm-traces" --out custom-packs/minecraft-example --count 60 --replay-length 35
node src/cli.ts verify-pack --packs minecraft-example --pack-dir custom-packs
node scripts/calibrate-discriminative.ts --scores scores-by-model.json --categories categories-by-case.json --count 60 --out selection.json
```

Pass trace roots containing individual call directories with `input.json` and `output.json`. Include `meta.json` timestamps to preserve chronological order. Mining writes to an empty output directory. It strips request metadata, preserves recorded tool schemas and recent decision context, and tags shortened frozen frames with `history-excerpt`. With `--include-base-scenarios`, it also writes the B1–B6 and C definitions. Calibration reads `{model: {caseId: score}}` data and optionally a `{caseId: category}` map. Cases need scores from every model to qualify.

Place expansion, regression, or private holdout packs in child directories of a directory supplied via `--pack-dir`. That directory supplements the bundled packs. Use `packId@version` to select a version explicitly and increment the version when pack contents change. Keep holdout packs outside the public repository.

The bundled pack draws 30 frozen cases and one replay slice from each of the November 27 Curio archive and the ChatGPT live trace directory. Each replay contains 30 recorded requests with epoch rotation and history compaction markers. The manifest SHA-256 covers the raw bytes of the track files.

## Live tracks

Use a dedicated Minecraft server and Control Plane with per-world memory. Provide snapshots and read-only probes for the scenario evidence. The pack contains the definitions, and the fixture supplies the world files and server lifecycle. Set `LUDENS_MINECRAFT_BENCHMARK_FIXTURE` to a local ESM module whose `createFixture(target)` returns the `MinecraftBenchmarkFixture` exported by the CLI. Its session template must select the requested model, and its `restoreSnapshot` callback receives the absolute snapshot path for the selected pack. Its `readState` callback supplies the evidence described in `src/minecraft-pack/scenarios.ts`. The optional `teardown` callback runs after each attempt.

Set `MINECRAFT_RCON_PASSWORD` or select an environment variable with `--minecraft-rcon-password-env`. Supply `--control-plane-url`, and use `--minecraft-host` and `--minecraft-port` for the RCON endpoint (default `127.0.0.1:25575`). Run `track-b` with `--repeats` to override the default of three independent attempts per scenario. Track C uses the seed and duration in the selected pack.
