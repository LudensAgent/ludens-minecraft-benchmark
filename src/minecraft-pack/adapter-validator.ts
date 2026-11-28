type Args = Record<string, unknown>;

function record(value: unknown): value is Args {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}
function unknownField(args: Args, allowed: string): string | undefined {
  const keys = allowed.split(" ");
  return Object.keys(args).find(key => !keys.includes(key));
}

const reference = /^\$steps\.([\w-]+)(?:\.[\w-]+)+$/;
function deferred(value: unknown, allow: boolean): boolean {
  return allow && ((typeof value === "string" && reference.test(value)) || (record(value)
    && Object.keys(value).length === 1 && record(value.$from) && !unknownField(value.$from, "step path")
    && text(value.$from.step) && text(value.$from.path)));
}
function coords(value: unknown, allow: boolean, integer = false): boolean {
  return deferred(value, allow) || (record(value) && !unknownField(value, "x y z")
    && ["x", "y", "z"].every(axis => deferred(value[axis], allow)
      || (bounded(value[axis], -Number.MAX_VALUE, Number.MAX_VALUE) && (!integer || Number.isSafeInteger(value[axis])))));
}
function item(value: unknown, allow: boolean): boolean {
  return text(value) || deferred(value, allow) || (record(value) && text(value.name)
    && !unknownField(value, "name count metadata nbtHash durabilityUsed customName enchants"));
}
function slot(value: unknown, allow: boolean): boolean {
  return deferred(value, allow) || (bounded(value, 0, 255) && Number.isInteger(value))
    || (record(value) && !unknownField(value, "namespace slot") && ["player", "window"].includes(String(value.namespace))
      && bounded(value.slot, 0, 255) && Number.isInteger(value.slot));
}
function container(value: unknown, allow: boolean): boolean {
  return text(value) || coords(value, allow, true) || (record(value) && !unknownField(value, "position expectedBlock")
    && coords(value.position, allow, true) && (value.expectedBlock === undefined || text(value.expectedBlock)));
}

const aliases: Readonly<Record<string, string>> = {
  inspect_box: "world.inspect_box", travel_to: "move.travel_to", step: "move.step",
  furnace: "furnace.operate", furnace_operate: "furnace.operate", transfer: "item.transfer",
};
const fields: Readonly<Record<string, string>> = {
  "world.inspect_box": "min max origin size includeEmpty includeProperties maxVolume",
  "move.travel_to": "target arrival allowedModes targetSource budget editAuthorization timeoutMs",
  "move.step": "direction distance allowStepUp maxDurationMs timeoutMs",
  "furnace.operate": "action operation slot item count position expectedBlock container steps source destination closeContainer timeoutMs",
  "item.transfer": "direction container item count source destination cursorReturnSlot closeContainer timeoutMs",
  "context__workspace": "operation op action anchors addAnchors workspaceId taskRef horizon parentMilestoneId agendaItemId parentWorkspaceId select activateFirst reopen summary goal exitCriterion switchKind switchReason milestones milestoneOps checklist currentMethod revisionReason checklistOps setDetour clearDetour promoteToParent removeAnchorIds removeConstraintIds needs expectedRevision lifecycle limit addFindings addArtifactRefs addConflicts addConstraints addDecisionRefs addEvidenceRefs addPendingQueries addUncertainties",
};

function actionError(name: string, args: Args, allow = false): string | undefined {
  const base = name.startsWith("minecraft-mineflayer/base/") ? name.split("/").at(-1) ?? "" : name;
  const action = Object.hasOwn(aliases, base) ? aliases[base] ?? base : base;
  const allowed = Object.hasOwn(fields, action) ? fields[action] : undefined;
  if (allowed === undefined) return undefined;
  const extra = unknownField(args, allowed);
  if (extra !== undefined) return "Unknown field: " + extra;

  switch (action) {
    case "world.inspect_box": {
      if ([args.includeEmpty, args.includeProperties].some(value => value !== undefined && typeof value !== "boolean"
        && !deferred(value, allow))) return "Box flags must be boolean";
      const corners = args.min !== undefined || args.max !== undefined;
      const originSize = args.origin !== undefined || args.size !== undefined;
      if (corners === originSize) return "Expected either min/max or origin/size coordinates";
      const first = corners ? args.min : args.origin;
      const second = corners ? args.max : args.size;
      if (!coords(first, allow, true) || !coords(second, allow, true)) return "Expected integer box coordinates";
      const limit = base === "inspect_box" ? 125 : 512;
      const maxVolume = args.maxVolume ?? limit;
      if (!bounded(maxVolume, 1, limit) || !Number.isInteger(maxVolume)) return "Invalid maxVolume";
      const dimensions = record(second) ? ["x", "y", "z"].map(axis => {
        const end = second[axis];
        const start = record(first) ? first[axis] : undefined;
        if (typeof end !== "number" || (corners && typeof start !== "number")) return undefined;
        return typeof start === "number" && corners ? end - start + 1 : end;
      }) : [];
      if (dimensions.some(length => length !== undefined && length <= 0)) return "Box dimensions must be positive";
      const volume = dimensions.reduce<number>((product, length) => product * (length ?? 1), 1);
      return volume > maxVolume ? "Box volume " + volume + " exceeds " + maxVolume : undefined;
    }
    case "move.travel_to": {
      const { target, arrival } = args;
      if (!coords(target, allow) && !(record(target) && !unknownField(target, "kind position expectedBlock")
        && (target.kind === "cell" || target.kind === "feet" || target.kind === "reach-block")
        && (target.expectedBlock === undefined || (target.kind === "reach-block" && text(target.expectedBlock)))
        && coords(target.position, allow))) return "Invalid target coordinates";
      if (arrival === undefined || deferred(arrival, allow)) return undefined;
      if (!record(arrival)) return "arrival must be an object";
      const field = unknownField(arrival, "kind radius metric");
      if (field !== undefined) return "Unknown arrival field: " + field;
      if (!["near", "exact", "reach-block"].includes(String(arrival.kind))
        || (arrival.radius !== undefined && !bounded(arrival.radius, 0, 64) && !deferred(arrival.radius, allow))
        || (arrival.metric !== undefined && !["horizontal", "3d"].includes(String(arrival.metric)))) return "Invalid arrival";
      return undefined;
    }
    case "move.step": {
      const { direction, distance, allowStepUp } = args;
      const cardinal = typeof direction === "string" && /^(?:N|S|E|W|NE|NW|SE|SW|north|south|east|west|northeast|northwest|southeast|southwest)$/i.test(direction);
      const vector = record(direction) && !unknownField(direction, "x y z")
        && bounded(direction.x, -Number.MAX_VALUE, Number.MAX_VALUE) && bounded(direction.z, -Number.MAX_VALUE, Number.MAX_VALUE)
        && (direction.x !== 0 || direction.z !== 0) && (direction.y === undefined || direction.y === 0);
      if (!cardinal && !vector && !deferred(direction, allow)) return "Invalid direction";
      if (allowStepUp !== undefined && typeof allowStepUp !== "boolean" && !deferred(allowStepUp, allow)) return "allowStepUp must be boolean";
      return deferred(distance, allow) || (bounded(distance, 0, 16) && distance > 0) ? undefined : "Invalid distance";
    }
    case "furnace.operate": {
      if (args.container !== undefined && !container(args.container, allow)) return "Invalid furnace container";
      if (args.position !== undefined && !coords(args.position, allow, true)) return "Invalid furnace position";
      if (args.steps !== undefined) {
        if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length > 32) return "Expected 1–32 furnace steps";
        for (const step of args.steps as unknown[]) {
          if (!record(step)) return "Invalid furnace step";
          const extra = unknownField(step, "kind slot item count source destination timeoutMs");
          if (extra !== undefined) return "Unknown furnace step field: " + extra;
          const { kind, ...inputs } = step;
          if (kind !== "put_input" && kind !== "put_fuel" && kind !== "take_output" && kind !== "wait_output") return "Invalid furnace step operation";
          if ((kind === "put_input" || kind === "put_fuel") && inputs.count === undefined) return "Missing furnace step count";
          const error = actionError(action, { ...inputs, operation: kind }, allow);
          if (error) return error;
        }
        return undefined;
      }
      const operation = args.operation ?? args.action;
      if (typeof operation !== "string" || !/^(inspect|open|close|insert|remove|put_input|put_fuel|take_output|take_input|take_fuel|wait_output|load_input|load_fuel|collect_output)$/.test(operation)) return "Invalid furnace operation";
      if (args.slot !== undefined && !slot(args.slot, allow) && !["input", "fuel", "output"].includes(String(args.slot))) return "Invalid furnace slot";
      if (args.item !== undefined && !item(args.item, allow)) return "Invalid furnace item";
      if (/^(insert|put_|load_)/.test(operation) && !item(args.item, allow)) return "Missing furnace item";
      if (operation === "insert" && args.slot === undefined) return "Missing furnace slot";
      break;
    }
    case "item.transfer": {
      if (args.direction !== undefined || (args.source === undefined && args.destination === undefined)) {
        if (!["deposit", "withdraw", "to_container", "from_container"].includes(String(args.direction)) && !deferred(args.direction, allow)) return "Invalid transfer direction";
        if (!container(args.container, allow)) return "Invalid transfer container";
      } else if (!slot(args.source, allow) || !slot(args.destination, allow)) {
        return "Invalid transfer source or destination slot";
      }
      if (args.container !== undefined && !container(args.container, allow)) return "Invalid transfer container";
      if ((args.direction !== undefined || args.item !== undefined) && !item(args.item, allow)) return "Invalid transfer item";
      if (args.count === undefined) return "Missing transfer count";
      break;
    }
    case "context__workspace": {
      if (!["create", "select", "read", "update", "suspend", "close", "list"].includes(String(args.operation ?? args.op ?? args.action))) return "Invalid workspace operation";
      for (const key of ["anchors", "addAnchors"]) {
        const value = args[key];
        if (value !== undefined && (!Array.isArray(value) || value.length > 12)) return key + " must be an array of at most 12 items";
      }
      if (args.removeConstraintIds !== undefined
        && (!Array.isArray(args.removeConstraintIds) || args.removeConstraintIds.some(id => !text(id)))) {
        return "removeConstraintIds must be an array of non-empty strings";
      }
      return undefined;
    }
  }
  if (args.count !== undefined && !deferred(args.count, allow)
    && (!bounded(args.count, 1, 4096) || !Number.isInteger(args.count))) return "Invalid count";
  for (const key of ["source", "destination", "cursorReturnSlot"]) {
    if (args[key] !== undefined && !slot(args[key], allow)) return "Invalid " + key + " slot";
  }
  return undefined;
}

function skillName(args: Args): string | undefined {
  const name = args.skill ?? args.action ?? args.name;
  if (text(name)) return name;
  if (record(name) && text(name.skillId)) return name.skillId;
  return undefined;
}

function referenceError(value: unknown, previous: ReadonlySet<string>, dataflow = false): string | undefined {
  if (typeof value === "string" && value.includes("$steps.")) {
    const id = reference.exec(value)?.[1];
    return id !== undefined && previous.has(id) ? undefined : "Invalid reference to an earlier step: " + value;
  }
  if (Array.isArray(value)) {
    for (const entry of value as unknown[]) {
      const error = referenceError(entry, previous, dataflow);
      if (error) return error;
    }
  }
  if (record(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (((key === "stepId" || key === "fromStepId") && dataflow) || key === "step" && Object.hasOwn(value, "path")) {
        if (typeof entry !== "string" || !previous.has(entry)) return "Invalid reference to an earlier step";
      } else {
        const error = referenceError(entry, previous, dataflow || key === "dataflow");
        if (error) return error;
      }
    }
  }
  return undefined;
}

function validate(tool: string, args: Args): string | undefined {
  if (tool === "skill__execute") {
    const extra = unknownField(args, "skill action name inputs args arguments thought focusRef");
    if (extra !== undefined) return "Unknown field: " + extra;
    const name = skillName(args);
    const inputs = args.inputs ?? args.args ?? args.arguments ?? {};
    return name && record(inputs) ? actionError(name, inputs) : "Expected skill name and object inputs";
  }
  if (tool !== "skill__sequence") return actionError(tool, args);
  const extra = unknownField(args, "steps limits focusRef thought");
  if (extra !== undefined) return "Unknown field: " + extra;
  if (!Array.isArray(args.steps) || args.steps.length === 0) return "Expected non-empty steps";
  const previous = new Set<string>();
  for (const step of args.steps as unknown[]) {
    if (!record(step)) return "Invalid sequence step";
    const field = unknownField(step, "id callId skill action name inputs args arguments dataflow condition when");
    if (field !== undefined) return "Unknown step field: " + field;
    const id = step.id ?? step.callId;
    const name = skillName(step);
    const inputs = step.inputs ?? step.args ?? step.arguments ?? {};
    if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id) || previous.has(id) || !name || !record(inputs)) return "Invalid or duplicate step id or skill inputs";
    const dataflow = referenceError(step, previous);
    if (dataflow) return id + ": " + dataflow;
    const error = actionError(name, inputs, true);
    if (error) return id + ": " + error;
    previous.add(id);
  }
  return undefined;
}

export function validateMinecraftAdapterCall(toolName: string, args: Args): { ok: boolean; error?: string } {
  const error = validate(toolName, args);
  return error === undefined ? { ok: true } : { ok: false, error };
}
