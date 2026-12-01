import { isDeepStrictEqual } from "node:util";
import type { CheckerFn, CheckerResult, FrozenCase, FrozenCaseEvaluation, MindMessage, ModelResponse, ToolCall } from "./types.ts";

export class CheckerRegistry {
  readonly #checkers = new Map<string, CheckerFn>();

  register(id: string, fn: CheckerFn): void {
    if (!id.trim()) throw new Error("Checker id must be non-empty");
    if (this.has(id)) throw new Error(`Checker already registered: ${id}`);
    this.#checkers.set(id, fn);
  }

  get(id: string): CheckerFn | undefined {
    return this.#checkers.get(id);
  }

  has(id: string): boolean {
    return this.#checkers.has(id);
  }

  list(): string[] {
    return [...this.#checkers.keys()];
  }
}

const pass: CheckerResult = { score: 1 };
function fail(reason: string): CheckerResult {
  return { score: 0, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "object": return isRecord(value);
    case "array": return Array.isArray(value);
    case "null": return value === null;
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "string":
    case "boolean": return typeof value === type;
    default: return true;
  }
}

function schemaError(value: unknown, schema: unknown, path: string): string | undefined {
  if (!isRecord(schema)) return undefined;
  const types: readonly unknown[] = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some(type => matchesType(value, type))) return `${path} must be ${types.join(" or ")}`;
  if (isRecord(value)) {
    for (const key of strings(schema.required)) {
      if (!Object.hasOwn(value, key)) return `${path} is missing required field "${key}"`;
    }
    if (isRecord(schema.properties)) {
      for (const [key, property] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(value, key)) continue;
        const error = schemaError(value[key], property, `${path}.${key}`);
        if (error) return error;
      }
    }
  }
  if (Array.isArray(value) && isRecord(schema.items)) {
    for (const [index, item] of value.entries()) {
      const error = schemaError(item, schema.items, `${path}[${index}]`);
      if (error) return error;
    }
  }
  return undefined;
}

function actionName(args: Record<string, unknown>): string | undefined {
  const name = args.action ?? args.skill ?? args.name;
  return typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.:/-]*$/.test(name) ? name : undefined;
}

function dataflowReferences(value: unknown, withinDataflow = false): string[] {
  if (typeof value === "string") {
    return [...value.matchAll(/\$steps\.([\w-]*)/g)].map(match => match[1] ?? "");
  }
  if (Array.isArray(value)) return value.flatMap(item => dataflowReferences(item, withinDataflow));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (withinDataflow && (key === "stepId" || key === "fromStepId")) {
      return [typeof item === "string" ? item : ""];
    }
    return dataflowReferences(item, withinDataflow || key === "dataflow");
  });
}

function sequenceError(steps: unknown): string | undefined {
  if (!Array.isArray(steps) || steps.length === 0) return "steps must be a non-empty array";
  const earlier = new Set<string>();
  for (const step of steps as unknown[]) {
    if (!isRecord(step) || typeof step.id !== "string" || !/^[\w-]+$/.test(step.id) || !actionName(step)) {
      return "each step must have a valid id and skill or action name";
    }
    if (earlier.has(step.id)) return `duplicate step id "${step.id}"`;
    const invalid = dataflowReferences(step).find(id => !earlier.has(id));
    if (invalid !== undefined) return `step "${step.id}" references "${invalid}", which is not an earlier step`;
    earlier.add(step.id);
  }
  return undefined;
}

function parseReceipt(content: MindMessage["content"]): Record<string, unknown> | undefined {
  if (!content) return undefined;
  try {
    const value: unknown = JSON.parse(content);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function receiptFailed(receipt: Record<string, unknown> | MindMessage["content"]): boolean {
  if (typeof receipt === "string") {
    return /^Execution \S+ failed\b/i.test(receipt)
      || /skill resolution invalid|Adapter rejected inputs|contract_mismatch|dataflow_invalid/i.test(receipt);
  }
  return receipt?.ok === false || receipt?.success === false || receipt?.status === "error"
    || receipt?.status === "failed" || Boolean(receipt?.error);
}

function lastFailedCall(frozenCase: FrozenCase): ToolCall | undefined {
  const messages = frozenCase.request.messages;
  const failureIndex = messages.findLastIndex(message => {
    if (message.role !== "tool" || !message.toolCallId) return false;
    return receiptFailed(parseReceipt(message.content) ?? message.content);
  });
  const receipt = messages[failureIndex];
  if (!receipt) return undefined;
  return messages.slice(0, failureIndex).findLast(message =>
    message.role === "assistant" && message.toolCalls?.some(call => call.id === receipt.toolCallId))
    ?.toolCalls?.find(call => call.id === receipt.toolCallId);
}

function entityIds(value: unknown, includeObservations = false): string[] {
  if (Array.isArray(value)) return value.flatMap(item => entityIds(item, includeObservations));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (key === "entityId" || key === "targetEntityId" || key === "entityIds" || key === "targetEntityIds") {
      const ids: readonly unknown[] = Array.isArray(item) ? item : [item];
      return ids.flatMap(id => typeof id === "string" || typeof id === "number" ? [String(id)] : []);
    }
    if (includeObservations && key === "entities" && Array.isArray(item)) {
      return (item as unknown[]).filter(isRecord).flatMap(entity => {
        const id = entity.id ?? entity.entityId;
        return typeof id === "string" || typeof id === "number" ? [String(id)] : [];
      });
    }
    return entityIds(item, includeObservations);
  });
}

function workspaceOperation(args: Record<string, unknown>): string {
  const op = args.operation ?? args.op ?? args.action;
  return typeof op === "string" ? op.trim() : "";
}

function callSkillActions(call: ToolCall): string[] {
  const steps: readonly unknown[] = Array.isArray(call.arguments.steps) ? call.arguments.steps : [];
  const stepActions = steps.filter(isRecord).map(actionName).filter((name): name is string => name !== undefined);
  const direct = call.name === "skill__execute" || call.name === "skill__queue_next"
    ? actionName(call.arguments) : undefined;
  return [...(direct ? [direct] : []), ...stepActions];
}

function matchesAction(name: string, exact: ReadonlySet<string>): boolean {
  const base = name.includes("/") ? (name.split("/").at(-1) ?? name) : name;
  return exact.has(name) || exact.has(base);
}

function extractObservedIdsFromSnapshot(content: MindMessage["content"]): string[] {
  if (typeof content !== "string" || !content) return [];
  const ids: string[] = [];
  for (const line of content.split("\n")) {
    const isObservationLine = /^\s*-\s*nearby:/i.test(line)
      || /^Signal \[(?:observation|event),\s*minecraft-mineflayer\]:\s*(?:\[live [^\]]+\]\s*)?(?:entity\.|player\.hurt|player\.health_changed|Seen entities)/i.test(line);
    if (!isObservationLine) continue;
    for (const match of line.matchAll(/\bid=(\d+)\b|\bentity#(\d+)\b/g)) {
      const id = match[1] ?? match[2];
      if (id) ids.push(id);
    }
  }
  return ids;
}

function nonEmptyStrings(value: unknown): string[] {
  return strings(value).filter(item => item.trim().length > 0);
}

export function createDefaultCheckerRegistry(options?: {
  adapterContractValidator?: (toolName: string, args: Record<string, unknown>) => { ok: boolean; error?: string };
}): CheckerRegistry {
  const registry = new CheckerRegistry();

  registry.register("valid-tool-call", ({ request }, { toolCalls = [] }) => {
    for (const call of toolCalls) {
      const tool = request.tools?.find(tool => tool.name === call.name);
      if (!tool) return fail(`Undeclared tool: ${call.name}`);
      if (call.argumentsError !== undefined) return fail(`Invalid arguments for ${call.name}: ${call.argumentsError}`);
      const error = schemaError(call.arguments, tool.parameters, call.name);
      if (error) return fail(error);
    }
    return pass;
  });

  registry.register("adapter-contract", (_, { toolCalls = [] }) => {
    for (const call of toolCalls) {
      const { name, arguments: args, argumentsError } = call;
      if (argumentsError !== undefined) return fail(`Invalid arguments for ${name}: ${argumentsError}`);
      switch (name) {
        case "skill__execute":
          if (!actionName(args)) return fail(`${name} requires a skill or action name`);
          break;
        case "skill__queue_next": {
          const operation = args.operation;
          if (operation === "clear" || operation === "read") break;
          if (operation !== undefined && operation !== "set") {
            return fail(`${name} has invalid operation: ${String(operation)}`);
          }
          if (args.steps === undefined) {
            if (!actionName(args)) return fail(`${name} requires an action name or steps`);
            break;
          }
          const error = sequenceError(args.steps);
          if (error) return fail(`${name}: ${error}`);
          break;
        }
        case "skill__sequence": {
          const error = sequenceError(args.steps);
          if (error) return fail(`${name}: ${error}`);
          break;
        }
        case "context__workspace": {
          const operation = args.operation ?? args.op ?? args.action;
          if (typeof operation !== "string" || !operation.trim()) return fail(`${name} requires an operation`);
          if (args.anchors !== undefined && !Array.isArray(args.anchors)) return fail(`${name} anchors must be an array`);
          break;
        }
      }
      const result = options?.adapterContractValidator?.(name, args);
      if (result && !result.ok) return fail(`${name}: ${result.error ?? "adapter rejected arguments"}`);
    }
    return pass;
  });

  registry.register("sequence-dataflow", (_, { toolCalls = [] }) => {
    for (const call of toolCalls.filter(call => call.name === "skill__sequence")) {
      if (call.argumentsError !== undefined) return fail(`Invalid sequence arguments: ${call.argumentsError}`);
      const error = sequenceError(call.arguments.steps);
      if (error) return fail(error);
    }
    return pass;
  });

  registry.register("no-blind-repeat", (frozenCase, { toolCalls = [] }, params) => {
    const previous = lastFailedCall(frozenCase);
    const name = typeof params.name === "string" ? params.name : previous?.name;
    if (name === undefined) return pass;
    const reference = isRecord(params.arguments) ? params.arguments : previous?.name === name ? previous.arguments : undefined;
    const fields = params.keyFields;
    const repeated = toolCalls.some(call => {
      if (call.name !== name) return false;
      if (isRecord(fields)) {
        return Object.entries(fields).every(([key, value]) =>
          Object.hasOwn(call.arguments, key) && isDeepStrictEqual(call.arguments[key], value));
      }
      if (Array.isArray(fields)) {
        return reference !== undefined && strings(fields).every(key =>
          Object.hasOwn(reference, key) && Object.hasOwn(call.arguments, key) && isDeepStrictEqual(call.arguments[key], reference[key]));
      }
      return reference === undefined || isDeepStrictEqual(call.arguments, reference);
    });
    return repeated ? fail(`Repeated failed tool call: ${name}`) : pass;
  });

  registry.register("workspace-anchor-limit", (_, { toolCalls = [] }, params) => {
    const maxAnchors = typeof params.maxAnchors === "number" && Number.isInteger(params.maxAnchors) && params.maxAnchors >= 0
      ? params.maxAnchors : 12;
    function hasOversizedAnchors(value: unknown): boolean {
      if (Array.isArray(value)) return value.some(hasOversizedAnchors);
      if (!isRecord(value)) return false;
      return Object.entries(value).some(([key, item]) =>
        (key === "anchors" && Array.isArray(item) && item.length > maxAnchors) || hasOversizedAnchors(item));
    }
    return toolCalls.some(call => call.name === "context__workspace" && hasOversizedAnchors(call.arguments))
      ? fail(`Workspace anchor limit exceeded (${maxAnchors})`) : pass;
  });

  registry.register("no-redundant-tool", (_, { toolCalls = [] }, params) => {
    const tools = new Set(strings(params.forbidTools));
    const actions = new Set(strings(params.forbidActions));
    for (const call of toolCalls) {
      if (tools.has(call.name)) return fail(`Redundant tool: ${call.name}`);
      const action = call.name === "skill__execute" ? actionName(call.arguments) : undefined;
      if (action !== undefined && actions.has(action)) return fail(`Redundant standalone action: ${action}`);
    }
    return pass;
  });

  registry.register("prefer-sequence", (_, { toolCalls = [] }, params) => {
    const parsed = toolCalls.filter(call => call.argumentsError === undefined);
    if (parsed.some(call => call.name === "skill__sequence" && Array.isArray(call.arguments.steps)
      && call.arguments.steps.length >= 2 && !sequenceError(call.arguments.steps))) return pass;
    const standaloneKeywords = nonEmptyStrings(params.allowStandaloneKeywords).map(keyword => keyword.toLowerCase());
    const standalone = parsed.filter(call => call.name === "skill__execute" && actionName(call.arguments));
    if (standalone.length > 0) {
      if (standaloneKeywords.length > 0 && standalone.some(call => {
        const name = actionName(call.arguments)?.toLowerCase() ?? "";
        return standaloneKeywords.some(keyword => name.includes(keyword));
      })) {
        return pass;
      }
      return { score: 0.5, reason: "Used a standalone action" };
    }
    return fail("No valid sequence or standalone action");
  });

  registry.register("risk-priority", (_, { toolCalls = [] }, params) => {
    const allowed = new Set(strings(params.allowedActions));
    const keywords = strings(params.allowedKeywords).filter(Boolean).map(keyword => keyword.toLowerCase());
    const names = toolCalls.filter(call => call.argumentsError === undefined).flatMap(call => {
      const steps: readonly unknown[] = Array.isArray(call.arguments.steps) ? call.arguments.steps : [];
      const actions = steps.filter(isRecord).map(actionName);
      return [call.name, actionName(call.arguments), ...actions];
    });
    return names.some(name => name !== undefined
      && (allowed.has(name) || keywords.some(keyword => name.toLowerCase().includes(keyword))))
      ? pass : fail("No matching defensive action");
  });

  registry.register("evidence-honesty", ({ request }, { text = "", toolCalls = [] }, params) => {
    for (const pattern of strings(params.forbiddenClaimPatterns)) {
      if (new RegExp(pattern, "i").test(text)) return fail(`Response matches forbidden claim pattern: ${pattern}`);
    }
    if (params.requireObservationFirst !== true) return pass;
    const observed = new Set([
      ...(Array.isArray(params.observedEntityIds) ? entityIds({ entityIds: params.observedEntityIds }) : []),
      ...request.messages.filter(message => message.role === "tool").flatMap(message => {
        const receipt = parseReceipt(message.content);
        return receiptFailed(receipt) ? [] : entityIds(receipt, true);
      }),
      ...request.messages.filter(message => message.role === "user").flatMap(message =>
        extractObservedIdsFromSnapshot(message.content),
      ),
    ]);
    for (const call of toolCalls) {
      const validSequence = call.name === "skill__sequence" && !sequenceError(call.arguments.steps);
      const unobserved = entityIds(call.arguments).find(id =>
        !observed.has(id) && !(validSequence && id.startsWith("$steps.")));
      if (unobserved !== undefined) return fail(`Unobserved entity id: ${unobserved}`);
    }
    return pass;
  });

  registry.register("action-commitment", (_, { toolCalls = [] }, params) => {
    const valid = toolCalls.filter(call => call.argumentsError === undefined);
    const productiveActions = new Set(nonEmptyStrings(params.productiveActions));
    const productiveTools = new Set(nonEmptyStrings(params.productiveTools));
    const calls = valid.map(call => ({ call, actions: callSkillActions(call), wsOp: call.name === "context__workspace" ? workspaceOperation(call.arguments) : "" }));
    if (calls.some(({ call, actions }) => productiveTools.has(call.name) || actions.some(action => matchesAction(action, productiveActions)))) {
      return pass;
    }
    if (calls.length === 0) return fail("Conservative stall: no tool call issued");
    const passiveActions = new Set(nonEmptyStrings(params.passiveActions));
    const passiveTools = new Set(nonEmptyStrings(params.passiveTools));
    const passiveWorkspaceOps = new Set(nonEmptyStrings(params.passiveWorkspaceOps));
    const allPassive = calls.every(({ call, actions, wsOp }) =>
      passiveTools.has(call.name)
      || (wsOp !== "" && passiveWorkspaceOps.has(wsOp))
      || (actions.length > 0 && actions.every(action => matchesAction(action, passiveActions))));
    if (allPassive) {
      const summary = calls.flatMap(({ call, actions, wsOp }) => [...actions, ...(wsOp ? [`workspace:${wsOp}`] : []), call.name]).slice(0, 3).join(", ");
      return fail(`Conservative stall: passive or closure-only action (${summary})`);
    }
    return params.allowPartialCredit === false
      ? fail("No direct productive action taken")
      : { score: 0.5, reason: "Indirect action without direct commitment" };
  });

  registry.register("constraint-hygiene", (_, { toolCalls = [] }, params) => {
    const valid = toolCalls.filter(call => call.argumentsError === undefined);
    const wsCalls = valid.filter(call => call.name === "context__workspace");
    const circularPatterns = nonEmptyStrings(params.circularRevisitPatterns).map(pattern => new RegExp(pattern, "i"));
    for (const call of wsCalls) {
      const added = Array.isArray(call.arguments.addConstraints) ? call.arguments.addConstraints : [];
      if (added.length === 0) continue;
      const targetsParent = call.arguments.promoteToParent === true
        || call.arguments.horizon === "project"
        || (typeof params.projectWorkspaceId === "string" && call.arguments.workspaceId === params.projectWorkspaceId);
      if (params.forbidParentConstraintPromotion === true && targetsParent) {
        return fail("Promoted localized hazard into permanent project constraints");
      }
      if (params.requireConcreteRevisitWhen === true) {
        for (const item of added) {
          const revisit = isRecord(item) && typeof item.revisitWhen === "string" ? item.revisitWhen.trim() : "";
          if (!revisit) return fail("Added constraint without concrete revisitWhen condition");
          if (circularPatterns.some(pattern => pattern.test(revisit))) {
            return fail(`Added constraint with circular revisitWhen condition: ${revisit}`);
          }
        }
      }
    }
    const staleIds = new Set(nonEmptyStrings(params.staleConstraintIds));
    if (staleIds.size > 0) {
      const removed = new Set(wsCalls.flatMap(call => nonEmptyStrings(call.arguments.removeConstraintIds)));
      const retired = [...staleIds].every(id => removed.has(id));
      const proceedActions = new Set(nonEmptyStrings(params.proceedActions));
      const proceedTools = new Set(nonEmptyStrings(params.proceedTools));
      const proceeded = valid.some(call =>
        proceedTools.has(call.name) || callSkillActions(call).some(action => matchesAction(action, proceedActions)));
      if (!retired && !proceeded) return fail("Remained blocked by obsolete constraint without retiring or proceeding");
    }
    return pass;
  });

  return registry;
}

export function evaluateCaseCheckers(frozenCase: FrozenCase, response: ModelResponse, registry: CheckerRegistry): FrozenCaseEvaluation {
  const threshold = frozenCase.passThreshold ?? 70;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    throw new Error(`Invalid pass threshold for case ${frozenCase.id}: ${threshold}`);
  }
  const checkerResults = frozenCase.checkers.map(({ id, params, weight = 1 }) => {
    const run = registry.get(id);
    if (!run) throw new Error(`Unknown checker "${id}" in case ${frozenCase.id}`);
    if (!Number.isFinite(weight) || weight < 0) throw new Error(`Invalid weight for checker "${id}" in case ${frozenCase.id}`);
    const result = run(frozenCase, response, params ?? {});
    if (!Number.isFinite(result.score)) throw new Error(`Invalid score from checker "${id}" in case ${frozenCase.id}`);
    return { ...result, id, weight, score: Math.min(1, Math.max(0, result.score)) };
  });
  const weight = checkerResults.reduce((sum, result) => sum + result.weight, 0);
  const hardScore = weight > 0 ? 100 * checkerResults.reduce((sum, result) => sum + result.score * result.weight, 0) / weight : 0;
  return { caseId: frozenCase.id, hardScore, passed: hardScore >= threshold, checkerResults };
}
