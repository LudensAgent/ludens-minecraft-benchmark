import type { MindMessage, ModelProviderClient, ModelResponse, ReasoningRequest, ServiceTier, ToolCall } from "./types.ts";

export interface OpenAiProviderClientOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  apiMode?: "responses" | "chat_completions" | "anthropic_messages" | "gemini_generate_content";
  promptCacheKey?: boolean;
  serviceTier?: ServiceTier;
  reasoningDialect?: "openai" | "deepseek";
  defaultReasoning?: ReasoningRequest | null;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
  fetch?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

type InputTextPart = { type: "input_text"; text: string; prompt_cache_breakpoint?: { mode: "explicit" } };

type ResponsesInputItem =
  | { role: "system" | "user" | "assistant"; content: string | InputTextPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id?: string; output: string | InputTextPart[] };

function responsesInput(messages: readonly MindMessage[], cacheEnabled: boolean): ResponsesInputItem[] {
  const isContext = (message?: MindMessage) =>
    message?.role === "user" && message.content?.startsWith("<runtime_context>\n");
  const hasTail = cacheEnabled && isContext(messages.at(-1));
  const anchor = hasTail ? messages.findLastIndex((message, index) => index < messages.length - 1 && isContext(message)) : -1;
  const input: ResponsesInputItem[] = [];
  let eligiblePart: InputTextPart | undefined;

  for (const [index, message] of messages.entries()) {
    if (eligiblePart && (index === messages.length - 1 || index === anchor)) {
      eligiblePart.prompt_cache_breakpoint = { mode: "explicit" };
    }
    const content = message.content ?? "";
    if (message.role === "assistant") {
      if (content || !message.toolCalls?.length) input.push({ role: "assistant", content });
      input.push(...(message.toolCalls ?? []).map(call => ({
        type: "function_call" as const, call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments),
      })));
    } else {
      eligiblePart = hasTail ? { type: "input_text", text: content } : undefined;
      const body = eligiblePart ? [eligiblePart] : content;
      input.push(message.role === "tool"
        ? { type: "function_call_output", call_id: message.toolCallId, output: body }
        : { role: message.role, content: body });
    }
  }
  return input;
}

function chatMessages(messages: readonly MindMessage[], includeTrailingReasoningContent: boolean) {
  const normalized: MindMessage[] = [];
  for (const message of messages) {
    if (message.role === "system" && normalized.length > 0 && normalized.every(item => item.role === "system")) {
      const prev = normalized[0]!;
      const parts = [prev.content ?? "", message.content ?? ""].filter(part => part.length > 0);
      normalized[0] = { ...prev, content: parts.join("\n\n") };
      continue;
    }
    normalized.push(message);
  }
  const lastUserIndex = includeTrailingReasoningContent
    ? normalized.findLastIndex(message => message.role === "user")
    : -1;
  return normalized.map((message, index) => ({
    role: message.role,
    content: message.content ?? (message.role === "assistant" && message.toolCalls?.length ? null : ""),
    tool_call_id: message.role === "tool" ? message.toolCallId : undefined,
    tool_calls: message.role === "assistant" ? message.toolCalls?.map(call => ({
      id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    })) : undefined,
    ...(includeTrailingReasoningContent && message.role === "assistant" && index > lastUserIndex
      ? { reasoning_content: "" }
      : {}),
  }));
}

function parseToolCall(id: unknown, name: unknown, rawArguments: unknown): ToolCall {
  if (typeof id !== "string" || typeof name !== "string") throw new Error("Invalid provider tool call identity");
  if (typeof rawArguments === "string") {
    try {
      const args: unknown = JSON.parse(rawArguments);
      if (isRecord(args)) return { id, name, arguments: args };
    } catch {
      return { id, name, arguments: {}, argumentsError: "Malformed JSON" };
    }
  }
  return { id, name, arguments: {}, argumentsError: "Expected a JSON object" };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function responseUsage(value: unknown, responses: boolean) {
  if (!isRecord(value)) return undefined;
  const input = value[responses ? "input_tokens_details" : "prompt_tokens_details"];
  const output = value[responses ? "output_tokens_details" : "completion_tokens_details"];
  const inputTokens = tokenCount(value[responses ? "input_tokens" : "prompt_tokens"]);
  const outputTokens = tokenCount(value[responses ? "output_tokens" : "completion_tokens"]);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheReadTokens = tokenCount(isRecord(input) ? input.cached_tokens : undefined)
    ?? (responses ? undefined : tokenCount(value.prompt_cache_hit_tokens));
  const cacheWriteTokens = tokenCount(isRecord(input) ? input.cache_write_tokens : undefined);
  const reasoningTokens = tokenCount(isRecord(output) ? output.reasoning_tokens : undefined);

  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function parseResponse(value: unknown, responses: boolean): ModelResponse {
  if (!isRecord(value)) throw new Error("Invalid provider response");
  let text: string | undefined;
  let toolCalls: ToolCall[];
  if (responses) {
    if (!Array.isArray(value.output)) throw new Error("Provider response is missing output");
    const output = records(value.output);
    const parts = output.filter(item => item.type === "message")
      .flatMap(item => records(item.content))
      .filter(part => part.type === "output_text" && typeof part.text === "string");
    if (parts.length) text = parts.map(part => part.text).join("");
    toolCalls = output.filter(item => item.type === "function_call")
      .map(call => parseToolCall(call.call_id, call.name, call.arguments));
  } else {
    const message = records(value.choices)[0]?.message;
    if (!isRecord(message)) throw new Error("Provider response is missing a choice message");
    text = typeof message.content === "string" ? message.content : undefined;
    toolCalls = records(message.tool_calls).map(call => {
      if (!isRecord(call.function)) throw new Error("Invalid provider tool call");
      return parseToolCall(call.id, call.function.name, call.function.arguments);
    });
  }
  const tier = value.service_tier;
  return {
    text,
    toolCalls,
    usage: responseUsage(value.usage, responses),
    executedModel: typeof value.model === "string" ? value.model : undefined,
    serviceTier: tier === "auto" || tier === "default" || tier === "flex" || tier === "priority" ? tier : undefined,
  };
}

type AnthropicCacheControl = { type: "ephemeral" };
type AnthropicContentBlock =
  | { type: "text"; text: string; cache_control?: AnthropicCacheControl }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; cache_control?: AnthropicCacheControl }
  | { type: "tool_result"; tool_use_id: string; content: string; cache_control?: AnthropicCacheControl };

type AnthropicMessage = {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
};

function anthropicPayload(
  messages: readonly MindMessage[],
  tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[] | undefined,
  cacheEnabled: boolean,
) {
  const systemBlocks: Array<{ type: "text"; text: string; cache_control?: AnthropicCacheControl }> = [];
  const converted: AnthropicMessage[] = [];
  const contextBlockRefs: Array<{ msgIndex: number; blockIndex: number }> = [];

  const pushBlock = (role: "user" | "assistant", block: AnthropicContentBlock) => {
    const last = converted.at(-1);
    if (last && last.role === role) {
      last.content.push(block);
    } else {
      converted.push({ role, content: [block] });
    }
    return { msgIndex: converted.length - 1, blockIndex: converted.at(-1)!.content.length - 1 };
  };

  for (const message of messages) {
    const content = message.content ?? "";
    if (message.role === "system") {
      if (content) systemBlocks.push({ type: "text", text: content });
      continue;
    }
    if (message.role === "assistant") {
      let pushed = false;
      if (content) {
        pushBlock("assistant", { type: "text", text: content });
        pushed = true;
      }
      for (const call of message.toolCalls ?? []) {
        pushBlock("assistant", { type: "tool_use", id: call.id, name: call.name, input: call.arguments });
        pushed = true;
      }
      if (!pushed) pushBlock("assistant", { type: "text", text: " " });
      continue;
    }
    if (message.role === "tool") {
      pushBlock("user", { type: "tool_result", tool_use_id: message.toolCallId ?? "", content });
      continue;
    }
    const ref = pushBlock("user", { type: "text", text: content || " " });
    if (content.startsWith("<runtime_context>\n")) contextBlockRefs.push(ref);
  }

  if (cacheEnabled) {
    if (systemBlocks.length > 0) {
      systemBlocks.at(-1)!.cache_control = { type: "ephemeral" };
    }
    const flatBlocks = converted.flatMap((msg, msgIndex) =>
      msg.content.map((block, blockIndex) => ({ msgIndex, blockIndex, block })),
    );
    const markBefore = (target: { msgIndex: number; blockIndex: number }) => {
      const idx = flatBlocks.findIndex(item => item.msgIndex === target.msgIndex && item.blockIndex === target.blockIndex);
      if (idx > 0) flatBlocks[idx - 1]!.block.cache_control = { type: "ephemeral" };
    };
    const tail = contextBlockRefs.at(-1);
    const prev = contextBlockRefs.length >= 2 ? contextBlockRefs.at(-2) : undefined;
    if (tail) markBefore(tail);
    if (prev) markBefore(prev);
  }

  const anthropicTools = tools?.length
    ? tools.map((tool, index, arr) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
      ...(cacheEnabled && index === arr.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
    }))
    : undefined;

  return {
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages: converted,
    ...(anthropicTools ? { tools: anthropicTools } : {}),
  };
}

function parseAnthropicResponse(value: unknown): ModelResponse {
  if (!isRecord(value)) throw new Error("Invalid provider response");
  if (!Array.isArray(value.content)) throw new Error("Anthropic response is missing content");
  const blocks = records(value.content);
  const textParts = blocks
    .filter(block => block.type === "text" && typeof block.text === "string")
    .map(block => block.text as string);
  const text = textParts.length ? textParts.join("") : undefined;
  const toolCalls: ToolCall[] = blocks
    .filter(block => block.type === "tool_use")
    .map(block => {
      if (typeof block.id !== "string" || typeof block.name !== "string") {
        throw new Error("Invalid Anthropic tool_use identity");
      }
      if (isRecord(block.input)) return { id: block.id, name: block.name, arguments: block.input };
      return { id: block.id, name: block.name, arguments: {}, argumentsError: "Expected a JSON object" };
    });

  let usage: ModelResponse["usage"];
  if (isRecord(value.usage)) {
    const rawInput = tokenCount(value.usage.input_tokens);
    const outputTokens = tokenCount(value.usage.output_tokens);
    if (rawInput !== undefined && outputTokens !== undefined) {
      const cacheReadTokens = tokenCount(value.usage.cache_read_input_tokens);
      const cacheWriteTokens = tokenCount(value.usage.cache_creation_input_tokens);
      const outDetails = value.usage.output_tokens_details;
      const reasoningTokens = tokenCount(isRecord(outDetails) ? outDetails.thinking_tokens : undefined);
      usage = {
        inputTokens: rawInput + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
        outputTokens,
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
        ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      };
    }
  }

  const tier = value.service_tier;
  return {
    text,
    toolCalls,
    usage,
    executedModel: typeof value.model === "string" ? value.model : undefined,
    serviceTier: tier === "auto" || tier === "default" || tier === "flex" || tier === "priority"
      ? tier
      : tier === "standard" ? "default" : undefined,
  };
}

type GeminiPart =
  | { text: string }
  | { functionCall: { name: string; args: Record<string, unknown> }; thoughtSignature: string }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

type GeminiContent = {
  role: "user" | "model";
  parts: GeminiPart[];
};

const GEMINI_SYNTHETIC_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
const SIMPLE_ALT_PATTERN = /^\^\(([A-Za-z0-9_]+(?:\|[A-Za-z0-9_]+)*)\)\$$/;

function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "patternProperties") continue;
    out[key] = sanitizeGeminiSchema(value);
  }
  if (isRecord(schema.patternProperties)) {
    const props = isRecord(out.properties) ? { ...out.properties } : {};
    const remaining: Record<string, unknown> = {};
    for (const [pattern, sub] of Object.entries(schema.patternProperties)) {
      const match = SIMPLE_ALT_PATTERN.exec(pattern);
      if (match) {
        const sanitizedSub = sanitizeGeminiSchema(sub);
        for (const name of match[1]!.split("|")) {
          if (!Object.hasOwn(props, name)) props[name] = sanitizedSub;
        }
      } else {
        remaining[pattern] = sanitizeGeminiSchema(sub);
      }
    }
    if (Object.keys(props).length > 0) out.properties = props;
    if (Object.keys(remaining).length > 0) out.patternProperties = remaining;
  }
  return out;
}

function geminiPayload(
  messages: readonly MindMessage[],
  tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[] | undefined,
) {
  const systemParts: Array<{ text: string }> = [];
  const contents: GeminiContent[] = [];
  const toolNameById = new Map<string, string>();
  let lastKind: "model" | "user-tool" | "user-text" | undefined;

  const pushPart = (role: "user" | "model", kind: "model" | "user-tool" | "user-text", part: GeminiPart) => {
    const last = contents.at(-1);
    if (last && last.role === role && lastKind === kind) {
      last.parts.push(part);
    } else {
      contents.push({ role, parts: [part] });
      lastKind = kind;
    }
  };

  for (const message of messages) {
    const content = message.content ?? "";
    if (message.role === "system") {
      if (content) systemParts.push({ text: content });
      continue;
    }
    if (message.role === "assistant") {
      let pushed = false;
      if (content) {
        pushPart("model", "model", { text: content });
        pushed = true;
      }
      for (const call of message.toolCalls ?? []) {
        toolNameById.set(call.id, call.name);
        pushPart("model", "model", {
          functionCall: { name: call.name, args: call.arguments },
          thoughtSignature: GEMINI_SYNTHETIC_THOUGHT_SIGNATURE,
        });
        pushed = true;
      }
      if (!pushed) pushPart("model", "model", { text: " " });
      continue;
    }
    if (message.role === "tool") {
      const callId = message.toolCallId ?? "";
      const name = toolNameById.get(callId) ?? "tool";
      pushPart("user", "user-tool", {
        functionResponse: {
          name,
          response: { result: content },
        },
      });
      continue;
    }
    pushPart("user", "user-text", { text: content || " " });
  }
  if (contents[0]?.role === "model") {
    contents.unshift({ role: "user", parts: [{ text: "Session resumed." }] });
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
    ...(tools?.length ? {
      tools: [{
        functionDeclarations: tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          parametersJsonSchema: sanitizeGeminiSchema(tool.parameters),
        })),
      }],
    } : {}),
  };
}

function parseGeminiResponse(value: unknown): ModelResponse {
  if (!isRecord(value)) throw new Error("Invalid provider response");
  if (!Array.isArray(value.candidates) || value.candidates.length === 0) {
    throw new Error("Gemini response is missing candidates");
  }
  const candidate = records(value.candidates)[0];
  const content = candidate && isRecord(candidate.content) ? candidate.content : undefined;
  const parts = content ? records(content.parts) : [];
  const textParts = parts
    .filter(part => part.thought !== true && typeof part.text === "string")
    .map(part => part.text as string);
  const text = textParts.length ? textParts.join("") : undefined;
  const toolCalls: ToolCall[] = [];
  for (const [index, part] of parts.entries()) {
    if (!isRecord(part.functionCall)) continue;
    const fc = part.functionCall;
    if (typeof fc.name !== "string") throw new Error("Invalid Gemini functionCall identity");
    const id = typeof fc.id === "string" && fc.id ? fc.id : `gemini_call_${index}`;
    if (fc.args === undefined) {
      toolCalls.push({ id, name: fc.name, arguments: {} });
    } else if (isRecord(fc.args)) {
      toolCalls.push({ id, name: fc.name, arguments: fc.args });
    } else {
      toolCalls.push({ id, name: fc.name, arguments: {}, argumentsError: "Expected a JSON object" });
    }
  }

  let usage: ModelResponse["usage"];
  if (isRecord(value.usageMetadata)) {
    const inputTokens = tokenCount(value.usageMetadata.promptTokenCount);
    const candidatesTokens = tokenCount(value.usageMetadata.candidatesTokenCount) ?? 0;
    const reasoningTokens = tokenCount(value.usageMetadata.thoughtsTokenCount);
    if (inputTokens !== undefined && (value.usageMetadata.candidatesTokenCount !== undefined || reasoningTokens !== undefined)) {
      const cacheReadTokens = tokenCount(value.usageMetadata.cachedContentTokenCount);
      usage = {
        inputTokens,
        outputTokens: candidatesTokens + (reasoningTokens ?? 0),
        ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
        ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      };
    }
  }

  return {
    text,
    toolCalls,
    usage,
    executedModel: typeof value.modelVersion === "string" ? value.modelVersion : undefined,
  };
}

export function createBenchmarkProviderClient(options: OpenAiProviderClientOptions): ModelProviderClient {
  const baseEndpoint = new URL(options.baseUrl);
  const host = baseEndpoint.hostname.toLowerCase();
  const resolvedMode = options.apiMode
    ?? (host === "api.openai.com"
      ? "responses"
      : host === "api.anthropic.com"
        ? "anthropic_messages"
        : host === "generativelanguage.googleapis.com" || host === "aiplatform.googleapis.com" || host.endsWith("-aiplatform.googleapis.com") || host.endsWith(".rep.googleapis.com")
          ? "gemini_generate_content"
          : "chat_completions");
  const responses = resolvedMode === "responses";
  const anthropic = resolvedMode === "anthropic_messages";
  const gemini = resolvedMode === "gemini_generate_content";
  const basePath = baseEndpoint.pathname.replace(/\/+$/, "");
  const endpoint = new URL(baseEndpoint.href);
  if (!gemini) {
    endpoint.pathname = basePath + (responses ? "/responses" : anthropic ? "/messages" : "/chat/completions");
  }
  const headers = new Headers({ "content-type": "application/json" });
  if (anthropic) {
    if (options.apiKey) headers.set("x-api-key", options.apiKey);
    headers.set("anthropic-version", "2023-06-01");
  } else if (gemini) {
    if (options.apiKey) headers.set("x-goog-api-key", options.apiKey);
  } else if (options.apiKey) {
    headers.set("authorization", `Bearer ${options.apiKey}`);
  }
  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) headers.set(name, value);
  const fetchRequest = options.fetch ?? fetch;
  const unsupportedFlexModels = new Set<string>();

  return {
    async generate(request, signal) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const model = request.model ?? options.id;
      const reasoning = request.reasoning ?? options.defaultReasoning;
      const effort = reasoning?.enabled ? reasoning.effort : undefined;
      const deepseek = options.reasoningDialect === "deepseek";
      const requestedTier = responses ? request.serviceTier ?? options.serviceTier : undefined;
      const memoizedFallback = requestedTier === "flex" && unsupportedFlexModels.has(model);
      const serviceTier = memoizedFallback ? undefined : requestedTier;
      const requestEndpoint = gemini
        ? (() => {
          const url = new URL(baseEndpoint.href);
          url.pathname = `${basePath}/models/${encodeURIComponent(model)}:generateContent`;
          return url;
        })()
        : endpoint;
      const geminiGenConfig: Record<string, unknown> = {};
      if (gemini) {
        if (request.temperature !== undefined) geminiGenConfig.temperature = request.temperature;
        if (request.maxOutputTokens !== undefined) geminiGenConfig.maxOutputTokens = request.maxOutputTokens;
        if (effort !== undefined) geminiGenConfig.thinkingConfig = { thinkingLevel: effort.toUpperCase() };
      }
      const body = anthropic
        ? {
          model,
          max_tokens: request.maxOutputTokens ?? 1024,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...anthropicPayload(request.messages, request.tools, options.promptCacheKey === true),
          ...(effort === undefined ? {} : { output_config: { effort } }),
        }
        : gemini
          ? {
            ...geminiPayload(request.messages, request.tools),
            ...(Object.keys(geminiGenConfig).length > 0 ? { generationConfig: geminiGenConfig } : {}),
          }
          : {
            model,
            temperature: request.temperature,
            ...(responses ? {
              input: responsesInput(request.messages, options.promptCacheKey === true),
              store: false,
              ...(request.tools?.length ? {
                tools: request.tools.map(tool => ({ type: "function", ...tool, strict: false })),
                tool_choice: "auto",
              } : {}),
              max_output_tokens: request.maxOutputTokens,
              reasoning: effort === undefined ? undefined : { effort },
              prompt_cache_key: options.promptCacheKey && request.sessionId
                ? `${request.sessionId}:${model}:${reasoning?.enabled ? "thinking" : "plain"}` : undefined,
            } : {
              messages: chatMessages(request.messages, deepseek && reasoning?.enabled === true),
              tools: request.tools?.map(tool => ({ type: "function", function: tool })),
              [deepseek ? "max_tokens" : "max_completion_tokens"]: request.maxOutputTokens,
              reasoning_effort: effort,
              thinking: deepseek && reasoning
                ? { type: reasoning.enabled ? "enabled" : "disabled" } : undefined,
            }),
          };

      const send = (tier?: ServiceTier) => {
        requestSignal.throwIfAborted();
        return fetchRequest(requestEndpoint, {
          method: "POST",
          headers,
          signal: requestSignal,
          body: JSON.stringify(anthropic || gemini ? body : { ...body, service_tier: tier }),
        });
      };

      let response = await send(serviceTier);
      let flexFallbackFrom = memoizedFallback ? "400" : undefined;
      if (serviceTier === "flex" && [400, 429, 503].includes(response.status)) {
        if (response.status === 400) {
          const error = await response.text();
          if (!/service_tier/i.test(error)) throw new Error(`${options.id} HTTP 400: ${error}`);
          unsupportedFlexModels.add(model);
        } else {
          void response.body?.cancel().catch(() => {});
        }
        flexFallbackFrom = String(response.status);
        response = await send();
      }
      for (let attempt = 0; attempt < 4 && response.status === 429 && serviceTier !== "flex"; attempt++) {
        void response.body?.cancel().catch(() => {});
        const retryAfter = Number(response.headers.get("retry-after"));
        const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 30_000)
          : Math.min(4000 * (attempt + 1), 20_000);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          requestSignal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(requestSignal.reason);
          }, { once: true });
        });
        response = await send(serviceTier);
      }
      if (!response.ok) throw new Error(`${options.id} HTTP ${response.status}: ${await response.text()}`);
      const json: unknown = await response.json();
      const parsed = anthropic
        ? parseAnthropicResponse(json)
        : gemini
          ? parseGeminiResponse(json)
          : parseResponse(json, responses);
      return { ...parsed, flexFallbackFrom };
    },
  };
}
