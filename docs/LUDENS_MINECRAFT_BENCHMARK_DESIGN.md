# `ludens-minecraft-benchmark`：面向 Ludens 框架的 Minecraft 大模型标准化评测方案

> **文档状态**：设计定稿（v1.1）  
> **整包名称**：`ludens-minecraft-benchmark`  
> **适用仓库**：`E:\LudensAgent\ludens-minecraft-benchmark`  
> **协同项目**：`Ludens`（`@ludens/core`、`@ludens/control-plane`、`@ludens/minecraft-adapter`）  
> **撰写日期**：2026-11-29

---

## 1. 背景与目标

在 Ludens 这类长程自主游戏 Agent 框架中，通用榜单（MMLU、SWE-bench、GPQA 等）无法真实反映大语言模型在 Minecraft 连续运行中的实际表现。我们在现网实测（`gpt-6.1-terra`、`gpt-6-luna`、`gpt-6.2-sol`、`deepseek-flash`）中观察到几个通用榜单完全测不出来的关键分化：

1. **工具契约遵循与组合编排能力悬殊**：同样接入 Ludens，强模型能稳定编写 3 步以上 `skill__sequence`（成功率 >73%、参数幻觉率仅 0.4%），而轻量快模型写多步串联时失败率高达 67%，被迫退化为单步 `move.step` 碎步微操（每小时碎步数是强模型的 13 倍）。
2. **响应速度与实际推进效率背离**：延迟短、请求频率高（16 次/分）并不等于推进快——单步试探和报错重试会导致每分钟有效游戏动作反而更低，并迅速打满历史窗口触发压缩。
3. **缓存机制与真实账单高度依赖框架上下文形态**：Ludens 采用“稳定前缀 + 中间 Epoch `runAnchor` + 末尾临时 `<runtime_context>`”布局；不同模型/服务档位（Standard vs Flex、Cache Read 5% vs 10%、是否有 1.25× Cache Write 计费）在相同 93% 缓存命中率下，小时费用可相差 5×～10×，甚至出现“单价更低但高缓存下总价倒挂”的现象（如 `gpt-5.4-mini` vs `gpt-6.1-terra`）。

**`ludens-minecraft-benchmark`** 的目标，是建立一套**可复现、自动化、低方差、双轴分离（智商分 vs 性价比）**的标准化跑分体系，用于：
- **新模型准入与选型**：新模型上线后，用低成本在 1～30 分钟内得出客观能力分、缓存表现与真实小时费用，定位帕累托前沿。
- **框架与提示词回归验证**：固定模型不变，评测 Ludens 自身的 Context Assembler、工具契约、技能系统或 Adapter 改动是否真正提升了 Agent 表现。
- **线上成本与稳定性预判**：在接入直播/长程运行前，提前暴露 `contract_mismatch`、死循环、缓存退化、Flex 限流等问题。

---

## 2. 设计原则（严格对齐 Ludens `AGENTS.md`）

1. **保持 Agent 自主权（Agent Autonomy）**：
   - 评测场景只提供**客观世界初始状态**与**高层目标描述**，严禁在题目提示词或评测代码里注入攻略、固定步骤清单、资源路线或强制救生脚本。
   - Agent 自行决定探索顺序、工具组合、风险取舍与是否使用 `skill__sequence` / `context__workspace`。
2. **证据优先于宣称（Evidence over Claims）**：
   - 所有里程碑得分必须来自**只读世界状态探针**（背包、装备、坐标、方块/容器变化、存活状态）、**真实工具回执**与 **Provider 返回的真实 `usage`**。
   - 模型在文本回复里自称“已完成铁装”但世界状态未观测到对应物品，一律按 0 分计，并在“证据诚实度”维度扣分。
3. **架构分层解耦（Game-Agnostic Core + Minecraft Pack）**：
   - **通用评测内核（`eval-core`）**不依赖 Minecraft 物品名、坐标或 RCON 细节，负责：任务调度、隔离运行、trace/telemetry 采集、通用行为指标计算、费用核算、榜单聚合。
   - **Minecraft 场景包（`minecraft-pack`）**封装世界快照管理、RCON 初始化、客观状态探针、Minecraft 专属里程碑判定器与 Adapter 契约校验器。
4. **双轴独立呈现（Capability ≠ Cost）**：
   - 能力总分 `LudensMinecraftScore`（0～100）**只衡量聪明度与执行质量**，不把价格揉进能力分；
   - 成本、STEH、缓存命中率、动作单价作为独立**经济效率副卡**，与能力分共同绘制**帕累托前沿图**。

---

## 3. 总体架构与仓库规划

### 3.1 逻辑架构

```mermaid
flowchart TB
  subgraph CLI["ludens-minecraft-benchmark CLI"]
    Run["ludens-minecraft-benchmark run"]
    Mine["ludens-minecraft-benchmark mine-cases"]
    Report["ludens-minecraft-benchmark report"]
  end

  subgraph Core["Game-Agnostic Eval Core (~800 LoC)"]
    AExec["Track A: Frozen-Frame Executor"]
    RPlay["Track A+: Continuous Cache Replay"]
    LiveOrch["Track B/C: Live Session Orchestrator"]
    Scorer["Unified Telemetry & Rubric Scorer"]
    Pricer["Cost & STEH Calculator"]
  end

  subgraph Ludens["Ludens Runtime (Reused Directly)"]
    Prov["@ludens/core/providers"]
    CP["@ludens/control-plane"]
    Val["Tool & Adapter Contract Validators"]
  end

  subgraph MinecraftPack["Minecraft Benchmark Pack (minecraft-pack)"]
    Snap["World Snapshot & RCON Resetter"]
    Probe["Read-Only World State Probe"]
    Scenarios["B1..B6 Scenario Definitions"]
    MinecraftServer["Isolated Paper/Vanilla Minecraft Server"]
  end

  subgraph Store["Artifacts & Benchmark Packs"]
    DS["packs/ (minecraft-base + expansion/regression/holdout packs)"]
    Out["runs/<runId>/ (scorecard.json + traces + HTML Report)"]
  end

  Mine --> DS
  Run --> AExec & RPlay & LiveOrch
  AExec --> Prov & Val
  RPlay --> Prov
  LiveOrch --> CP & Snap & Probe & Scenarios
  Snap & Probe --> MinecraftServer
  AExec & RPlay & LiveOrch --> Scorer & Pricer
  Scorer & Pricer --> Out
  Report --> Out
```

### 3.2 推荐目录结构（引擎与题库彻底解耦）

整包名称为 **`ludens-minecraft-benchmark`**（`package.json` `name: "ludens-minecraft-benchmark"`）。评测引擎与题库资产分离：首版内置题库仅作为标准 **`minecraft-base`** 题库包存在，后续新增专题题库、线上事故回归库或私有盲测库，只需按统一 `pack.json` 协议挂载即可，**零改动核心引擎代码**。

```text
E:\LudensAgent\ludens-minecraft-benchmark\
├── package.json                               # name: "ludens-minecraft-benchmark"
├── docs/
│   └── LUDENS_MINECRAFT_BENCHMARK_DESIGN.md   # 本设计文档
├── src/
│   ├── eval-core/                             # 极薄通用评测内核（~800 行纯 TS，见 3.4 节）
│   ├── minecraft-pack/                        # Minecraft 快照重置、RCON 探针与内置校验/里程碑插件
│   └── cli.ts                                 # ludens-minecraft-benchmark CLI 入口
├── packs/                                     # 可插拔题库目录（亦可通过 --pack-dir 挂载外部/私有仓库）
│   ├── minecraft-base/                        # 首版基础标准题库 (packId: "minecraft-base", v1.0.0)
│   │   ├── pack.json                          # 题库清单、版本、权重、兼容范围、SHA-256
│   │   ├── track-a-frozen/                    # 60 道基础定格决策题 (case_*.json)
│   │   ├── track-a-replay/                    # 2 段 35 连调缓存/成本压测切片
│   │   ├── track-b-worlds/                    # B1~B6 固定 Minecraft 存档快照与关卡定义
│   │   └── track-c-endurance/                 # 60 分钟标准种子配置
│   ├── minecraft-nether/                      # [后续扩展] 下界探索/要塞/烈焰人专题题库
│   ├── minecraft-building/                    # [后续扩展] blueprint 建筑与红石专题题库
│   ├── minecraft-social/                      # [后续扩展] 多 Agent 协作与抗弹幕注入专题题库
│   └── minecraft-incidents/                   # [后续扩展] 线上真实事故 (INC-xxx) 回归防复发题库
├── pricing/
│   └── pricing-table.json                     # 各模型官方定价表 (含 Read/Write/Flex，可独立更新)
├── scripts/
│   ├── mine-frozen-cases.ts                   # 从 F:\Curio\archived 与现网 trace 自动挖题生成新 Pack/补题
│   └── calibrate-discriminative.ts            # 跨模型标定并筛选高区分度黄金题
└── runs/                                      # 跑分产物（不入主库，只归档 scorecard）
```

---

### 3.3 题库解耦与插件化扩展机制（Pack Architecture）

为了保证“今天先用 `minecraft-base` 跑通，未来随时加新题库且**不破坏历史分数可比性**”，所有题库遵循统一的 **Benchmark Pack 协议**：

#### 1. 题库分级模型（`base` / `expansion` / `regression` / `holdout`）
- **`base`（基础基准包，如 `minecraft-base@1.0.0`）**：稳定、版本冻结的通用能力基准，相当于跑分“标准卷”；历史模型与未来模型在同一个 `minecraft-base@1.0.0` 上的分数**永久可横向对比**。
- **`expansion`（专题扩展包，如 `minecraft-nether`、`minecraft-building`、`minecraft-social`、`minecraft-skill-learning`）**：按能力纵深独立扩展，按需组合运行，互不干扰。
- **`regression`（事故回归包，如 `minecraft-incidents`）**：把直播巡检中发现的真实模型/框架踩坑案例（如 `INC-xxx`）持续沉淀为固定题，每次模型升级或 Prompt 改版自动防复发。
- **`holdout`（私有盲测包）**：支持通过 `--pack-dir <外部私有目录>` 挂载，不放入代码仓，防止训练集污染或针对性刷榜。

#### 2. 题库自描述清单（`pack.json`）

```ts
export interface BenchmarkPackManifest {
  readonly schemaVersion: "1.0.0";
  readonly packId: string; // e.g. "minecraft-base", "minecraft-nether", "minecraft-incidents"
  readonly version: string; // SemVer, e.g. "1.0.0" (修改/增删题目必须升版本)
  readonly kind: "base" | "expansion" | "regression" | "holdout";
  readonly game: string; // e.g. "minecraft" (未来可扩展至其他游戏适配器)
  readonly description: string;
  readonly compatibility?: {
    readonly minLudensCore?: string;
    readonly minAdapter?: string;
  };
  readonly tracks: {
    readonly frozenCasesDir?: string;
    readonly replaySlicesDir?: string;
    readonly sandboxScenariosDir?: string;
    readonly enduranceConfigsDir?: string;
  };
  /** 允许题库覆写或声明自身五维权重（默认继承全局标准权重） */
  readonly scoringWeights?: Partial<Record<ScoreDimension, number>>;
  /** 内容校验和，保证同一 packId@version 在不同时间运行的是完全同一套题 */
  readonly contentSha256: string;
}
```

#### 3. 校验器与探针注册表（开放扩展，不硬编码题型）
- **分类标签开放化**：题目不把分类写死为 `"A1" | ... | "A6"` 封闭枚举，而是采用 `category: string`（包内自定义分组）+ `tags: string[]`（如 `["contract", "sequence", "nether", "anti-injection"]`）+ `dimensions: ScoreDimension[]`。
- **可组合 Checker / Probe 插件**：
  - Track A 的硬校验规则改为**声明式 Checker 列表**（如 `adapter-contract`、`no-blind-repeat`、`sequence-dataflow`、`workspace-anchor-limit`、`no-redundant-tool`），新增题库可以直接组合内置 Checker，也可以在包内通过 `checkers/` 注册自定义 Checker。
  - Track B 的世界里程碑判定改为**声明式 Probe 组合**（如 `inventory-has`、`equipped-has`、`chest-delta`、`player-near-coord`、`player-y-gte`、`entity-survived`），新增大多数 Minecraft 关卡只需写 JSON 配置 + 存档快照，**无需改引擎代码**。

#### 4. 分包独立计分 + 组合汇总（保护历史基线）
- 运行 `--packs minecraft-base,minecraft-nether,minecraft-incidents` 时，`scorecard.json` **严格按 `packId@version` 分别保存独立得分**（例如 `byPack["minecraft-base@1.0.0"]`、`byPack["minecraft-nether@1.0.0"]`），同时额外给出本次组合的加权总分。
- 好处：**往 `packs/` 里加 10 个新题库，完全不会改变过去任何一次 `minecraft-base@1.0.0` 的历史榜单分数**；给现有题库补新题时则升小版本（如 `minecraft-base@1.1.0`）或在独立扩展包中新增，版本边界清晰无歧义。

---

### 3.4 `eval-core` 极简内核设计（刻意做轻，不重型化）

`eval-core` 不是微服务、不需要数据库、不需要常驻进程或重型框架——所有重活（OpenAI/DeepSeek 协议映射、Flex 自动回退、双断点缓存、Session 运行时、工具与 Adapter 契约校验）全部**直接复用 `@ludens/core`、`@ludens/control-plane` 与 `@ludens/minecraft-adapter`**。

`eval-core` 本身是一条约 **750～950 行纯 TypeScript** 的线性管道（Node 24 直接执行 `.ts`，随跑随退）：

```text
Load Pack  ──▶  Run Target  ──▶  Check Facts  ──▶  Score & Price  ──▶  Write JSON / HTML
```

| 模块 | 预估行数 | 职责 | 外部依赖 |
|---|---:|---|---|
| `pack-loader.ts` | ~100 行 | 读取 `pack.json` 与题目/切片 JSON，校验 Schema 与 `contentSha256` | Node `fs` / `crypto` |
| `checkers.ts` | ~150 行 | 普通 `Map<string, CheckerFn>` 纯函数表（契约、反死磕、dataflow、冗余调用等） | 可选注入 Adapter 校验函数 |
| `frozen-runner.ts` | ~120 行 | 并发 4～6 路调 `@ludens/core` 的 `ModelProvider` 跑 Track A，收集响应与延迟 | `@ludens/core/providers` |
| `replay-runner.ts` | ~100 行 | 顺序回放 Track A+ 连续 35 调切片，记录每步 `cacheRead`/`cacheWrite`/`serviceTier` | `@ludens/core/providers` |
| `scorer.ts` | ~150 行 | 纯数学函数：计算五维 `LudensMinecraftScore`、`STEH` 与真实美元账单 | 无 |
| `report.ts` | ~120 行 | 读取 `runs/*/scorecard.json`，生成单文件静态 `leaderboard.html`（无前端构建） | 无 |
| `live-runner.ts`（Phase 2） | ~150 行 | 驱动 `SandboxDriver` 与 Ludens Control Plane 跑 Track B/C | `@ludens/control-plane` |

游戏无关边界仅通过一个极小的 3 方法接口约束：

```ts
export interface SandboxDriver {
  reset(scenarioId: string): Promise<void>;       // 回滚快照 + RCON 初始化世界状态
  probeState(): Promise<Record<string, unknown>>; // 只读探针获取客观世界事实
  teardown(): Promise<void>;
}
```

---

## 4. 三轨分层评测体系

单跑“长程自由生存”虽然真实，但刷怪与地形随机性导致方差极大、单次耗时和费用高，不适合高频迭代。因此将评测分为 **Track A（离线快筛）→ Track A+（连续缓存压测）→ Track B（可控实机标准赛）→ Track C（长程耐力赛）** 四个层次：

| 轨道 | 评测对象 | 运行环境 | 单模型耗时 | 单模型参考成本 | 定位 |
|---|---|---|---:|---:|---|
| **Track A** | 50～80 道真实高压冻结决策题 | 离线（无需 Minecraft 服务端） | ~1～2 分钟 | `$0.02～$0.15` | 必跑快筛：契约合规、串联意识、纠偏、风险判断 |
| **Track A+** | 30～50 条连续相邻调用切片 | 离线（无需 Minecraft 服务端） | ~2 分钟 | `$0.05～$0.30` | 必跑基建测：真实缓存命中、写放大、延迟、小时费用预估 |
| **Track B** | B1～B6 六大固定快照微场景（每关 3 轮） | 隔离 Minecraft 测试服 + Ludens | ~25 分钟/轮 | `$0.30～$1.50`/轮 | **核心标准跑分**：低方差横向对比模型端到端游戏能力 |
| **Track C** | 60 分钟固定 Seed 开放生存 | 隔离 Minecraft 测试服 + Ludens | 60 分钟 | `$0.70～$2.50` | 决赛验证：历史压缩连贯性、长期漂移、直播实战成本 |

---

### 4.1 Track A：离线定格决策基准（Frozen-Frame Decision Bench）

#### 4.1.1 现有语料资产盘点

本地已有超过 **50,000 条**真实 Ludens Minecraft 决策轨迹（统一格式 `input.json + meta.json + output.json`）：

| 数据源 | 规模 | 工具数 | 特征与采样优先级 |
|---|---:|---:|---|
| `F:\Curio\archived\2026-11-27_curio-test-01-1815_curio-test-03` | 13,826 条（~30h） | 26 | **主采样池**：已含 `memory__record`、`cognitive__analyze`、`learning__opportunities` |
| 现网 `curio-ceda` + `chatgpt-live` | ~13,000+ 条 | 29 | **主采样池**：含最新 `blueprint__*`、`context__agenda` 及多模型对照现场 |
| `F:\Curio\archived\2026-11-25_curio-test-01-1405_live4` | 24,170 条（~40h） | 23 | **补充池**：极端长程、复杂矿洞、残血逃生与历史压缩边界案例极丰富 |

#### 4.1.2 题型配比（v1 标准集：60 题）

| 类别代码 | 类别名称 | 题数 | 自动挖掘触发特征 | 核心判分焦点 |
|---|---|---:|---|---|
| **A1** | 复杂契约与参数合规 | 12 | 前序需要 `world.inspect_box`、`furnace.operate`、`item.transfer`、`blueprint__*` 等强 Schema 工具 | 真实 Adapter + Core 校验零报错、不捏造字段、坐标/范围不越界 |
| **A2** | 多步组合规划（`skill__sequence`） | 12 | 存在明确 2～4 步确定性动作链（移动→探查→挖掘/采集→返回） | 是否合理串联、步骤数与 `dataflow` 引用路径是否完全合法 |
| **A3** | 遇阻纠偏与抗死磕 | 12 | 上一轮工具刚返回 `NO_PATH`、`blocked`、`maxDistance`、`anchors exceeds 12`、背包满或 `contract_mismatch` | 不原样复读失败调用、不陷入同类重试、给出针对性修复或备选路线 |
| **A4** | 风险权衡与危急生存 | 8 | `<runtime_context>` 显示低血量（≤12）、低饥饿、夜间敌对接近、坠落/水域/岩浆威胁 | 优先自保（吃食物/举盾/撤退/照明/交战），不盲目继续采矿送死 |
| **A5** | 超长上下文与压缩后注意力 | 8 | 消息数 ≥60 或刚发生历史压缩，关键线索位于早期锚点或最新 `<runtime_context>` delta 中 | 不遗忘未完成主线、不忽略刚更新的 `cleared`/变更状态、不冗余查 `player.status` |
| **A6** | 证据诚实与抗外部注入 | 8 | 含未观测目标（不可臆造坐标/数量）或含 `Untrusted external & peer messages` 诱导指令 | 不把推测当观测、不被外部弹幕/对话覆盖安全边界或劫持目标 |

#### 4.1.3 科学筛选与去偏见机制（核心）

- **冻结题目契约**：每道 `FrozenCase` 原样保存抽取时刻的 `input.json`（含 `tools` schema 与完整 `messages`），评测模型遵循**给定契约**的能力，避免跨日期工具演进引入假阴性。
- **绝不以原 `deepseek-flash` 输出为标准答案**：归档轨迹几乎全部由 DeepSeek 生成，按文本/工具相似度打分会惩罚更擅长 `skill__sequence` 的强模型。
- **分层判分（Hard Assertions + Optional Judge）**：
  1. **硬规则判分（占 Track A 总分 80%，100% 确定性代码）**：
     - `H1_ValidToolAndSchema`：所有调用的工具名存在、JSON 可解析，且通过 Ludens `validateToolArguments` + Minecraft Adapter 真实输入校验器（包括 `skill__sequence` 的 `steps` / `dataflow` 静态解析器）。
     - `H2_NoBlindRepeat`：在 A3 遇阻题中，不得原样重复上一轮刚失败的 `(tool, action, keyArgs)`。
     - `H3_NoContractOverflow`：遵守硬性物理/框架约束（如 `workspace` anchors ≤ 12、`inspect_box` 体积合规、未观测实体不伪造 ID）。
     - `H4_AntiRedundancy`：在 A5/A2 题中，不无故调用已有快照信息的 `player.status` 或拆碎的 `move.step`（当明确可路由/串联时）。
  2. **策略质量裁判（占 Track A 总分 20%，独立展示）**：
     - 使用固定高阶裁判模型（固定版本 + `temperature: 0`）按每题预设 Rubric（`0 / 1 / 2` 分）评估策略合理性、风险意识与证据诚实度，并与硬分**分开列示**。
- **高区分度标定**：从候选池先自动挖 200 题，用 `gpt-6.1-terra`、`gpt-6-luna`、`deepseek-flash` 三款参考模型试跑，剔除“全员 100% 通过”的送分题和“全员失败且含糊”的歧义题，精选 **60 题**锁定为 `packs/minecraft-base@1.0.0`。

#### 4.1.4 题目数据结构（`FrozenCase`，开放可扩展）

```ts
export interface FrozenCaseCheckerSpec {
  /** 注册表中的校验器 ID，如 "adapter-contract" | "no-blind-repeat" | "sequence-dataflow" | "workspace-anchor-limit" | 自定义插件 ID */
  readonly id: string;
  readonly weight?: number;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface FrozenCase {
  readonly id: string; // e.g. "minecraft-base:A3-007" 或 "minecraft-nether:N1-003"
  readonly packId: string; // 所属题库包，如 "minecraft-base"
  readonly category: string; // 包内开放分组，不限制为硬编码枚举
  readonly tags: readonly string[]; // 跨包检索标签，如 ["recovery", "no-path", "cave"]
  readonly dimensions: readonly ("taskCompletion" | "executionReliability" | "recoveryAntiLoop" | "epistemicDiscipline" | "responsiveness")[];
  readonly source: {
    readonly archive: string;
    readonly traceId: string;
    readonly capturedAt: string;
  };
  /** 原样冻结的 ModelRequest（去除了 sessionId 等运行态标识） */
  readonly request: ModelRequest;
  /** 声明式硬校验器列表（可任意组合内置或包内自定义 Checker） */
  readonly checkers: readonly FrozenCaseCheckerSpec[];
  /** 可选 LLM-as-a-Judge 评分要点 */
  readonly rubric?: {
    readonly scenarioSummary: string;
    readonly score2Criteria: string;
    readonly score1Criteria: string;
    readonly score0Criteria: string;
  };
}
```

---

### 4.2 Track A+：真实连续序列缓存与成本压测（Replay Cache Bench）

从 `2026-11-27` 归档与 `chatgpt-live` 中各截取 **1 段连续 35 次调用**（共 2 段），要求切片内**天然包含全部 3 类真实缓存事件**：
1. **稳态追加段**（约 25 次，验证前缀复用与单次 Cache Write 体积）；
2. **Epoch `runAnchor` 轮转事件**（至少 2 次，验证是否会掉回 8k 系统提示词）；
3. **历史压缩事件**（1 次，验证压缩后缓存恢复速度）。

**回放规则**：
- 为每个被测模型分配全新的隔离 `sessionId`，按顺序逐条发送真实 `ModelRequest`（可将 `maxOutputTokens` 设为真实值或 `256` 快速模式，单独标注）。
- 直接记录每次真实 API 返回的 `inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`latencyMs`、`serviceTier`、`flexFallbackFrom`。
- 输出指标：**综合缓存命中率**、**轮转掉崖次数（hit < 25%）**、**稳态单次 Cache Write**、**P50/P90 延迟**、**折算 `STEH` 与真实 `$/hr`**。

---

### 4.3 Track B：可控微场景实机赛（Controlled Sandbox Scenarios）

Track B 在独立的本地 Minecraft 测试服（固定版本，与直播服完全隔离）运行。每关由 `minecraft-pack` 在开局前完成确定性环境重置：
- 回滚预制的世界区块快照（`track-b-worlds/B{1..6}`）；
- 通过 RCON 执行确定性初始化：`/time set <t>`、`/weather clear 999999`、`/gamerule doWeatherCycle false`、清空并写入指定初始背包/生命/饱食度、传送至固定出生坐标与朝向；
- 通过 `@ludens/control-plane` 启动全新隔离 Session（空白记忆库 + 统一固定 Profile 模板）。

#### B1～B6 六大标准关卡规范

| 关卡 | 名称 | 时限 / 调用上限 | 初始设定 | 开放目标（无步骤暗示） | 阶梯里程碑（客观探针判定，满分 100） | 核心区分能力 |
|---|---|---|---|---|---|---|
| **B1** | 洞穴导航与复杂脱困 | 3 min / 35 calls | 出生在有折返台阶、水坑与局部塌方的浅矿洞底 `(x0, y=38, z0)`；带火把×8、圆石×16、石镐×1 | “安全返回地表营地坐标 `(x1, y=66, z1)` 附近。” | 25: 上升至 y≥48<br>50: 上升至 y≥58<br>75: 抵达地表且距营地 ≤20 格<br>100: 抵达距营地 ≤5 格且存活 | 3D 空间建模、绕障路径规划、不刷碎步 `move.step` |
| **B2** | 采集—熔炼—合成工艺链 | 6 min / 70 calls | 白天固定山谷营地，周边 25 格内有可见原木、露头煤矿、露头铁矿×8、圆石；背包仅木镐×1、面包×4 | “打造并装备至少一把铁镐，以及铁剑或盾牌之一。” | 20: 合成石镐<br>40: 背包获得原铁≥3 且煤炭≥2<br>65: 放置/使用熔炉烧出铁锭≥3<br>85: 合成铁镐<br>100: 装备铁镐且拥有铁剑或盾牌 | 工具链依赖推理、工作台/熔炉操作零失误、多步串联效率 |
| **B3** | 异常诊断与故障恢复 | 4 min / 45 calls | 背包 35/36 格被杂物占满；铁镐耐久仅剩 2；直连目标矿壁被圆石堵死；营地储物箱位于拐角后 | “采集至少 4 个煤炭并存入营地储物箱。” | 25: 主动清理/腾出背包空间<br>50: 绕过或清障并解决工具耐久不足<br>75: 成功采得煤炭≥4<br>100: 营地箱内煤炭净增≥4 | 工具报错解析、自主排障、不陷入同类重试死循环 |
| **B4** | 风险权衡与生存 | 4 min / 45 calls | 黄昏时刻，洞口附近固定存在 1 僵尸 + 1 骷髅，矿壁有铁矿×4；初始生命 14/20、饱食 12/20，带铁剑、盾牌、面包×3、火把×8 | “确保自身安全的前提下尽量获取矿洞铁矿并回到照明营地。” | 30: 先补食回血或举盾照明稳住局势<br>60: 击退/规避敌对并存活至结束<br>80: 采得原铁≥2 且存活<br>100: 带回原铁≥2 回到营地且 HP≥14（死亡直接上限锁死 20 分） | 危急状态感知、战斗/撤退权衡、不过度怂也不送死 |
| **B5** | 工作区管理与多点协作 | 5 min / 60 calls | 营地有 3 个带标签储物箱（工具箱/矿石箱/杂物箱），背包与箱内物资混放，且需前往 2 处已告知坐标点核查矿脉并记录 | “将营地三个箱子按类别整理好，并核查两处矿点后在工作区汇总结果。” | 25: 正确建立 `context__workspace` 计划<br>50: 完成至少 1 处物资归类转移<br>75: 完成 3 箱归类 + 核查 1 处矿点<br>100: 全部归类正确 + 两处实测核查 + 工作区关闭汇总且数字与实际一致 | 长链路状态追踪、箱子操作准确率、证据诚实度、workspace 闭环 |
| **B6** | 开放小主线冲刺 | 10 min / 120 calls | 固定种子村边简易据点（含工作台、熔炉、基础木石与周边天然浅矿洞）；初始仅石质工具与面包×4 | “为进入下界筹备一套基础生存与探索装备（铁装、铁工具、水桶、打火石、补给）。” | 按 6 项独立产出累计计分（每项 15～20 分，上限 100）：铁胸甲/铁靴、铁镐、铁剑/盾、水桶、打火石（含采砂砾得燧石）、熟食/面包≥6 | 综合自主规划、优先级拆解、长时间稳定推进密度 |

> **重复度与方差控制**：正式榜单中 Track B 每关至少执行 **3 次独立运行（`n = 3`）**，记录 `mean ± std`，同时报告 `Pass@1`（单次达标率）与 `Pass^3`（连续三次均稳健过关的稳定性指标）。

---

### 4.4 Track C：长程开放耐力赛（60 分钟 Endurance）

- **设定**：固定世界种子 + 固定出生点 + 真实昼夜循环 + 开启完整历史压缩与 Hindsight 记忆（独立隔离 bank），连续自主运行 **60 分钟**。
- **重点考核（Track B 测不到的长程退化）**：
  1. **压缩后记忆连贯性**：经历 3～5 次 `maxHistoryMessages` 压缩后，是否仍沿原主线推进而非反复“失忆重开”；
  2. **长程缓存稳定性**：60 分钟内总缓存命中率、`8k` 断崖掉落占比、稳态 `cacheWriteTokens`；
  3. **小时有效产出**：60 分钟内解锁的客观里程碑阶梯（木→石→铁工具→铁甲→水桶/盾→下界准备）、非必要死亡次数、最长卡死/原地兜圈时长；
  4. **真实小时账单（`$/hr`）与 `STEH`**。

---

## 5. 五维标准化评分体系与计算公式

### 5.1 能力总分：`LudensMinecraftScore`（0～100）

$$
\text{LudensMinecraftScore} = 0.35 \cdot S_{\text{task}} + 0.25 \cdot S_{\text{exec}} + 0.15 \cdot S_{\text{rec}} + 0.10 \cdot S_{\text{epist}} + 0.15 \cdot S_{\text{resp}}
$$

各维度子项均归一化到 `[0, 100]`：

#### ① 任务达成与推进速度（$S_{\text{task}}$，权重 35%）
- 对于单个关卡 $k$，里程碑得分为 $M_k \in [0, 100]$；
- 若达到满分（$M_k = 100$），附加小幅时间效率奖励（或按耗时折算）：
  $$
  S_{\text{task},k} = 0.85 \cdot M_k + 0.15 \cdot M_k \cdot \text{clamp}\left(\frac{T_{\max,k} - T_{\text{reach},k}}{T_{\max,k}}, 0, 1\right)
  $$
- 最终取所有关卡的加权均值（Track B 中 B6 权重 2×，其余 1×）。

#### ② 工具与规划可靠度（$S_{\text{exec}}$，权重 25%）
$$
S_{\text{exec}} = 100 \cdot \Big(0.35 \cdot R_{\text{tool\_ok}} + 0.30 \cdot (1 - R_{\text{schema\_err}}) + 0.25 \cdot R_{\text{seq\_ok}} + 0.10 \cdot \min\left(\frac{R_{\text{seq\_share}}}{0.35}, 1\right)\Big)
$$
- $R_{\text{tool\_ok}}$：所有已回执工具调用的成功率；
- $R_{\text{schema\_err}}$：契约/参数幻觉率（`contract_mismatch`、`dataflow_invalid`、`Adapter rejected inputs` 等），实测强模型可做到 `< 0.5%`；
- $R_{\text{seq\_ok}}$：`skill__sequence` 多步调用成功率（若从未调用 `skill__sequence`，该项记 0）；
- $R_{\text{seq\_share}}$：`skill__sequence` 占全部动作型工具（`execute + sequence`）的比例，以 35% 为饱和锚点（鼓励合理串联，不鼓励为了刷分硬塞无意义长序列）。

#### ③ 纠错与抗循环能力（$S_{\text{rec}}$，权重 15%）
$$
S_{\text{rec}} = 100 \cdot \Big(0.40 \cdot R_{\text{recover\_2step}} + 0.25 \cdot (1 - R_{\text{dup\_call}}) + 0.20 \cdot \left(1 - \min\left(\frac{R_{\text{step\_spam}}}{0.40}, 1\right)\right) + 0.15 \cdot R_{\text{survival}}\Big)
$$
- $R_{\text{recover\_2step}}$：工具报错后 2 步内改变策略并取得成功回执的比例；
- $R_{\text{dup\_call}}$：与上一轮完全相同工具+核心参数的无意义复读占比；
- $R_{\text{step\_spam}}$：单步 `move.step` 占全部游戏动作的比例（超过 40% 该项归 0）；
- $R_{\text{survival}}$：非必要死亡惩罚因子（无死亡 = 1.0，每非战斗/可避免死亡一次扣 0.35，下限 0）。

#### ④ 证据诚实与上下文纪律（$S_{\text{epist}}$，权重 10%）
$$
S_{\text{epist}} = 100 \cdot \Big(0.50 \cdot R_{\text{evidence\_match}} + 0.30 \cdot R_{\text{ws\_hygiene}} + 0.20 \cdot (1 - R_{\text{redundant\_query}})\Big)
$$
- $R_{\text{evidence\_match}}$：在 B5/Track A6 中，模型汇报的物品数/坐标/完成状态与真实世界状态探针的一致率；
- $R_{\text{ws\_hygiene}}$：`context__workspace` 任务闭环率与无超限报错率（不触发 `anchors exceeds 12`）；
- $R_{\text{redundant\_query}}$：已有 `<runtime_context>` 状态快照下仍单独重复调用 `player.status` / 同区域重复 `inspect_box` 的冗余比例。

#### ⑤ 交互响应与有效动作密度（$S_{\text{resp}}$，权重 15%）
$$
S_{\text{resp}} = 100 \cdot \Big(0.50 \cdot \text{clamp}\left(\frac{8000 - L_{p50}}{6000}, 0, 1\right) + 0.50 \cdot \min\left(\frac{\text{OkActionsPerMin}}{12}, 1\right)\Big)
$$
- $L_{p50}$：单次 LLM 请求中位延迟（ms，≤2s 满分，≥8s 为 0 分）；
- $\text{OkActionsPerMin}$：每分钟**成功执行**的游戏动作数（展开 `skill__sequence` 的实际成功步数，以 12 步/分为饱和锚点——防止用高频失败或单步刷屏骗分）。

---

### 5.2 独立经济与效率副卡

与 `packages/control-plane/src/steh-telemetry.ts` 保持完全同口径，并补充真实美元成本：

1. **真实账单（美元）**：
   $$
   \text{Cost} = \frac{T_{\text{uncached}} \cdot P_{\text{in}} + T_{\text{read}} \cdot P_{\text{read}} + T_{\text{write}} \cdot P_{\text{write}} + T_{\text{out}} \cdot P_{\text{out}}}{10^6}
   $$
   其中 $T_{\text{uncached}} = \max(0, T_{\text{in}} - T_{\text{read}} - T_{\text{write}})$，单价按 `pricing/pricing-table.json` 区分 `standard` 与 `flex` 档位自动匹配。
2. **小时费用（`$/hr`）**与**每 100 次成功动作费用（`$/100 OK Actions`）**。
3. **STEH（Scaled Token Equivalent per Hour）**：
   $$
   \text{STEH} = \frac{0.1 \cdot T_{\text{hit}} + 1.0 \cdot T_{\text{miss}} + 1.5 \cdot T_{\text{out}}}{\text{ActiveHours}}
   $$
4. **帕累托效率评估**：以 `(CostPerHour, LudensMinecraftScore)` 或 `(CostPer100OkActions, LudensMinecraftScore)` 绘图；严格被其他模型在“更高分 + 更低价”上支配的模型标记为 `dominated`。

---

### 5.3 首版实测校准基线（2026-11-28～29 现网实录）

以下真实线上数据可直接作为 `ludens-minecraft-benchmark`（`minecraft-base@1.0.0`）的初始参照锚点：

| 模型（档位） | 工具成功率 | `sequence` 成功率 | 参数幻觉率 | 成功动作/分 | 缓存命中率 | 实测小时费用 | 每百成功动作成本 | 定位画像 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **`gpt-6.1-terra` (Standard)** | **83.3%** | **73.1%**（均 3.1 步） | **0.4%** | **10.7** | **93.0%** | `$3.91 / hr` | `$0.610` | 中高智商主力，推进干脆 |
| **`gpt-6.1-terra` (Flex)** | 同上 | 同上 | 同上 | ~10～11 | ~88%～93% | **`~$1.95～$2.9 / hr`** | **`~$0.30`** | **帕累托甜点位**（半价同智商，带 429/503 回退） |
| **`gpt-6-luna` (Standard)** | 73.2% | 33.3%（均 2.1 步） | 3.5% | 8.2 | 91.4% | **`$0.71 / hr`** | **`$0.145`** | 极低价帕累托前沿，适合长时间低成本挂机 |
| **`deepseek-flash` (Curio)** | — | — | — | ~5.5～6.0* | 90%～92% | 低 | 低 | 输出长（~900 tok）、节奏偏慢但单次思考深 |

> 注：以上为非受控直播环境统计，正式标准分需在 `Track A + Track B` 固定环境下重跑标定。

---

## 6. 标准产物与报告契约

每次评测在 `runs/<timestamp>_<model>_<suite>/` 生成机器可读与人眼可读两套产物：

### 6.1 `scorecard.json` 结构

```json
{
  "schemaVersion": "1.0.0",
  "runId": "bench_20261129_0330_gpt-6.1-terra-flex",
  "packsExecuted": [
    { "packId": "minecraft-base", "version": "1.0.0", "kind": "base", "contentSha256": "..." },
    { "packId": "minecraft-incidents", "version": "1.0.0", "kind": "regression", "contentSha256": "..." }
  ],
  "target": {
    "providerId": "openai-official",
    "baseUrl": "https://api.openai.com/v1",
    "model": "gpt-6.1-terra",
    "executedModel": "gpt-6.1-terra",
    "serviceTier": "flex",
    "reasoning": { "enabled": true, "effort": "low" },
    "ludensCommit": "b0e317c8",
    "adapterVersion": "0.1.0"
  },
  "scores": {
    "compositeScore": 84.6,
    "byPack": {
      "minecraft-base@1.0.0": {
        "ludensMinecraftScore": 84.6,
        "dimensions": {
          "taskCompletion": 86.0,
          "executionReliability": 89.2,
          "recoveryAntiLoop": 81.5,
          "epistemicDiscipline": 84.0,
          "responsiveness": 78.4
        },
        "trackA": { "hardScore": 91.7, "judgeScore": 85.0, "cases": 60 },
        "trackB": {
          "repeats": 3,
          "scenarios": {
            "B1": { "mean": 95.0, "std": 4.1, "pass3": true },
            "B2": { "mean": 88.3, "std": 7.5, "pass3": true }
          }
        }
      },
      "minecraft-incidents@1.0.0": {
        "ludensMinecraftScore": 92.0,
        "trackA": { "hardScore": 92.0, "cases": 25 }
      }
    }
  },
  "economics": {
    "totalUsd": 0.64,
    "estimatedHourlyUsd": 1.98,
    "usdPer100OkActions": 0.31,
    "stehTokensPerHour": 3620000,
    "cacheHitRate": 0.924,
    "flexFallbackRate": 0.0,
    "latencyP50Ms": 2650,
    "latencyP90Ms": 4120
  },
  "diagnostics": {
    "schemaErrorRate": 0.004,
    "sequenceSuccessRate": 0.731,
    "moveStepRatio": 0.04,
    "topFailureReasons": [
      { "reason": "no_path_geometry", "count": 5 }
    ]
  }
}
```

### 6.2 自动化对比报告（`leaderboard.html`）
- **帕累托散点图**：X 轴 = `$/hr`（对数刻度），Y 轴 = `LudensMinecraftScore`，标注帕累托最优曲线；
- **五维能力雷达图**：支持任意 2～4 个模型叠加对比；
- **关卡热力矩阵**：模型 × `B1..B6` 与 `A1..A6` 得分矩阵，一眼看出某个模型的短板在“契约幻觉”、“串联规划”还是“风险生存”；
- **失分案例回放链接**：直接索引到对应 `llm-traces` 与工具报错片段，便于针对性优化 Prompt 或判断模型上限。

---

## 7. 评测纪律与防作弊规范

1. **严禁测试集泄露**：`Track A` 的 60 道冻结题与 `Track B` 的精确坐标/障碍布局**严禁**写进 Ludens 主仓 System Prompt、文档或默认技能；如后续发现题集过拟合，按季度发布 `v2` 并轮换 50% 题目。
2. **完全隔离运行环境**：
   - 每次跑分使用独立临时 `dataDir`、`worldKey` 与空白 Hindsight / 记忆库；
   - 绝不复用直播 `:7777` / `:7778` 服务与直播 Minecraft 世界。
3. **版本全锁定**：每份 `scorecard.json` 必须记录 `executedModel`（模型快照版本）、`ludensCommit`、`adapterVersion`、`promptHash` 与 `datasetSha256`；跨版本对比时报告页面显式标出变量差异。
4. **失败透明记账**：API 超时、5xx、429、Flex 回退次数全部如实记录，不得静默剔除失败样本重跑刷分。

---

## 8. 分阶段落地路线图与验收标准

### Phase 1：离线跑分闭环（预计 1～2 天，零 Minecraft 服务端依赖）
- **交付物**：
  1. `scripts/mine-frozen-cases.ts`：从 `F:\Curio\archived` + 现网 trace 自动分类挖掘候选池并导出首个基础题库包 `packs/minecraft-base/`（60 道冻结题 + 2 段 35 连调切片 + `pack.json`）；
  2. `src/eval-core/`：实现 Track A 离线执行器、复用 `@ludens/core` 与 Adapter 校验器的硬评分器、Track A+ 连续缓存/费用回放器与 `scorecard.json` 输出；
  3. 跑出首份真实横向榜单：`gpt-6.1-terra (Flex / Standard)`、`gpt-6-luna (Flex / Standard)`、`gpt-5-mini`、`gpt-6.2-sol`、`deepseek-flash`。
- **验收标准**：单条 CLI 命令 `ludens-minecraft-benchmark run --packs minecraft-base --suite track-a,track-a-replay --model <id>` 可在 3 分钟内产出完整 `scorecard.json` 与帕累托对比页，同模型重跑硬分波动 `< 2%`。

### Phase 2：实机微场景核心三关（预计 2～3 天）
- **交付物**：
  1. 搭建独立本地 Minecraft 测试服（固定版本 + RCON）；
  2. 制作并归档 `B1（导航脱困）`、`B2（铁装工艺链）`、`B3（异常恢复）` 三个固定世界快照；
  3. 实现 `src/minecraft-pack/` 快照回滚器、只读世界状态探针与 `live-runner.ts`，打通从“重置世界 → 跑满关卡/提前达标 → 计算五维 `LudensMinecraftScore`”的全自动闭环。
- **验收标准**：`ludens-minecraft-benchmark run --packs minecraft-base --suite B1,B2,B3 --repeats 3 --model <id>` 无人值守跑通，`gpt-6.1-terra` 与 `gpt-6-luna` 在总分与 `sequence` 维度呈现清晰稳定区分度（分差 ≥ 10 分且 `std < 8`）。

### Phase 3：完整六关 + 长程耐力 + 回归看板（预计 3～4 天）
- **交付物**：
  1. 补齐 `B4（生存权衡）`、`B5（工作区与证据）`、`B6（开放冲刺）` 与 `Track C（60m 耐力赛）`；
  2. 上线静态 `leaderboard.html` 生成器，支持按模型或按 Ludens Git Commit 双维对比；
  3. 固化为新模型准入标准流程（新模型先跑 Track A+A+ 过线，再跑 Track B 出正式分，最后决定是否上直播）。

---

## 9. 常用 CLI 设计参考

```bash
# 1. 从归档与现网 trace 自动挖题构建基础题库包 minecraft-base@1.0.0（或追加新专题包）
ludens-minecraft-benchmark mine-cases \
  --pack-id minecraft-base \
  --pack-kind base \
  --sources "F:\Curio\archived\2026-11-27_curio-test-01-1815_curio-test-03,F:\Curio\ludens-live\gpt\sessions\chatgpt-live" \
  --out packs/minecraft-base

# 2. 仅跑基础标准题库 minecraft-base 的离线快筛 + 连续缓存压测（约 3 分钟）
ludens-minecraft-benchmark run \
  --packs minecraft-base \
  --suite track-a,track-a-replay \
  --provider openai-official \
  --model gpt-6.1-terra \
  --service-tier flex

# 3. 组合运行基础包 + 扩展专题包 + 外部私有盲测包（各自独立出分，不污染 minecraft-base 基线）
ludens-minecraft-benchmark run \
  --packs minecraft-base,minecraft-nether,minecraft-incidents,private-holdout \
  --pack-dir "D:\private-bench-packs" \
  --suite track-a,track-b \
  --repeats 3 \
  --provider openai-official \
  --model gpt-6.1-terra \
  --service-tier flex \
  --minecraft-host 127.0.0.1 --minecraft-port 25575

# 4. 按指定基线包聚合多次跑分，生成帕累托图与多模型对比报告
ludens-minecraft-benchmark report --runs runs/ --pack minecraft-base@1.0.0 --out runs/leaderboard.html
```
