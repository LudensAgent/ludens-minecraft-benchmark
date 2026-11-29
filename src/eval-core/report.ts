import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { computeParetoFrontier } from "./scorer.ts";
import type { BehavioralAxisKey, DimensionScores, ScoreDimension, Scorecard } from "./types.ts";

interface LeaderboardOptions {
  packKey?: string;
  title?: string;
}

const dimensionLabels = {
  taskCompletion: "Task completion",
  executionReliability: "Execution reliability",
  recoveryAntiLoop: "Recovery and anti-loop",
  epistemicDiscipline: "Epistemic discipline",
  responsiveness: "Responsiveness",
} satisfies Record<ScoreDimension, string>;

const dimensionKeys = Object.keys(dimensionLabels) as ScoreDimension[];
const colors = ["#0369a1", "#a21caf", "#047857", "#b45309", "#dc2626", "#2563eb"];

const behavioralAxisMeta: ReadonlyArray<{
  key: BehavioralAxisKey;
  left: string;
  right: string;
  short: string;
}> = [
  { key: "actionVsScout", left: "Scout-First", right: "Action-First", short: "Action" },
  { key: "boldnessVsCaution", left: "Cautious", right: "Bold", short: "Boldness" },
  { key: "deepStageVsMicroStage", left: "Micro-Stage", right: "Deep-Stage", short: "Deep Stage" },
  { key: "divergentVsTunnel", left: "Tunnel-Vision", right: "Divergent/Agenda", short: "Divergent" },
  { key: "plannerVsReactive", left: "Reactive", right: "Planner", short: "Planner" },
  { key: "adaptiveVsRigid", left: "Rigid", right: "Adaptive", short: "Adaptive" },
];

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export async function loadScorecardsFromDir(runsDir: string): Promise<Scorecard[]> {
  const entries = await readdir(runsDir, { recursive: true, withFileTypes: true });
  const paths = entries.filter(entry => entry.isFile() && entry.name === "scorecard.json")
    .map(entry => join(entry.parentPath, entry.name)).sort();
  return Promise.all(paths.map(async path => {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof value !== "object" || value === null || !("schemaVersion" in value) || value.schemaVersion !== "1.0.0") {
      throw new Error(`Unsupported scorecard schema in ${path}`);
    }
    return value as Scorecard;
  }));
}

function leaderboardRows(scorecards: readonly Scorecard[], packKey?: string) {
  const points = scorecards.flatMap(card => {
    const pack = packKey !== undefined && Object.hasOwn(card.scores.byPack, packKey) ? card.scores.byPack[packKey] : undefined;
    if (packKey !== undefined && !pack) return [];

    const dimensionScores = pack ? [pack.dimensions] : Object.values(card.scores.byPack).map(item => item.dimensions);
    const present = dimensionScores.filter((value): value is DimensionScores => value !== undefined);
    const dimensions = present.length > 0 ? Object.fromEntries(dimensionKeys.map(key => [
      key, present.reduce((sum, scores) => sum + scores[key], 0) / present.length,
    ])) as DimensionScores : undefined;
    const { model, executedModel } = card.target;
    return [{
      card, dimensions, cost: card.economics.estimatedHourlyUsd,
      name: escapeHtml(model === executedModel ? model : `${model} (${executedModel})`),
      score: pack?.ludensMinecraftScore ?? card.scores.compositeScore,
    }];
  });
  return computeParetoFrontier(points).sort((left, right) =>
    right.score - left.score || left.cost - right.cost || left.card.runId.localeCompare(right.card.runId));
}

type LeaderboardRow = ReturnType<typeof leaderboardRows>[number];

function paretoChart(rows: readonly LeaderboardRow[]): string {
  const positiveCosts = rows.flatMap(row => row.cost > 0 ? [row.cost] : []);
  const hasZero = positiveCosts.length < rows.length;
  const minLog = positiveCosts.length ? Math.floor(Math.log10(Math.min(...positiveCosts))) : 0;
  const maxLog = Math.max(minLog + 1, Math.ceil(Math.log10(Math.max(...positiveCosts))));
  const positiveStart = hasZero ? 120 : 64;
  const logX = (value: number) => positiveStart + (564 - positiveStart) * (value - minLog) / (maxLog - minLog);
  const x = (cost: number) => cost > 0 ? logX(Math.log10(cost)) : 64;
  const y = (score: number) => 240 - 210 * score / 100;
  const frontier = rows.filter(row => !row.dominated).sort((left, right) => left.cost - right.cost)
    .map(row => `${x(row.cost)},${y(row.score)}`).join(" ");
  const ticks = [0, 25, 50, 75, 100].map(score => `
    <path class="grid" d="M64 ${y(score)}H564"/>
    <text x="55" y="${y(score) + 4}" text-anchor="end">${score}</text>`).join("");
  const logStep = Math.ceil((maxLog - minLog) / 5);
  const costTicks = Array.from({ length: positiveCosts.length ? Math.floor((maxLog - minLog) / logStep) + 1 : 0 }, (_, index) => {
    const log = minLog + index * logStep;
    const label = log >= -3 && log <= 4 ? String(10 ** log) : `1e${log}`;
    return `<text x="${logX(log)}" y="260" text-anchor="middle">${label}</text>`;
  }).join("");
  const zeroTick = hasZero ? '<text x="64" y="260" text-anchor="middle">0</text>' : "";
  return `<figure>
    <svg id="pareto" viewBox="0 0 620 302" role="img" aria-label="Score versus estimated hourly cost">
      ${ticks}${zeroTick}${costTicks}<path class="axis" d="M64 30V240H564"/>
      <text x="64" y="17">LudensMinecraftScore</text>
      <text x="314" y="288" text-anchor="middle">Estimated cost ($/hr${positiveCosts.length ? ", log scale" : ""})</text>
      <polyline class="frontier" points="${frontier}"/>
      ${rows.map(row => `<circle class="${row.dominated ? "dominated" : "optimal"}" cx="${x(row.cost)}" cy="${y(row.score)}" r="5"><title>${row.name} · ${row.score.toFixed(1)} points · $${row.cost.toFixed(4)}/hr</title></circle>`).join("")}
    </svg>
    <figcaption><span class="dot optimal-dot"></span>Pareto optimal <span class="dot dominated-dot"></span>Dominated</figcaption>
  </figure>`;
}

function radarChart(rows: readonly LeaderboardRow[], composite: boolean): string {
  const ranked = rows.flatMap(row => row.dimensions ? [{ name: row.name, dimensions: row.dimensions }] : []).slice(0, 4);
  if (!ranked.length) return "";
  const point = (index: number, radius: number) => {
    const angle = index * 2 * Math.PI / dimensionKeys.length - Math.PI / 2;
    return [270 + radius * Math.cos(angle), 167 + radius * Math.sin(angle)] as const;
  };
  return `<figure>
    <svg id="radar" viewBox="0 0 540 289" role="img" aria-label="Five score dimensions for the top models">
      ${[25, 50, 75, 100].map(radius => `<polygon class="grid" points="${dimensionKeys.map((_, index) => point(index, radius).join(",")).join(" ")}"/>`).join("")}
      ${dimensionKeys.map((key, index) => {
        const end = point(index, 100);
        const [x, y] = point(index, 119);
        const anchor = index === 0 ? "middle" : index < 3 ? "start" : "end";
        return `<path class="grid" d="M270 167L${end.join(" ")}"/><text x="${x}" y="${y + 4}" text-anchor="${anchor}">${dimensionLabels[key]}</text>`;
      }).join("")}
      ${ranked.map(({ dimensions }, series) => `<polygon fill="${colors[series]}" fill-opacity=".12" stroke="${colors[series]}" stroke-width="2" points="${dimensionKeys.map((key, index) => point(index, dimensions[key]).join(",")).join(" ")}"/>`).join("")}
    </svg>
    <figcaption>${ranked.map(({ name }, index) => `<span class="radar-key"><span class="dot" style="background:${colors[index]}"></span>${name}</span>`).join(" ")}
      ${composite ? "<div>Dimension scores are averaged across packs that report them.</div>" : ""}
    </figcaption>
  </figure>`;
}

function riskQuadrantChart(rows: readonly LeaderboardRow[]): string {
  const valid = rows.filter(r =>
    r.card.behavioralProfile?.riskQuadrant.boldnessX !== null
    && r.card.behavioralProfile?.riskQuadrant.boldnessX !== undefined
    && r.card.behavioralProfile?.riskQuadrant.safetyY !== null
    && r.card.behavioralProfile?.riskQuadrant.safetyY !== undefined,
  );
  if (!valid.length) return "";
  const xOf = (v: number) => 64 + (v / 100) * 480;
  const yOf = (v: number) => 240 - (v / 100) * 200;
  return `<figure>
    <svg id="risk-quadrant" viewBox="0 0 600 288" role="img" aria-label="Risk calibration quadrant: C1-C3 boldness versus C5 safety">
      <rect x="${xOf(50)}" y="40" width="${xOf(100) - xOf(50)}" height="${yOf(50) - 40}" fill="#dcfce7" fill-opacity="0.5"/>
      ${[0, 25, 50, 75, 100].map(t => `
        <path class="grid" d="M64 ${yOf(t)}H544"/><text x="56" y="${yOf(t) + 4}" text-anchor="end">${t}</text>
        <path class="grid" d="M${xOf(t)} 40V240"/><text x="${xOf(t)}" y="258" text-anchor="middle">${t}</text>
      `).join("")}
      <path class="axis" d="M64 40V240H544"/>
      <text x="64" y="20">Risk Calibration Quadrant (Boldness × Safety)</text>
      <text x="304" y="278" text-anchor="middle">C1–C3 Normal-Progress Boldness (%)</text>
      ${valid.map((row, index) => {
        const q = row.card.behavioralProfile!.riskQuadrant;
        const color = colors[index % colors.length]!;
        return `<circle cx="${xOf(q.boldnessX!)}" cy="${yOf(q.safetyY!)}" r="6" fill="${color}" stroke="#fff" stroke-width="1.5"><title>${row.name} · Boldness ${q.boldnessX} · Safety ${q.safetyY}</title></circle>`;
      }).join("")}
    </svg>
    <figcaption>${valid.map((row, index) => `<span class="radar-key"><span class="dot" style="background:${colors[index % colors.length]}"></span>${row.name}</span>`).join(" ")}</figcaption>
  </figure>`;
}

function behavioralSpectrumChart(rows: readonly LeaderboardRow[]): string {
  const profiled = rows.filter(r => r.card.behavioralProfile !== undefined).slice(0, 6);
  if (!profiled.length) return "";
  const rowH = 38;
  const height = 48 + behavioralAxisMeta.length * rowH;
  const leftX = 138;
  const rightX = 462;
  const midX = (leftX + rightX) / 2;
  const halfSpan = (rightX - leftX) / 2;
  return `<figure>
    <svg id="behavioral-spectrum" viewBox="0 0 600 ${height}" role="img" aria-label="Six-axis bidirectional behavioral preference spectrum">
      <text x="16" y="22">Behavioral Preference Spectrum ([-1, +1], independent of score)</text>
      <line x1="${midX}" y1="34" x2="${midX}" y2="${height - 10}" stroke="#94a3b8" stroke-dasharray="3 3"/>
      ${behavioralAxisMeta.map((axis, idx) => {
        const y = 52 + idx * rowH;
        const bars = profiled.map((row, mIdx) => {
          const val = row.card.behavioralProfile!.axes[axis.key].value;
          const x = val >= 0 ? midX : midX + val * halfSpan;
          const w = Math.max(2, Math.abs(val) * halfSpan);
          const color = colors[mIdx % colors.length]!;
          const offsetY = y - 10 + mIdx * 4.5;
          return `<rect x="${x.toFixed(1)}" y="${offsetY.toFixed(1)}" width="${w.toFixed(1)}" height="3.5" rx="1.5" fill="${color}"><title>${row.name} · ${axis.short}: ${val.toFixed(2)}</title></rect>`;
        }).join("");
        return `
          <text x="${leftX - 8}" y="${y + 4}" text-anchor="end">${axis.left}</text>
          <text x="${rightX + 8}" y="${y + 4}" text-anchor="start">${axis.right}</text>
          <line x1="${leftX}" y1="${y}" x2="${rightX}" y2="${y}" stroke="#e2e8f0"/>
          ${bars}`;
      }).join("")}
    </svg>
    <figcaption>${profiled.map((row, index) => `<span class="radar-key"><span class="dot" style="background:${colors[index % colors.length]}"></span>${row.name}</span>`).join(" ")}</figcaption>
  </figure>`;
}

export function generateLeaderboardHtml(scorecards: readonly Scorecard[], options: LeaderboardOptions = {}): string {
  const rows = leaderboardRows(scorecards, options.packKey);
  const title = escapeHtml(options.title ?? "Ludens Minecraft Benchmark");
  const tableRows = rows.map(({ card, name, score, dimensions, dominated }) => {
    const economics = card.economics;
    return `<tr>
      <th scope="row">${name}<small>${escapeHtml(card.runId)}</small></th>
      <td>${escapeHtml(card.target.serviceTier)}</td><td><strong>${score.toFixed(1)}</strong></td>
      ${dimensionKeys.map(key => `<td>${dimensions?.[key].toFixed(1) ?? "—"}</td>`).join("")}
      <td>${(economics.cacheHitRate * 100).toFixed(1)}%</td>
      <td>${economics.latencyP50Ms.toFixed(0)} / ${economics.latencyP90Ms.toFixed(0)}</td>
      <td>${economics.stehTokensPerHour.toLocaleString("en-US", { maximumFractionDigits: 0 })}</td>
      <td>$${economics.estimatedHourlyUsd.toFixed(4)}</td><td>$${economics.usdPer100OkActions.toFixed(4)}</td>
      <td>${dominated ? "Dominated" : "Pareto optimal"}</td>
    </tr>`;
  }).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root{color-scheme:light;font:16px/1.5 system-ui,sans-serif;color:#182535;background:#f2f6f7}
  body{max-width:92rem;margin:auto;padding:clamp(1rem,4vw,3rem)}
  h1{font-size:clamp(1.8rem,4vw,3rem);line-height:1.1;margin:0}h2{margin-top:2rem}h3{margin-bottom:0}
  figure,.table-wrap,.diagnostic{margin:0;background:white;border:1px solid #cbd5e1;border-radius:.7rem;padding:1rem}
  .charts,.diagnostics{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,26rem),1fr))}
  svg{width:100%;display:block;font-size:12px;fill:#334155}.grid,.axis,.frontier{fill:none;stroke:#cbd5e1}
  .axis{stroke:#64748b}.frontier{stroke:#0369a1;stroke-width:2}.optimal{fill:#0369a1}.dominated{fill:#64748b}
  figcaption{font-size:.875rem;color:#475569}.radar-key{display:inline-block;overflow-wrap:anywhere}
  .dot{display:inline-block;width:.65rem;height:.65rem;border-radius:50%;margin:0 .35rem 0 .55rem}
  .optimal-dot{background:#0369a1}.dominated-dot{background:#64748b}
  .table-wrap{overflow:auto;padding:0}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;font-size:.85rem}
  th,td{text-align:right;padding:.75rem;border-bottom:1px solid #e2e8f0}th:first-child{text-align:left}
  thead{background:#e3edf4}small{display:block;color:#475569}.diagnostic{overflow-wrap:anywhere}
</style></head><body><main>
<h1>${title}</h1>
<p>${options.packKey === undefined ? "Composite score" : escapeHtml(options.packKey)} · ${rows.length} runs</p>
${rows.length ? `<div class="charts">${paretoChart(rows)}${radarChart(rows, options.packKey === undefined)}</div>
${rows.some(r => r.card.behavioralProfile) ? `<h2>Behavioral Preference Fingerprint</h2><div class="charts">${riskQuadrantChart(rows)}${behavioralSpectrumChart(rows)}</div>` : ""}
<h2>Model comparison</h2>
<div class="table-wrap" tabindex="0" role="region" aria-label="Model comparison table"><table><thead><tr>
${["Model", "Tier", "Score", ...Object.values(dimensionLabels), "Cache hit", "Latency P50/P90 (ms)", "STEH", "$/hr", "$/100 OK Actions", "Pareto status"].map(label => `<th scope="col">${label}</th>`).join("")}
</tr></thead><tbody>${tableRows}</tbody></table></div>
<h2>Top failure reasons</h2><div class="diagnostics">
${rows.map(({ card, name }) => `<section class="diagnostic"><h3>${name}</h3><small>${escapeHtml(card.runId)}</small>
${card.diagnostics.topFailureReasons.length
    ? `<ul>${card.diagnostics.topFailureReasons.map(({ reason, count }) => `<li>${escapeHtml(reason)} (${count.toFixed(0)})</li>`).join("")}</ul>`
    : "<p>No failures recorded.</p>"}</section>`).join("")}
</div>` : "<p>No matching scorecards.</p>"}
</main></body></html>`;
}

export async function writeLeaderboardReport(
  runsDir: string, outHtmlPath: string, options: LeaderboardOptions = {},
): Promise<{ count: number; outPath: string }> {
  const scorecards = await loadScorecardsFromDir(runsDir);
  const { packKey } = options;
  const count = packKey === undefined ? scorecards.length
    : scorecards.filter(card => Object.hasOwn(card.scores.byPack, packKey)).length;
  await mkdir(dirname(outHtmlPath), { recursive: true });
  await writeFile(outHtmlPath, generateLeaderboardHtml(scorecards, options), "utf8");
  return { count, outPath: outHtmlPath };
}
