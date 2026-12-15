import { beforeEach, describe, expect, it, vi } from "vitest";

const upstream = vi.hoisted(() => ({ execute: vi.fn(), noAuth: true, refresh: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => upstream }));
vi.mock("../../open-sse/services/tokenRefresh.js", () => ({ refreshWithRetry: upstream.refresh }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn()
  })
}));

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  isRequestDetailEnabled: vi.fn(async () => true),
  trackPendingRequest: vi.fn()
}));

import { saveRequestDetail, isRequestDetailEnabled, trackPendingRequest } from "@/lib/usageDb.js";
import { extractRequestConfig, captureResponseBody } from "../../open-sse/handlers/chatCore/requestDetail.js";
import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { initTranslators } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";

beforeEach(() => {
  vi.clearAllMocks();
  upstream.execute.mockReset();
  upstream.refresh.mockReset();
  upstream.noAuth = true;
});

const toolCall = { id: "call_test", type: "function", function: { name: "lookup", arguments: '{"secret":"test-secret"}' } };
const completion = {
  id: "chatcmpl-test", object: "chat.completion", created: 1700000000, model: "test-model",
  choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
};
const sse = (chunks) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";

function context(raw, contentType = "application/json") {
  const body = { model: "test-model", input: "client input", system: "system prompt", custom_secret: "test-custom", stream: false };
  return {
    providerResponse: new Response(raw, { headers: { "content-type": contentType, "set-cookie": "test-provider-cookie" } }),
    provider: "test-provider", model: "test-model", connectionId: "test-connection",
    sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI, body, stream: false,
    clientRawRequest: { endpoint: "/v1/responses", headers: { authorization: "Bearer test-client-key", cookie: "test-client-cookie" }, body },
    providerRequest: { url: "https://example.invalid/chat", headers: { authorization: "Bearer test-provider-key" }, body: { messages: [{ role: "user", content: "translated" }] } },
    requestStartTime: Date.now(), trackDone: vi.fn(), appendLog: vi.fn(),
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() }
  };
}

describe("request detail capture", () => {
  it.each([
    ["JSON", handleNonStreamingResponse, "application/json", JSON.stringify(completion)],
    ["forced SSE", handleForcedSSEToJson, "text/event-stream", sse([{ choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] }])],
  ])("keeps %s requests pending until the captured response is consumed", async (_name, handleResponse, contentType, raw) => {
    let source;
    const ctx = context(new ReadableStream({ start(controller) { source = controller; } }), contentType);
    const pending = handleResponse(ctx);
    expect(ctx.trackDone).not.toHaveBeenCalled();
    source.enqueue(new TextEncoder().encode(raw));
    source.close();
    expect((await pending).success).toBe(true);
    expect(ctx.trackDone).toHaveBeenCalledOnce();
    expect(saveRequestDetail).toHaveBeenCalledOnce();
  });

  it("snapshots every original client field without sharing mutable request data", () => {
    const original = { endpoint: "/v1/messages", headers: { authorization: "Bearer test" }, body: { system: "original system", input: [{ content: "original" }], extra: "test-secret", stream: false } };
    const expected = structuredClone(original);
    const detail = extractRequestConfig({ model: "translated" }, original);
    original.body.input[0].content = "changed";
    original.headers.authorization = "changed";
    expect(detail).toEqual(expected);
    expect(extractRequestConfig(expected.body)).toEqual({ body: expected.body });
  });

  it("captures split UTF-8 bytes without changing bytes or headers returned to the client", async () => {
    const text = "đầy đủ thông tin";
    const bytes = new TextEncoder().encode(text);
    const raw = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      }
    });
    const done = vi.fn();
    const captured = captureResponseBody(new Response(raw, { status: 201, headers: { "x-test-token": "test-token" } }), done);
    expect(new Uint8Array(await captured.response.arrayBuffer())).toEqual(bytes);
    expect(captured.detail).toMatchObject({ status: 201, body: text, headers: { "x-test-token": "test-token" } });
    expect(done).toHaveBeenCalledOnce();
  });

  it("propagates downstream cancellation while keeping the captured prefix", async () => {
    const cancel = vi.fn();
    const done = vi.fn();
    const raw = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("partial")); }, cancel });
    const captured = captureResponseBody(new Response(raw), done);
    const reader = captured.response.body.getReader();
    await reader.read();
    await reader.cancel("client closed");
    expect(cancel).toHaveBeenCalledExactlyOnceWith("client closed");
    expect(captured.detail.body).toBe("partial");
    expect(done).toHaveBeenCalledOnce();
  });

  it("preserves a response with no body", () => {
    const response = new Response(null, { status: 204, headers: { "x-api-key": "test-key" } });
    const captured = captureResponseBody(response);
    expect(captured.response).toBe(response);
    expect(captured.detail).toMatchObject({ status: 204, body: "", headers: { "x-api-key": "test-key" } });
  });

  it("preserves the captured prefix and propagates upstream read errors", async () => {
    let source;
    const done = vi.fn();
    const captured = captureResponseBody(new Response(new ReadableStream({
      start(controller) { source = controller; controller.enqueue(new TextEncoder().encode("partial")); }
    })), done);
    const reader = captured.response.body.getReader();
    await reader.read();
    source.error(new Error("upstream failed"));
    await expect(reader.read()).rejects.toThrow("upstream failed");
    expect(captured.detail.body).toBe("partial");
    expect(done).toHaveBeenCalledOnce();
  });

  it("retains raw provider JSON before normalization and the complete final response", async () => {
    const raw = { ...completion, prompt_filter_results: [{ token: "test-filter" }] };
    raw.choices = [{ ...raw.choices[0], message: { ...raw.choices[0].message, content: "answer", reasoning_content: "private reasoning" } }];
    const ctx = context(JSON.stringify(raw));
    const result = await handleNonStreamingResponse(ctx);
    const clientBody = await result.response.json();
    const detail = saveRequestDetail.mock.calls[0][0];
    expect(detail.request).toEqual(ctx.clientRawRequest);
    expect(detail.providerRequest).toEqual(ctx.providerRequest);
    expect(detail.providerResponse).toMatchObject({ headers: { "set-cookie": "test-provider-cookie" }, body: raw });
    expect(detail.providerResponse.body.choices[0].message.reasoning_content).toBe("private reasoning");
    expect(detail.response).toEqual(clientBody);
    expect(detail.response.choices[0].message.tool_calls).toEqual([toolCall]);
  });

  it("captures provider SSE and the final tool-only JSON response for forced-stream providers", async () => {
    const raw = sse([
      { ...completion, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: completion.usage }
    ]);
    const ctx = context(raw, "text/event-stream");
    const result = await handleForcedSSEToJson(ctx);
    const clientBody = await result.response.json();
    expect(saveRequestDetail).toHaveBeenCalledOnce();
    const detail = saveRequestDetail.mock.calls[0][0];
    expect(detail.providerResponse.body).toBe(raw);
    expect(detail.response).toEqual(clientBody);
    expect(detail.response.choices[0].message.tool_calls).toEqual([toolCall]);
  });

  it("captures Responses API SSE and the full translated output", async () => {
    const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    const raw = event("response.created", { response: { id: "resp_test", created_at: 1700000000 } })
      + event("response.output_item.done", { output_index: 0, item: { type: "function_call", call_id: toolCall.id, ...toolCall.function } })
      + event("response.completed", { response: { usage: { input_tokens: 10, output_tokens: 5 } } });
    const ctx = { ...context(raw, "text/event-stream"), provider: "codex", targetFormat: FORMATS.OPENAI_RESPONSES, sourceFormat: FORMATS.OPENAI_RESPONSES };
    const result = await handleForcedSSEToJson(ctx);
    const clientBody = await result.response.json();
    const detail = saveRequestDetail.mock.calls[0][0];
    expect(detail.providerResponse.body).toBe(raw);
    expect(detail.response).toEqual(clientBody);
    expect(detail.response.output[0]).toMatchObject(toolCall.function);
  });

  it("does not buffer raw streaming payloads when observability is disabled", async () => {
    isRequestDetailEnabled.mockResolvedValueOnce(false);
    const raw = sse([{ choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] }]);
    const ctx = { ...context(raw, "text/event-stream"), stream: true, saveStreamDetail: vi.fn() };
    ctx.streamController = createStreamController({ provider: ctx.provider, model: ctx.model });
    const result = await handleStreamingResponse(ctx);
    expect(await result.response.text()).toContain("answer");
    expect(ctx.saveStreamDetail).not.toHaveBeenCalled();
  });

  it.each([FORMATS.OPENAI, FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES])("captures all streaming tool events for a %s client without overwriting them with a summary", async (sourceFormat) => {
    await initTranslators();
    const raw = sse([
      { id: completion.id, model: completion.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: completion.usage }
    ]);
    const ctx = { ...context(raw, "text/event-stream"), sourceFormat, stream: true };
    ctx.streamController = createStreamController({ provider: ctx.provider, model: ctx.model });
    const callbacks = buildOnStreamComplete(ctx);
    const result = await handleStreamingResponse({ ...ctx, ...callbacks });
    const clientSSE = await result.response.text();
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.id).toBe(callbacks.streamDetailId);
    expect(new Set(saveRequestDetail.mock.calls.map(([d]) => d.id)).size).toBe(1);
    expect(detail.providerResponse.body).toBe(raw);
    expect(detail.response.body).toBe(clientSSE);
    expect(detail.response.body).toContain("lookup");
    expect(detail.response.body).toContain("test-secret");
    expect(detail.request).toEqual(ctx.clientRawRequest);
    expect(detail.providerRequest).toEqual(ctx.providerRequest);
    expect(detail.providerResponse.headers["set-cookie"]).toBe("test-provider-cookie");
  });
});

describe("full request details through chatCore", () => {
  function options() {
    const body = { model: "deepseek/deepseek-chat", stream: false, messages: [{ role: "user", content: "original prompt" }], extra_secret: "test-extra-secret" };
    return {
      body, modelInfo: { provider: "deepseek", model: "deepseek-chat" }, credentials: { apiKey: "test-provider-key" },
      sourceFormatOverride: FORMATS.OPENAI, connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/chat/completions", headers: { authorization: "Bearer test-client-key" }, body },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    };
  }

  it("keeps original input when the translation/executor mutates its body", async () => {
    await initTranslators();
    const opts = options();
    const original = structuredClone(opts.clientRawRequest);
    upstream.execute.mockImplementation(async ({ body }) => {
      body.messages[0].content = "changed by executor";
      return { response: new Response(JSON.stringify(completion)), url: "https://example.invalid/chat", headers: { authorization: "Bearer test-provider-key" }, transformedBody: body };
    });
    const result = await handleChatCore(opts);
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(result.success).toBe(true);
    expect(detail.request).toEqual(original);
    expect(detail.providerRequest.headers.authorization).toBe("Bearer test-provider-key");
    expect(detail.providerRequest.body.messages[0].content).toBe("changed by executor");
    expect(detail.response).toEqual(await result.response.json());
  });

  it("retains all upstream error details and the exact final error body", async () => {
    const finish = vi.fn();
    trackPendingRequest.mockReturnValueOnce({ finish });
    const raw = JSON.stringify({ error: { message: "quota exceeded", token: "test-upstream-token" }, diagnostics: { secret: "test-diagnostic" } });
    upstream.execute.mockResolvedValue({
      response: new Response(raw, { status: 429, headers: { "set-cookie": "test-error-cookie" } }),
      url: "https://example.invalid/chat?key=test-query-key", headers: { authorization: "Bearer test-provider-key" }, transformedBody: { extra_secret: "test-extra-secret" }
    });
    const result = await handleChatCore(options());
    expect(result.success).toBe(false);
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(detail.providerResponse).toMatchObject({ status: 429, body: raw, headers: { "set-cookie": "test-error-cookie" } });
    expect(detail.providerRequest.url).toContain("key=test-query-key");
    expect(detail.response).toEqual(await result.response.json());
    expect(finish).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("finishes streaming activity while preserving complete provider and client payloads", async () => {
    const finish = vi.fn();
    trackPendingRequest.mockReturnValueOnce({ finish, touch: vi.fn() });
    const raw = sse([{ choices: [{ delta: { content: "streamed answer" }, finish_reason: "stop" }] }]);
    upstream.execute.mockResolvedValue({
      response: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
      url: "https://example.invalid/chat", headers: {}, transformedBody: { stream: true },
    });
    const opts = options();
    opts.body.stream = true;
    const result = await handleChatCore(opts);
    const clientBody = await result.response.text();
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(result.success).toBe(true);
    expect(clientBody).toContain("streamed answer");
    expect(finish).toHaveBeenCalled();
    expect(detail.providerResponse.body).toBe(raw);
    expect(detail.response.body).toBe(clientBody);
  });

  it("records the final error on executor/network failures", async () => {
    upstream.execute.mockRejectedValue(new Error("network failed"));
    const result = await handleChatCore(options());
    const detail = saveRequestDetail.mock.calls.at(-1)[0];
    expect(result.status).toBe(502);
    expect(detail.response).toEqual(await result.response.json());
    expect(detail.request.body.extra_secret).toBe("test-extra-secret");
  });

  it("records refreshed credentials and the retried provider request instead of stale headers", async () => {
    upstream.noAuth = false;
    upstream.refresh.mockResolvedValue({ accessToken: "test-refreshed-token" });
    const retried = { url: "https://example.invalid/retry", headers: { authorization: "Bearer test-refreshed-token" }, transformedBody: { marker: "retried request" } };
    upstream.execute.mockResolvedValueOnce({ response: new Response("expired", { status: 401 }), url: "https://example.invalid/old", headers: { authorization: "Bearer test-stale-token" }, transformedBody: {} });
    upstream.execute.mockResolvedValueOnce({ ...retried, response: new Response(JSON.stringify(completion)) });
    const result = await handleChatCore(options());
    expect(result.success).toBe(true);
    expect(upstream.execute).toHaveBeenCalledTimes(2);
    expect(saveRequestDetail.mock.calls.at(-1)[0].providerRequest).toEqual({ url: retried.url, headers: retried.headers, body: retried.transformedBody });
  });
});
