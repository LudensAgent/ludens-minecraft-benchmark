import assert from "node:assert/strict";
import test from "node:test";
import { createBenchmarkProviderClient } from "../../src/eval-core/provider-client.ts";
import type { MindMessage } from "../../src/eval-core/types.ts";

test("Responses marks both stable prefixes and keeps them the same when the live context changes", async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = createBenchmarkProviderClient({
    id: "openai", baseUrl: "https://API.OPENAI.COM/v1/", apiKey: "fixture",
    promptCacheKey: true, defaultReasoning: { enabled: true, effort: "high" },
    fetch: async (url, options) => {
      assert.equal(String(url), "https://api.openai.com/v1/responses");
      assert.equal(new Headers(options?.headers).get("authorization"), "Bearer fixture");
      bodies.push(JSON.parse(String(options?.body)));
      return Response.json({
        model: "snapshot", service_tier: "flex",
        output: [
          { type: "message", content: [{ type: "output_text", text: "hello" }] },
          { type: "function_call", call_id: "ok", name: "move", arguments: '{"x":1}' },
          { type: "function_call", call_id: "bad", name: "move", arguments: "[" },
          { type: "function_call", call_id: "array", name: "move", arguments: "[]" },
        ],
        usage: { input_tokens: 200, output_tokens: 20, input_tokens_details: { cached_tokens: 150, cache_write_tokens: 50 }, output_tokens_details: { reasoning_tokens: 10 } },
      });
    },
  });
  const stable: MindMessage[] = [
    { role: "system", content: "base" },
    { role: "assistant", content: "ready", toolCalls: [{ id: "first", name: "move", arguments: { x: 2 } }] },
    { role: "user", content: "stable request" },
    { role: "user", content: "<runtime_context>\nepoch" },
    { role: "tool", toolCallId: "first", content: "receipt" },
    { role: "assistant", content: "done" },
  ];
  for (const tail of ["current", "changed", "system-only"]) {
    const response = await provider.generate({
      model: "model", sessionId: "run",
      messages: [...(tail === "system-only" ? stable.slice(0, 1) : stable), { role: "user", content: "<runtime_context>\n" + tail }],
      tools: [{ name: "move", description: "Move", parameters: { type: "object" } }],
    });
    assert.equal(response.text, "hello");
    assert.deepEqual(response.toolCalls?.[0], { id: "ok", name: "move", arguments: { x: 1 } });
    assert.ok(response.toolCalls?.[1]?.argumentsError);
    assert.ok(response.toolCalls?.[2]?.argumentsError);
    assert.equal(response.executedModel, "snapshot");
    assert.equal(response.serviceTier, "flex");
    assert.deepEqual(response.usage, { inputTokens: 200, outputTokens: 20, cacheReadTokens: 150, cacheWriteTokens: 50, reasoningTokens: 10 });
  }
  const [first, second] = bodies;
  assert.ok(first && second);
  const input = first.input as unknown[];
  assert.deepEqual(input.slice(0, -1), (second.input as unknown[]).slice(0, -1));
  assert.notDeepEqual(input.at(-1), (second.input as unknown[]).at(-1));
  assert.equal(first.prompt_cache_key, "run:model:thinking");
  assert.deepEqual(first.reasoning, { effort: "high" });
  assert.equal(first.store, false);
  assert.equal(first.tool_choice, "auto");
  assert.deepEqual(first.tools, [{ type: "function", name: "move", description: "Move", parameters: { type: "object" }, strict: false }]);
  const breakpoint = { mode: "explicit" };
  assert.deepEqual(input, [
    { role: "system", content: [{ type: "input_text", text: "base" }] },
    { role: "assistant", content: "ready" },
    { type: "function_call", call_id: "first", name: "move", arguments: '{"x":2}' },
    { role: "user", content: [{ type: "input_text", text: "stable request", prompt_cache_breakpoint: breakpoint }] },
    { role: "user", content: [{ type: "input_text", text: "<runtime_context>\nepoch" }] },
    { type: "function_call_output", call_id: "first", output: [{ type: "input_text", text: "receipt", prompt_cache_breakpoint: breakpoint }] },
    { role: "assistant", content: "done" },
    { role: "user", content: [{ type: "input_text", text: "<runtime_context>\ncurrent" }] },
  ]);
  assert.deepEqual(bodies[2]?.input, [
    { role: "system", content: [{ type: "input_text", text: "base", prompt_cache_breakpoint: breakpoint }] },
    { role: "user", content: [{ type: "input_text", text: "<runtime_context>\nsystem-only" }] },
  ]);
});

for (const status of [429, 503, 400]) {
  test(`Flex retries HTTP ${status} once and only memoizes unsupported models`, async () => {
    const requests: { model: string; service_tier?: string }[] = [];
    const provider = createBenchmarkProviderClient({
      id: "provider", baseUrl: "https://example.test/v1", apiMode: "responses", serviceTier: "flex",
      fetch: async (_, options) => {
        const body = JSON.parse(String(options?.body));
        requests.push(body);
        if (body.service_tier === "flex" && body.model === "first") {
          return new Response(status === 400 ? "Unsupported field service_tier" : "Unavailable", { status });
        }
        return Response.json({ output: [] });
      },
    });
    for (let index = 0; index < 2; index++) {
      const result = await provider.generate({ model: "first", messages: [] });
      assert.equal(result.flexFallbackFrom, String(status));
    }
    await provider.generate({ model: "second", messages: [] });
    assert.deepEqual(requests.map(body => [body.model, body.service_tier]), [
      ["first", "flex"], ["first", undefined],
      ...(status === 400 ? [] : [["first", "flex"]]), ["first", undefined], ["second", "flex"],
    ]);
  });
}

test("Flex does not retry unrelated HTTP 400, and stops after one unsuccessful fallback", async () => {
  const statuses = [400, 503, 503];
  const provider = createBenchmarkProviderClient({
    id: "provider", baseUrl: "https://api.openai.com/v1", serviceTier: "flex",
    fetch: async () => new Response("invalid model", { status: statuses.shift() }),
  });
  await assert.rejects(provider.generate({ messages: [] }), /HTTP 400: invalid model/);
  await assert.rejects(provider.generate({ messages: [] }), /HTTP 503: invalid model/);
  assert.equal(statuses.length, 0);
});

for (const deepseek of [false, true]) {
  test(`Chat Completions maps tools, usage and output budgets (DeepSeek: ${deepseek})`, async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = createBenchmarkProviderClient({
      id: "provider", baseUrl: "https://example.test/v1", extraHeaders: { "X-Trace": "bench" }, serviceTier: "flex",
      reasoningDialect: deepseek ? "deepseek" : "openai", defaultReasoning: { enabled: true, effort: "high" },
      fetch: async (url, options) => {
        assert.equal(String(url), "https://example.test/v1/chat/completions");
        assert.equal(new Headers(options?.headers).get("x-trace"), "bench");
        bodies.push(JSON.parse(String(options?.body)));
        return Response.json({
          choices: [{ message: { content: "chat", tool_calls: [{ id: "next", function: { name: "move", arguments: "{}" } }] } }],
          usage: {
            prompt_tokens: 99, completion_tokens: 6, completion_tokens_details: { reasoning_tokens: 3 },
            ...(deepseek ? { prompt_cache_hit_tokens: 50 } : { prompt_tokens_details: { cached_tokens: 50 } }),
          },
        });
      },
    });
    const request = {
      maxOutputTokens: 200,
      tools: [{ name: "move", description: "Move", parameters: {} }],
      messages: [
        { role: "assistant", toolCalls: [{ id: "earlier", name: "move", arguments: {} }] },
        { role: "tool", toolCallId: "earlier", content: "moved" },
      ] satisfies MindMessage[],
    };
    const response = await provider.generate(request);
    await provider.generate({ ...request, reasoning: { enabled: false }, serviceTier: "priority" });
    assert.equal(bodies.length, 2);
    for (const body of bodies) assert.equal(Object.hasOwn(body, "service_tier"), false);
    assert.equal(response.text, "chat");
    assert.deepEqual(response.usage, { inputTokens: 99, outputTokens: 6, cacheReadTokens: 50, reasoningTokens: 3 });
    assert.deepEqual(response.toolCalls, [{ id: "next", name: "move", arguments: {} }]);
    const body = bodies[0]!;
    assert.equal(body[deepseek ? "max_tokens" : "max_completion_tokens"], 200);
    assert.equal(body.reasoning_effort, "high");
    assert.deepEqual(body.thinking, deepseek ? { type: "enabled" } : undefined);
    assert.deepEqual(bodies[1]?.thinking, deepseek ? { type: "disabled" } : undefined);
    assert.deepEqual(body.messages, [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "earlier", type: "function", function: { name: "move", arguments: "{}" } }],
        ...(deepseek ? { reasoning_content: "" } : {}),
      },
      { role: "tool", content: "moved", tool_call_id: "earlier" },
    ]);
    assert.deepEqual(bodies[1]?.messages, [
      { role: "assistant", content: null, tool_calls: [{ id: "earlier", type: "function", function: { name: "move", arguments: "{}" } }] },
      { role: "tool", content: "moved", tool_call_id: "earlier" },
    ]);
    assert.deepEqual(body.tools, [{ type: "function", function: request.tools[0] }]);
  });
}

test("DeepSeek thinking attaches reasoning_content only to assistant turns after the last user message", async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = createBenchmarkProviderClient({
    id: "deepseek", baseUrl: "https://example.test/v1", reasoningDialect: "deepseek",
    defaultReasoning: { enabled: true, effort: "low" },
    fetch: async (_, options) => {
      bodies.push(JSON.parse(String(options?.body)));
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    },
  });
  await provider.generate({
    messages: [
      { role: "system", content: "sys" },
      { role: "assistant", content: "earlier-turn", toolCalls: [{ id: "t1", name: "move", arguments: {} }] },
      { role: "tool", toolCallId: "t1", content: "r1" },
      { role: "user", content: "latest user turn" },
      { role: "assistant", content: null, toolCalls: [{ id: "t2", name: "move", arguments: {} }] },
      { role: "tool", toolCallId: "t2", content: "r2" },
    ],
  });
  const messages = bodies[0]?.messages as Record<string, unknown>[];
  assert.equal(Object.hasOwn(messages[1]!, "reasoning_content"), false);
  assert.equal(messages[4]?.reasoning_content, "");
});

test("provider forwards caller cancellation and enforces its deadline", async () => {
  const controller = new AbortController();
  let calls = 0;
  const provider = createBenchmarkProviderClient({
    id: "provider", baseUrl: "https://example.test/", timeoutMs: 20,
    fetch: async (_, options) => {
      calls++;
      const signal = options?.signal;
      assert.ok(signal);
      return new Promise((_, reject) => {
        // AbortSignal.timeout uses an unreferenced timer.
        const keepAlive = setTimeout(() => reject(new Error("Test deadline expired")), 1000);
        signal.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        }, { once: true });
      });
    },
  });
  const request = { messages: [] };
  const inFlight = provider.generate(request, controller.signal);
  controller.abort(new Error("cancel benchmark"));
  await assert.rejects(inFlight, /cancel benchmark/);
  await assert.rejects(provider.generate(request, controller.signal), /cancel benchmark/);
  await assert.rejects(provider.generate(request, new AbortController().signal), { name: "TimeoutError" });
  assert.equal(calls, 2);
});

test("Responses without a runtime tail leaves content unchanged and honors a per-request tier and reasoning override", async () => {
  const provider = createBenchmarkProviderClient({
    id: "provider", baseUrl: "https://api.openai.com/v1", promptCacheKey: true, serviceTier: "flex",
    defaultReasoning: { enabled: true, effort: "high" },
    fetch: async (_, options) => {
      const body = JSON.parse(String(options?.body));
      assert.deepEqual(body.input, [{ role: "user", content: "ordinary" }]);
      assert.equal(body.prompt_cache_key, "run:model:plain");
      assert.equal(body.service_tier, "priority");
      assert.equal(body.reasoning, undefined);
      assert.equal(body.max_output_tokens, 64);
      assert.equal(body.store, false);
      assert.equal(Object.hasOwn(body, "tools"), false);
      assert.equal(Object.hasOwn(body, "tool_choice"), false);
      return Response.json({ service_tier: "priority", output: [], usage: { input_tokens: 0, output_tokens: 0 } });
    },
  });
  for (const tools of [undefined, []]) {
    const result = await provider.generate({
      model: "model", sessionId: "run", serviceTier: "priority", reasoning: { enabled: false },
      maxOutputTokens: 64, messages: [{ role: "user", content: "ordinary" }], tools,
    });
    assert.equal(result.serviceTier, "priority");
    assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0 });
  }
});

test("malformed provider envelopes reject instead of scoring as empty successful replies", async () => {
  for (const [apiMode, response, message] of [
    ["responses", null, /Invalid provider response/],
    ["responses", {}, /missing output/],
    ["chat_completions", { choices: [] }, /missing a choice message/],
    ["anthropic_messages", {}, /missing content/],
    ["gemini_generate_content", {}, /missing candidates/],
  ] as const) {
    const provider = createBenchmarkProviderClient({
      id: "provider", baseUrl: "https://example.test/v1", apiMode,
      fetch: async () => Response.json(response),
    });
    await assert.rejects(provider.generate({ messages: [] }), message);
  }
});

test("Anthropic Messages API merges tool/user turns, caps cache breakpoints, and totals input tokens", async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = createBenchmarkProviderClient({
    id: "anthropic",
    baseUrl: "https://example.test/v1",
    apiKey: "test-key",
    apiMode: "anthropic_messages",
    promptCacheKey: true,
    defaultReasoning: { enabled: true, effort: "low" },
    fetch: async (url, options) => {
      assert.equal(String(url), "https://example.test/v1/messages");
      const headers = new Headers(options?.headers);
      assert.equal(headers.get("x-api-key"), "test-key");
      assert.equal(headers.get("anthropic-version"), "2023-06-01");
      assert.equal(headers.get("authorization"), null);
      bodies.push(JSON.parse(String(options?.body)));
      return Response.json({
        model: "claude-opus-5-5",
        service_tier: "standard",
        content: [
          { type: "text", text: "planning" },
          { type: "tool_use", id: "call_1", name: "skill__execute", input: { skill: "block.mine" } },
        ],
        usage: {
          input_tokens: 120,
          cache_creation_input_tokens: 800,
          cache_read_input_tokens: 9080,
          output_tokens: 55,
          output_tokens_details: { thinking_tokens: 15 },
        },
      });
    },
  });

  const result = await provider.generate({
    model: "claude-opus-5-5",
    maxOutputTokens: 512,
    tools: [
      { name: "skill__execute", description: "Execute skill", parameters: { type: "object", properties: {} } },
    ],
    messages: [
      { role: "system", content: "System instructions" },
      { role: "user", content: "<runtime_context>\nturn 1" },
      { role: "assistant", content: null, toolCalls: [{ id: "prev_1", name: "skill__execute", arguments: { skill: "move" } }] },
      { role: "tool", toolCallId: "prev_1", content: "{\"ok\":true}" },
      { role: "user", content: "<runtime_context>\nturn 2" },
    ],
  });

  assert.equal(result.text, "planning");
  assert.equal(result.serviceTier, "default");
  assert.deepEqual(result.toolCalls, [{ id: "call_1", name: "skill__execute", arguments: { skill: "block.mine" } }]);
  assert.deepEqual(result.usage, {
    inputTokens: 10000,
    outputTokens: 55,
    cacheReadTokens: 9080,
    cacheWriteTokens: 800,
    reasoningTokens: 15,
  });

  const body = bodies[0]!;
  assert.equal(body.max_tokens, 512);
  assert.deepEqual(body.output_config, { effort: "low" });
  const sys = body.system as Array<Record<string, unknown>>;
  assert.deepEqual(sys[0]?.cache_control, { type: "ephemeral" });
  const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.equal(msgs.length, 3);
  assert.deepEqual(msgs.map(m => m.role), ["user", "assistant", "user"]);
  assert.equal(msgs[2]!.content.length, 2);
  assert.equal(msgs[2]!.content[0]?.type, "tool_result");
  assert.deepEqual(msgs[2]!.content[0]?.cache_control, { type: "ephemeral" });
  assert.equal(msgs[2]!.content[1]?.type, "text");
});

test("Gemini generateContent maps tools, synthetic thoughtSignature, thinkingLevel, and sums output+thinking tokens", async () => {
  const bodies: Record<string, unknown>[] = [];
  const provider = createBenchmarkProviderClient({
    id: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: "google-test-key",
    defaultReasoning: { enabled: true, effort: "low" },
    fetch: async (url, options) => {
      assert.equal(String(url), "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent");
      const headers = new Headers(options?.headers);
      assert.equal(headers.get("x-goog-api-key"), "google-test-key");
      assert.equal(headers.get("authorization"), null);
      bodies.push(JSON.parse(String(options?.body)));
      return Response.json({
        modelVersion: "gemini-4-carbon-001",
        candidates: [{
          content: {
            role: "model",
            parts: [
              { thought: true, text: "internal reasoning should be skipped" },
              { text: "mining now" },
              { functionCall: { id: "g_call_1", name: "skill__execute", args: { skill: "block.mine" } } },
            ],
          },
        }],
        usageMetadata: {
          promptTokenCount: 10000,
          cachedContentTokenCount: 8500,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 25,
        },
      });
    },
  });

  const result = await provider.generate({
    model: "gemini-4-carbon",
    maxOutputTokens: 512,
    temperature: 0.2,
    tools: [
      {
        name: "skill__execute",
        description: "Execute skill",
        parameters: {
          type: "object",
          additionalProperties: false,
          patternProperties: { "^(x|y|z)$": { type: "integer" } },
          properties: { expect: { type: "string" } },
          required: ["x", "y", "z", "expect"],
        },
      },
    ],
    messages: [
      { role: "system", content: "System instructions" },
      { role: "user", content: "<runtime_context>\nturn 1" },
      { role: "assistant", content: null, toolCalls: [{ id: "prev_1", name: "skill__execute", arguments: { skill: "move" } }] },
      { role: "tool", toolCallId: "prev_1", content: "{\"ok\":true}" },
      { role: "user", content: "<runtime_context>\nturn 2" },
    ],
  });

  assert.equal(result.text, "mining now");
  assert.equal(result.executedModel, "gemini-4-carbon-001");
  assert.deepEqual(result.toolCalls, [{ id: "g_call_1", name: "skill__execute", arguments: { skill: "block.mine" } }]);
  assert.deepEqual(result.usage, {
    inputTokens: 10000,
    outputTokens: 65,
    cacheReadTokens: 8500,
    reasoningTokens: 25,
  });

  const body = bodies[0]!;
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "System instructions" }] });
  assert.deepEqual(body.generationConfig, {
    temperature: 0.2,
    maxOutputTokens: 512,
    thinkingConfig: { thinkingLevel: "LOW" },
  });
  assert.deepEqual(body.tools, [{
    functionDeclarations: [{
      name: "skill__execute",
      description: "Execute skill",
      parametersJsonSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          expect: { type: "string" },
          x: { type: "integer" },
          y: { type: "integer" },
          z: { type: "integer" },
        },
        required: ["x", "y", "z", "expect"],
      },
    }],
  }]);
  const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  assert.deepEqual(contents.map(c => c.role), ["user", "model", "user", "user"]);
  assert.equal(contents[1]!.parts[0]?.thoughtSignature, "skip_thought_signature_validator");
  assert.deepEqual(contents[2]!.parts[0], {
    functionResponse: { name: "skill__execute", response: { result: "{\"ok\":true}" } },
  });
  assert.deepEqual(contents[3]!.parts[0], { text: "<runtime_context>\nturn 2" });
});
