import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

export function selectDiscriminativeCases(
  caseScoresByModel: Readonly<Record<string, Readonly<Record<string, number>>>>,
  targetCount: number,
  categoryByCase?: Readonly<Record<string, string>>,
): { selectedIds: string[]; stats: readonly { caseId: string; spread: number; mean: number }[] } {
  if (!Number.isSafeInteger(targetCount) || targetCount < 0) throw new Error("Target count must be a nonnegative integer");
  const models = Object.values(caseScoresByModel);
  const stats = models.length < 2 ? [] : Object.keys(models[0]!).flatMap(caseId => {
    if (!models.every(scores => Object.hasOwn(scores, caseId))) return [];
    const scores = models.map(model => model[caseId]!);
    if (!scores.every(score => Number.isFinite(score) && score >= 0 && score <= 100)) {
      throw new Error("Expected scores from 0 to 100 for " + caseId);
    }
    const spread = Math.max(...scores) - Math.min(...scores);
    const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
    return spread <= 1 && (mean >= 99 || mean <= 1) ? [] : [{ caseId, spread, mean }];
  }).sort((left, right) => right.spread - left.spread || left.caseId.localeCompare(right.caseId));

  if (!categoryByCase) return { selectedIds: stats.slice(0, targetCount).map(item => item.caseId), stats };
  const categoryRanks = new Map<string | undefined, number>();
  const ranked = stats.map(item => {
    const category = Object.hasOwn(categoryByCase, item.caseId) ? categoryByCase[item.caseId] : undefined;
    const rank = categoryRanks.get(category) ?? 0;
    categoryRanks.set(category, rank + 1);
    return { caseId: item.caseId, rank };
  });
  const selectedIds = ranked.sort((a, b) => a.rank - b.rank).slice(0, targetCount).map(item => item.caseId);
  return { selectedIds, stats };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      scores: { type: "string" }, categories: { type: "string" }, count: { type: "string", default: "60" },
      out: { type: "string" }, help: { type: "boolean" },
    } });
    if (values.help) {
      console.log("Usage: node scripts/calibrate-discriminative.ts --scores <json> [--categories <json>] [--count 60] [--out <json>]");
    } else {
      if (!values.scores) throw new Error("Supply --scores with a JSON object keyed by model and case ID");
      const [source, categories] = await Promise.all([
        readFile(values.scores, "utf8"), values.categories && readFile(values.categories, "utf8"),
      ]);
      const scores: unknown = JSON.parse(source);
      const categoryMap: unknown = categories === undefined ? undefined : JSON.parse(categories);
      if (typeof scores !== "object" || scores === null || Array.isArray(scores)
        || Object.values(scores).some(value => typeof value !== "object" || value === null || Array.isArray(value)
          || Object.values(value).some(score => typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100))) {
        throw new Error("Scores must be an object keyed by model and case ID with values from 0 to 100");
      }
      if (categoryMap !== undefined && (typeof categoryMap !== "object" || categoryMap === null || Array.isArray(categoryMap)
        || Object.values(categoryMap).some(value => typeof value !== "string"))) {
        throw new Error("Categories must map case IDs to category strings");
      }
      const result = selectDiscriminativeCases(scores as Record<string, Record<string, number>>, Number(values.count),
        categoryMap as Record<string, string> | undefined);
      const json = JSON.stringify(result, null, 2);
      if (values.out) await writeFile(values.out, json + "\n");
      else console.log(json);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
