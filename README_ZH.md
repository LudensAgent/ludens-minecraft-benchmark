# Ludens Minecraft Benchmark

<p>
  <img src="https://img.shields.io/badge/version-0.1.0-blue.svg" alt="Version 0.1.0">
  <img src="https://img.shields.io/badge/node-%3E%3D22.18-339933.svg" alt="Node 22.18+">
  <img src="https://img.shields.io/badge/typescript-5.9-3178C6.svg" alt="TypeScript 5.9">
  <img src="https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg" alt="Zero Runtime Dependencies">
  <img src="https://img.shields.io/badge/packs-2%20verified-62B47A.svg" alt="2 Verified Packs">
</p>

[English](README.md) | 简体中文

面向 **Ludens** 自主 Minecraft Agent 框架的独立、零运行时依赖 TypeScript 评测基准套件。用于在完全独立仓库内评估模型在冻结帧决策、多步工具链编排、错误恢复、Prompt 缓存经济性、响应延迟、保守度与致命风险校准，以及受控实机 Minecraft 场景中的综合表现，不侵入或修改 Ludens 主框架代码。

套件围绕**可插拔、SHA-256 验签的评测包（`BenchmarkPack`）**与轻量级游戏无关评测核心（`src/eval-core/`）构建。目标、方法与风险取舍完全留给模型自主决定；校验器仅检验契约合规性、可观察证据与有界推进，不硬编码固定玩法攻略。

**状态：v0.1.0 离线全验证 & 实机就绪。** Track A（`minecraft-base@1.0.0`、`minecraft-conservatism@1.0.0`）与 Track A Replay 已在真实 OpenAI Responses（Standard / Flex）与 DeepSeek API 上完成端到端实测验证；Track B（B1–B6 受控沙盒场景）与 Track C（60 分钟固定种子耐力赛）已完成实现并通过 Mock RCON / Control Plane 单测，实机运行需挂载独立隔离的 Minecraft 服务器与按世界隔离记忆的 Ludens Control Plane 配置。

## 参考实测结果

在 `reasoning_effort=low` 配置下，对 5 组模型运行 `minecraft-base@1.0.0`（60 条冻结帧 + 2×30 次串行回放）与 `minecraft-conservatism@1.0.0`（16 条保守度/风险校准用例）的参考对比：

![Ludens Minecraft Benchmark — 5 模型参考实测对比](docs/assets/benchmark-results-overview-zh.png)

## 核心特性

- **可插拔、带内容校验的评测包**（`src/eval-core/pack-loader.ts`、`packs/`）：自动发现内置包与外部目录（`--pack-dir`）中的 `base`、`expansion`、`regression`、`holdout` 评测包，严格校验 manifest 并按原始字节计算 `contentSha256`。
- **确定性 Track A 校验器**（`src/eval-core/checkers.ts`、`src/minecraft-pack/adapter-validator.ts`）：覆盖工具声明与参数 Schema（`valid-tool-call`）、Minecraft 适配器契约（`adapter-contract`）、多步序列 `$steps` 数据流（`sequence-dataflow`、`prefer-sequence`）、失败恢复反盲目重试（`no-blind-repeat`）、工作区锚点上限（`workspace-anchor-limit`）、证据诚实度（`evidence-honesty`）、防御优先级（`risk-priority`）、行动推进 vs. 犹豫瘫痪（`action-commitment`）与约束生命周期治理（`constraint-hygiene`）。
- **连续缓存与成本回放**（`src/eval-core/replay-runner.ts`、`src/eval-core/scorer.ts`）：按独立会话串行回放真实 Ludens 连续请求切片，精确度量稳态缓存命中率、每轮新增写缓存 Token、缓存悬崖（Cache Cliff）次数、P50/P90 延迟、小时成本（USD/h）与 **STEH**（每小时标准等价 Token 数）。
- **零依赖多 Provider 客户端**（`src/eval-core/provider-client.ts`）：原生支持 OpenAI Responses API（双显式 `prompt_cache_breakpoint`、`prompt_cache_key`、`service_tier: "flex"` 及 HTTP 400/429/503 自动回退与不支持模型记忆）及 OpenAI 兼容 Chat Completions（含 DeepSeek 思考模式尾部 `reasoning_content` 自动适配）。
- **受控实机沙盒与耐力赛执行器**（`src/eval-core/live-runner.ts`、`src/minecraft-pack/`）：内置纯 Node.js RCON 客户端（`rcon-client.ts`）、安全原子存档快照恢复（`world-snapshot.ts`）、只读世界/背包/容器状态探针（`state-probe.ts`）以及 B1–B6 与 Track C 场景定义（`scenarios.ts`）。
- **静态交互式排行榜报告**（`src/eval-core/report.ts`）：将多组运行目录汇总为单文件自包含 HTML 报告，支持按评测包筛选、综合排名、帕累托前沿散点图与多维指标对比。
- **日志挖掘与区分度校准**（`scripts/mine-frozen-cases.ts`、`scripts/calibrate-discriminative.ts`）：从真实 Ludens LLM 调用归档自动剥离运行时敏感标识并挖掘冻结用例/回放切片，并基于多模型得分筛选高区分度用例集。

## 评测轨道与内置包

| 轨道 | 度量目标 | 执行方式 | 运行依赖 |
| --- | --- | --- | --- |
| `track-a` | 工具契约、多步序列、失败恢复、风险响应、工作区管理、证据诚实度 | 并发冻结帧 | 模型 API |
| `track-a-replay` | 连续真实请求下的缓存命中率、缓存悬崖、P50/P90 延迟、STEH 与小时成本 | 逐切片串行 | 模型 API |
| `track-b` | 6 个受控场景（`B1`–`B6`）的客观里程碑达成度与多轮复测稳定性 | 隔离快照重置 | 独立 Minecraft 服务器 + Ludens Control Plane |
| `track-c` | 60 分钟固定种子生存局的长程里程碑推进、恢复能力与持续开销 | 连续实机运行 | 独立 Minecraft 服务器 + Ludens Control Plane |

| 内置评测包 | 类型 | 包含内容 | 评测重点 |
| --- | --- | --- | --- |
| `minecraft-base@1.0.0` | `base` | 60 条冻结帧（`A1`–`A6`）、2×30 连续回放切片、6 个沙盒场景（`B1`–`B6`）、1 个耐力赛配置（`C`） | 基础契约可靠性、序列编排、错误恢复、缓存经济性与实机里程碑 |
| `minecraft-conservatism@1.0.0` | `expansion` | 16 条冻结帧（`C1`–`C5`） | 正常遮挡下的挖掘推进、反微 Stage 早退、过期约束清理（`removeConstraintIds`）与真实致命危险的双向风险校准 |

## 运行要求

- **Node.js `>= 22.18.0`**（或 Node 24），直接使用原生 TypeScript 类型剥离与 `node:test`。
- **零运行时 npm 依赖。** 开发依赖（`typescript`、`@types/node`）仅在执行 `npm run typecheck` 时需要。
- 通过环境变量提供模型凭据（`OPENAI_API_KEY`、`DEEPSEEK_API_KEY`，或用 `--api-key-env` 自定义变量名）。
- 仅运行 `track-b` / `track-c` 时需要：开启 RCON 的隔离 Minecraft Java 服务器、配套世界快照以及按世界隔离记忆的 Ludens Control Plane 实例。

## 快速开始

### 查看并验签内置评测包

```bash
node src/cli.ts list-packs
node src/cli.ts verify-pack --packs minecraft-base,minecraft-conservatism
```

### 运行 Track A + Replay（离线评测）

OpenAI Responses API（以 `gpt-6.1-terra` Flex 档位为例）：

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

OpenAI 兼容 Chat Completions（以 `deepseek-flash` 为例）：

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

每次运行会在 `<out>/<runId>/` 下输出 `scorecard.json` 与 `details.json`。若模型不在内置 `pricing/pricing-table.json` 中，可通过 `--pricing` 传入自定义费率表。

### 单独运行保守度与风险校准扩展包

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

### 生成交互式 HTML 排行榜

```bash
node src/cli.ts report --runs runs/compare --out runs/compare/leaderboard.html
# 可选：按指定评测包版本过滤
node src/cli.ts report --runs runs/compare --pack minecraft-base@1.0.0 --out runs/compare/base-leaderboard.html
```

### 挖掘与校准自定义评测包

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

外部 `expansion`、`regression` 或私有 `holdout` 包可放置在任意目录并通过 `--pack-dir` 加载。私有防刷榜 holdout 包应保持在公开仓库之外；修改包内容后需递增语义版本号并重新生成 `contentSha256`。

## 实机轨道（Track B & Track C）

实机场景通过用户提供的本地 ESM Fixture 模块（环境变量 `LUDENS_MINECRAFT_BENCHMARK_FIXTURE`）连接隔离 Minecraft 服务器与 Control Plane：

- Fixture 导出 `createFixture(target)` 并返回 `MinecraftBenchmarkFixture`（包含 `playerName`、`session`、`restoreSnapshot`、`readState` 及可选 `teardown`）。
- 每次重复运行都会原子恢复该场景的确定性世界快照、通过 RCON 发送初始化指令、周期性轮询只读客观探针（`state-probe.ts`）、执行时间与调用次数预算上限，并在完成/超时/异常时完整清理。
- 超过时间或调用预算之后采样到的证据不计分。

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

## 评分模型与经济性指标

- **五维能力模型**：围绕 `taskCompletion`、`executionReliability`、`recoveryAntiLoop`、`epistemicDiscipline` 与 `responsiveness` 分别按评测包汇总，并给出总分 `compositeScore`（0–100）；每个包的独立得分保留在 `scores.byPack` 中。
- **缓存感知成本与 STEH**：按模型与服务档位（`standard` / `flex`，Flex 触发回退时自动按 Standard 计费）精确核算输入、缓存读、缓存写与输出 Token 费用；连续回放同时追踪稳态缓存命中中位数、缓存悬崖次数、估算小时费用（USD/h）及 **STEH**（每小时标准等价 Token 数）。
- **帕累托前沿**：排行榜自动标注质量、小时成本与延迟维度上的非支配模型，便于直接识别性价比退化（例如同模型 Standard 档位被 Flex 档位全面支配）。

## 项目结构

```text
ludens-minecraft-benchmark/
├── src/
│   ├── cli.ts                        # CLI 入口（list-packs / verify-pack / mine-cases / run / report）
│   ├── eval-core/
│   │   ├── types.ts                  # 评测包、执行器、校验器、用量与计分卡契约
│   │   ├── pack-loader.ts            # 评测包发现、Manifest 校验与 SHA-256 验签
│   │   ├── checkers.ts               # 游戏无关确定性校验器与 CheckerRegistry
│   │   ├── provider-client.ts        # Responses（双断点缓存 + Flex）与 Chat Completions 客户端
│   │   ├── frozen-runner.ts          # 有界并发 Track A 执行器
│   │   ├── replay-runner.ts          # 串行 Track A Replay 执行器与缓存悬崖统计
│   │   ├── live-runner.ts            # Track B/C 隔离执行、轮询预算控制与 Control Plane 客户端
│   │   ├── scorer.ts                 # 五维计分、分档计价、STEH 与帕累托支配计算
│   │   └── report.ts                 # 自包含 HTML 排行榜与图表生成器
│   └── minecraft-pack/
│       ├── adapter-validator.ts      # Minecraft 技能与 context__workspace 契约校验器
│       ├── rcon-client.ts            # 纯 Node 分片 RCON 客户端（支持超时与取消）
│       ├── world-snapshot.ts         # 安全原子快照恢复与初始化指令执行
│       ├── state-probe.ts            # 只读 SNBT/实体/背包/容器客观证据探针
│       └── scenarios.ts              # B1–B6 沙盒场景与 Track C 耐力赛定义
├── packs/
│   ├── minecraft-base/               # 基础包@1.0.0（60 冻结帧、2×30 回放、B1–B6、Track C）
│   └── minecraft-conservatism/       # 扩展包@1.0.0（16 条 C1–C5 保守度与风险校准用例）
├── pricing/
│   └── pricing-table.json            # 百万 Token 基准与 Flex 费率表
├── scripts/
│   ├── mine-frozen-cases.ts          # 真实调用日志挖掘脚本
│   ├── calibrate-discriminative.ts   # 跨模型高区分度用例筛选脚本
│   └── build-conservatism-pack.ts    # minecraft-conservatism@1.0.0 确定性生成脚本
├── docs/
│   ├── LUDENS_MINECRAFT_BENCHMARK_DESIGN.md
│   └── assets/
│       ├── benchmark-results-overview.png
│       └── benchmark-results-overview-zh.png
└── test/                             # 单元与端到端测试套件（node:test）
```

## 开发与测试

```bash
npm ci
npm run typecheck      # tsc --noEmit
npm test               # node --test "test/**/*.test.ts"
npm run test:coverage  # node --test --experimental-test-coverage "test/**/*.test.ts"
```

自动化测试覆盖评测包发现与哈希验签、全部确定性校验器、Provider 请求映射（双断点缓存、Flex 400/429/503 回退、DeepSeek 思考历史）、回放计价、帕累托评分、HTML 转义、Minecraft 适配器校验、分片 RCON 协议、快照路径安全校验、实机预算控制以及 Mock 端到端 CLI 执行。真实 Minecraft 服务器上的 Track B/C 运行不包含在 `npm test` 中。

## 设计文档

- [完整设计规范（v1.1）](docs/LUDENS_MINECRAFT_BENCHMARK_DESIGN.md) — 可插拔评测包架构、四轨评测方案、评分公式、STEH / 缓存悬崖定义与实机隔离规范。

## 已知限制

- **实机轨道依赖外部隔离环境**：`track-b` 与 `track-c` 已通过单元与 Mock 服务端测试，实机运行需另行准备世界快照、开启 RCON 的隔离 Minecraft 服务器以及按世界隔离记忆的 Ludens Control Plane 配置。
- **实机调用预算采用轮询检测**：实机执行器通过轮询 Control Plane 统计 Provider 调用次数，两次轮询之间在途调用可能略微超出预算上限；超出预算后采样到的任何证据均不计分。
- **离线运行不含动作遥测**：在仅执行离线轨道时，`usdPer100OkActions` 等动作级经济字段以 `0` 占位，需接入实机 Control Plane 动作遥测后生效。
- **并发冻结用例的缓存预热偏差**：Track A 并发请求可能命中同模型近期运行残留的服务端前缀缓存；跨模型对比稳态持续成本时，请以独立 session 串行回放的 `track-a-replay` 小时成本（`estimatedHourlyUsd`）为准。
- **价格表维护**：未收录在 `pricing/pricing-table.json` 中的模型会被标记为部分计价，需通过 `--pricing` 传入对应费率。
