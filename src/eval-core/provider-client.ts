import type { MindMessage, ModelProviderClient, ModelResponse, ReasoningRequest, ServiceTier, ToolCall } from "./types.ts";

export interface OpenAiProviderClientOptions {
  id: string;
  baseUrl: string;
  apiKey?: string;
  apiMode?: "responses" | "chat_completions";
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
  const lastUserIndex = includeTrailingReasoningContent
    ? messages.findLastIndex(message => message.role === "user")
    : -1;
  return messages.map((message, index) => ({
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

export function createBenchmarkProviderClient(options: OpenAiProviderClientOptions): ModelProviderClient {
  const endpoint = new URL(options.baseUrl);
  const responses = (options.apiMode ?? (endpoint.hostname.toLowerCase() === "api.openai.com" ? "responses" : "chat_completions")) === "responses";
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + (responses ? "/responses" : "/chat/completions");
  const headers = new Headers({ "content-type": "application/json" });
  if (options.apiKey) headers.set("authorization", `Bearer ${options.apiKey}`);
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
      const body = {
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
        return fetchRequest(endpoint, {
          method: "POST", headers, signal: requestSignal, body: JSON.stringify({ ...body, service_tier: tier }),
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
      if (!response.ok) throw new Error(`${options.id} HTTP ${response.status}: ${await response.text()}`);
      return { ...parseResponse(await response.json(), responses), flexFallbackFrom };
    },
  };
}
