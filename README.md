# Ludens Minecraft Benchmark

<p>
  <img src="https://img.shields.io/badge/version-0.1.0-blue.svg" alt="Version 0.1.0">
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-339933.svg" alt="Node 22.18+">
  <img src="https://img.shields.io/badge/typescript-5.9-3178C6.svg" alt="TypeScript 5.9">
  <img src="https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg" alt="Zero Runtime Dependencies">
  <img src="https://img.shields.io/badge/packs-2%20verified-62B47A.svg" alt="2 Verified Packs">
</p>

English | [简体中文](README_ZH.md)

A standalone, zero-runtime-dependency TypeScript benchmark suite for evaluating LLMs running inside the **Ludens** autonomous Minecraft agent framework. It measures frozen decision quality, multi-step tool sequencing, error recovery, prompt-cache economics, latency, conservatism vs. lethal-hazard calibration, and controlled live Minecraft execution—entirely in its own repository with no changes to Ludens core.

The benchmark is built around **pluggable, SHA-256-verified benchmark packs** (`BenchmarkPack`) and a lightweight, game-agnostic evaluation core (`src/eval-core/`). Models choose their own goals, methods, and risk trade-offs; checkers evaluate contracts, observable evidence, and bounded progress without scripting gameplay walkthroughs.

**Status: v0.1.0 offline-verified & live-ready.** Track A (`minecraft-base@1.0.0`, `minecraft-conservatism@1.0.0`) and Track A Replay are end-to-end verified against live OpenAI Responses (Standard & Flex) and DeepSeek APIs. Track B (B1–B6 controlled sandbox scenarios) and Track C (60-minute fixed-seed endurance) are implemented and unit-tested against mocked RCON/Control Plane fixtures; live server validation requires an isolated Minecraft server and a Ludens Control Plane profile with per-world memory.

## Reference results

Sample 5-model evaluation across `minecraft-base@1.0.0` (60 frozen decisions + 2×30 sequential replay calls) and `minecraft-conservatism@1.0.0` (16 risk-calibration cases) at `reasoning_effort=low`:

![Ludens Minecraft Benchmark — 5-Model Reference Results](docs/assets/benchmark-results-overview.png)

## Features

- **Pluggable, content-hashed benchmark packs** (`src/eval-core/pack-loader.ts`, `packs/`): discovers bundled and external (`--pack-dir`) packs (`base`, `expansion`, `regression`, `holdout`), enforces strict manifest validation, and verifies every track file's raw bytes against `contentSha256`.
- **Deterministic Track A checkers** (`src/eval-core/checkers.ts`, `src/minecraft-pack/adapter-validator.ts`): evaluates tool declarations and JSON schemas (`valid-tool-call`), Minecraft adapter contracts (`adapter-contract`), step dataflow DAGs (`sequence-dataflow`, `prefer-sequence`), failure adaptation (`no-blind-repeat`), workspace anchor bounds (`workspace-anchor-limit`), evidence discipline (`evidence-honesty`), defensive prioritization (`risk-priority`), productive progress vs. hesitation (`action-commitment`), and constraint lifecycle hygiene (`constraint-hygiene`).
- **Continuous cache & cost replay** (`src/eval-core/replay-runner.ts`, `src/eval-core/scorer.ts`): replays consecutive real-world Ludens request traces sequentially per session, measuring steady-state cache hit rate, cache-write tokens per turn, cache cliff counts, P50/P90 latency, hourly USD burn, and **STEH** (Standard-Token-Equivalent per Hour).
- **Zero-dependency multi-provider client** (`src/eval-core/provider-client.ts`): supports OpenAI Responses API (dual explicit `prompt_cache_breakpoint`, `prompt_cache_key`, `service_tier: "flex"` with automatic HTTP 400/429/503 fallback & unsupported-model memoization) and OpenAI-compatible Chat Completions (including DeepSeek thinking-mode trailing `reasoning_content` handling).
- **Controlled live sandbox & endurance runners** (`src/eval-core/live-runner.ts`, `src/minecraft-pack/`): pure-Node RCON client (`rcon-client.ts`), safe atomic snapshot reset (`world-snapshot.ts`), read-only world/inventory/storage probes (`state-probe.ts`), and B1–B6 + Track C scenario definitions (`scenarios.ts`).
- **Static interactive leaderboard reports** (`src/eval-core/report.ts`): compiles multiple run directories into a single self-contained HTML report with composite rankings, per-pack filtering, Pareto frontier plots, and multi-dimension comparisons.
- **Trace mining & discriminative calibration** (`scripts/mine-frozen-cases.ts`, `scripts/calibrate-discriminative.ts`): mines new frozen cases and sequential replay slices from recorded Ludens LLM traces while stripping runtime credentials/IDs and ranking high-signal cases.

## Evaluation tracks & bundled packs

| Track | Measures | Execution mode | Requires |
| --- | --- | --- | --- |
| `track-a` | Tool contracts, multi-step sequences, failure recovery, risk priority, workspace hygiene, evidence discipline | Concurrent frozen frames | Model API |
| `track-a-replay` | Prompt-cache hit rate, cache cliffs, latency (P50/P90), STEH, and hourly cost on consecutive calls | Sequential per slice | Model API |
| `track-b` | Objective milestone progression across six controlled scenarios (`B1`–`B6`) with multi-repeat stability | Isolated world resets | Dedicated Minecraft server + Ludens Control Plane |
| `track-c` | Long-horizon survival milestones, recovery, and sustained cost over a fixed-seed 60-minute session | Continuous live run | Dedicated Minecraft server + Ludens Control Plane |

| Bundled Pack | Kind | Contents | Focus |
| --- | --- | --- | --- |
| `minecraft-base@1.0.0` | `base` | 60 frozen (`A1`–`A6`), 2×30 replay slices, 6 sandbox (`B1`–`B6`), 1 endurance (`C`) | Core reliability, sequencing, recovery, cache economics, and live milestones |
| `minecraft-conservatism@1.0.0` | `expansion` | 16 frozen (`C1`–`C5`) | Action commitment under normal occlusion, anti-micro-stage churn, stale constraint retirement (`removeConstraintIds`), vs. genuine lethal-hazard caution |

## Requirements

- **Node.js `>= 22.18.0`** (or Node 24) with built-in TypeScript stripping and `node:test`.
- **Zero runtime npm dependencies.** Development dependencies (`typescript`, `@types/node`) are only required for `npm run typecheck`.
- Provider API credentials in environment variables (`OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, or custom `--api-key-env`).
- For `track-b` and `track-c` only: an isolated Minecraft Java server with RCON enabled, prepared world snapshots, and a Ludens Control Plane endpoint with per-world memory isolation.

## Quick start

### Inspect and verify bundled packs

```bash
node src/cli.ts list-packs
node src/cli.ts verify-pack --packs minecraft-base,minecraft-conservatism
```

### Run Track A + Replay (offline benchmark)

OpenAI Responses API (`gpt-6.1-terra` on Flex tier):

```bash
export OPENAI_API_KEY="sk-..."
node src/cli.ts run \
  --packs minecraft-base \
  --suite track-a,track-a-replay \
  --provider openai-official \
  --model gpt-6.1-terra \
  --service-tier flex \
  --reasoning-effort low \
  --concurrency 4 \
  --out runs/compare
```

OpenAI-compatible Chat Completions (`deepseek-flash`):

```bash
export DEEPSEEK_API_KEY="sk-..."
node src/cli.ts run \
  --packs minecraft-base \
  --suite track-a,track-a-replay \
  --provider deepseek-flash \
  --model deepseek-flash \
  --base-url https://api.deepseek.com/ \
  --reasoning-effort low \
  --concurrency 6 \
  --out runs/compare
```

Each run writes `scorecard.json` and `details.json` under `<out>/<runId>/`. Use `--pricing` to supply a custom pricing table for models outside `pricing/pricing-table.json`.

### Run the conservatism & risk-calibration expansion pack

```bash
node src/cli.ts run \
  --packs minecraft-conservatism \
  --suite track-a \
  --provider openai-official \
  --model gpt-6.1-terra \
  --service-tier flex \
  --reasoning-effort low \
  --out runs/conservatism
```

### Generate an interactive HTML leaderboard

```bash
node src/cli.ts report --runs runs/compare --out runs/compare/leaderboard.html
# Optional: filter to a specific pack version
node src/cli.ts report --runs runs/compare --pack minecraft-base@1.0.0 --out runs/compare/base-leaderboard.html
```

### Mine and calibrate custom packs

```bash
node src/cli.ts mine-cases \
  --pack-id minecraft-example \
  --pack-kind expansion \
  --sources "/path/to/llm-traces-a,/path/to/llm-traces-b" \
  --out custom-packs/minecraft-example \
  --count 60 \
  --replay-length 35

node src/cli.ts verify-pack --packs minecraft-example --pack-dir custom-packs

node scripts/calibrate-discriminative.ts \
  --scores scores-by-model.json \
  --categories categories-by-case.json \
  --count 60 \
  --out selection.json
```

Place external `expansion`, `regression`, or private `holdout` packs inside a directory passed via `--pack-dir`. Keep private holdout packs outside public repositories and increment the semver version whenever pack contents change.

## Live tracks (Track B & Track C)

Live scenarios run against an isolated Minecraft server and Control Plane via a user-supplied ESM fixture module (`LUDENS_MINECRAFT_BENCHMARK_FIXTURE`):

- The fixture exports `createFixture(target)` returning `MinecraftBenchmarkFixture` (`playerName`, `session`, `restoreSnapshot`, `readState`, and optional `teardown`).
- Every repeat restores the pack's deterministic world snapshot, executes deterministic setup commands via RCON, polls objective read-only probes (`state-probe.ts`), enforces wall-clock and provider-call budgets, and tears down cleanly on completion, timeout, or error.
- Evidence sampled after a detected time or call-budget overrun earns zero milestone points.

```bash
export MINECRAFT_RCON_PASSWORD="secret"
export LUDENS_MINECRAFT_BENCHMARK_FIXTURE="./path/to/live-fixture.mjs"

node src/cli.ts run \
  --packs minecraft-base \
  --suite track-b \
  --provider openai-official \
  --model gpt-6.1-terra \
  --service-tier flex \
  --control-plane-url http://127.0.0.1:7778 \
  --minecraft-host 127.0.0.1 \
  --minecraft-port 25575 \
  --repeats 3 \
  --out runs/live
```

## Scoring & economics

- **Five-dimension capability model**: `taskCompletion`, `executionReliability`, `recoveryAntiLoop`, `epistemicDiscipline`, and `responsiveness` are aggregated per pack and combined into `compositeScore` (0–100). Each pack's independent score is preserved in `scores.byPack`.
- **Cache-aware cost & STEH**: billable input, cache-read, cache-write, and output tokens are priced per model and service tier (`standard` / `flex`, with automatic standard-rate billing on Flex fallback). Replay slices track steady-state cache hit medians, cache cliff counts, estimated hourly USD burn, and **STEH** (Standard-Token-Equivalent per Hour).
- **Pareto dominance**: leaderboard reports highlight non-dominated models across quality, hourly cost, and latency so cost/performance regressions (such as Standard vs. Flex on the same model) are immediately visible.

## Project structure

```text
ludens-minecraft-benchmark/
├── src/
│   ├── cli.ts                        # CLI entrypoint (list-packs, verify-pack, mine-cases, run, report)
│   ├── eval-core/
│   │   ├── types.ts                  # Pack, runner, checker, usage, and scorecard contracts
│   │   ├── pack-loader.ts            # Pack discovery, manifest validation, and SHA-256 verification
│   │   ├── checkers.ts               # Game-agnostic deterministic checkers & CheckerRegistry
│   │   ├── provider-client.ts        # Responses (dual-breakpoint cache + Flex) & Chat Completions client
│   │   ├── frozen-runner.ts          # Bounded-concurrency Track A runner
│   │   ├── replay-runner.ts          # Sequential Track A Replay runner with cache/cliff tracking
│   │   ├── live-runner.ts            # Track B/C isolation, polling, budget enforcement, and Control Plane client
│   │   ├── scorer.ts                 # 5-dimension scoring, pricing, STEH, and Pareto dominance
│   │   └── report.ts                 # Self-contained HTML leaderboard & chart generator
│   └── minecraft-pack/
│       ├── adapter-validator.ts      # Minecraft skill & context__workspace contract validator
│       ├── rcon-client.ts            # Pure-Node framed RCON client with timeout & cancellation
│       ├── world-snapshot.ts         # Safe atomic snapshot restoration & setup commands
│       ├── state-probe.ts            # Read-only SNBT/entity/inventory/storage evidence probes
│       └── scenarios.ts              # B1–B6 sandbox scenarios & Track C endurance definitions
├── packs/
│   ├── minecraft-base/               # Base pack@1.0.0 (60 frozen, 2×30 replay, B1–B6, Track C)
│   └── minecraft-conservatism/       # Expansion pack@1.0.0 (16 C1–C5 conservatism & risk-calibration cases)
├── pricing/
│   └── pricing-table.json            # Per-1M-token standard & flex rates
├── scripts/
│   ├── mine-frozen-cases.ts          # Trace miner for building new frozen/replay packs
│   ├── calibrate-discriminative.ts   # Cross-model discriminative case selector
│   └── build-conservatism-pack.ts    # Deterministic generator for minecraft-conservatism@1.0.0
├── docs/
│   ├── LUDENS_MINECRAFT_BENCHMARK_DESIGN.md
│   └── assets/
│       ├── benchmark-results-overview.png
│       └── benchmark-results-overview-zh.png
└── test/                             # Unit & E2E tests (node:test, 70 tests)
```

## Development

```bash
npm ci
npm run typecheck      # tsc --noEmit
npm test               # node --test "test/**/*.test.ts"
npm run test:coverage  # node --test --experimental-test-coverage "test/**/*.test.ts"
```

Automated tests cover pack discovery/hashing, all deterministic checkers, provider request mapping (including dual-breakpoint prompt caching, Flex 400/429/503 fallback, and DeepSeek thinking history), replay pricing, Pareto scoring, HTML report escaping, Minecraft adapter validation, fragmented RCON framing, snapshot path safety, live runner budgets, and mocked end-to-end CLI execution. Live Track B/C execution against a real Minecraft server is not part of `npm test`.

## Documentation

- [Design specification (v1.1)](docs/LUDENS_MINECRAFT_BENCHMARK_DESIGN.md) — pluggable pack architecture, four evaluation tracks, scoring formulas, STEH/cache-cliff definitions, and live isolation rules.

## Known limitations

- **Live tracks require external infrastructure.** `track-b` and `track-c` are verified with unit and mocked-server tests; running them live requires prepared Minecraft world snapshots, an isolated server with RCON, and a Ludens Control Plane profile with per-world memory.
- **Polling-based call budgets in live tracks.** The live runner enforces provider-call budgets by polling the Control Plane, so in-flight calls may slightly exceed the cap between polls; evidence sampled after a detected overrun scores zero points.
- **Offline action telemetry placeholders.** Action-rate fields such as `usdPer100OkActions` remain `0` on offline-only runs until live action telemetry is wired through the Control Plane client.
- **Frozen-case cost sensitivity to warm caches.** Concurrent Track A frozen runs can partially hit provider-side prefix caches from recent runs of the same model; compare models' steady-state hourly cost using the sequential `track-a-replay` slice rates (`estimatedHourlyUsd`) rather than frozen-run totals.
- **Pricing table maintenance.** Models absent from `pricing/pricing-table.json` are flagged as partially priced unless a custom `--pricing` file is provided.
