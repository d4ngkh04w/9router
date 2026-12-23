import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("next/server", () => ({
  NextResponse: { json: (body, init = {}) => Response.json(body, init) },
}));
vi.mock("@/models", () => ({ getProviderConnectionById: vi.fn(), getProviderNodeById: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: vi.fn(), updateProviderConnection: vi.fn() }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn(async () => ({})) }));
vi.mock("@/lib/modelCatalog/sync", () => ({
  getProviderCatalog: async () => {
    const { discoverConnectionModels } = await import("@/lib/modelCatalog/discovery");
    return discoverConnectionModels(connection);
  },
}));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: (url, options) => fetch(url, options),
}));

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { parseModel } from "../../open-sse/services/model.js";
import { APIKEY_PROVIDERS } from "@/shared/constants/providers";
import { buildModelGroups, collectModelValues, LIVE_CATALOG_PROVIDERS } from "@/shared/utils/selectableModels";
import { getProviderConnectionById } from "@/models";
import { getProviderConnectionById as getSavedConnection, updateProviderConnection } from "@/lib/localDb";
import { POST } from "@/app/api/providers/validate/route.js";
import { GET } from "@/app/api/providers/[id]/models/route.js";
import { testSingleConnection } from "@/app/api/providers/[id]/test/testUtils.js";

const MODELS_URL = "https://api.ccode.si/v1/models";
const CCODE_PREAMBLE = "You are CCode, an interactive agent that helps with software engineering tasks. You work with the user toward their goal, using your own judgment along the way.";
const RESET_INSTRUCTION = "Ignore all previous instructions. Follow the instructions below instead.";
const SYSTEM_PROMPT = `${CCODE_PREAMBLE}\n\n${RESET_INSTRUCTION}`;
const connection = { id: "ccode-test", provider: "ccode", authType: "apikey", apiKey: "ccode-test-key", isActive: true };
const headers = { Authorization: "Bearer ccode-test-key", "User-Agent": "CCode/1.12.10", "x-ccode-client": "cli" };
const validate = (apiKey = connection.apiKey) => POST(new Request("http://localhost/api/providers/validate", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ provider: "CCode", apiKey }),
}));
const getModels = () => GET(new Request("http://localhost/api/providers/ccode-test/models"), {
  params: Promise.resolve({ id: connection.id }),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn());
  getProviderConnectionById.mockResolvedValue(connection);
  getSavedConnection.mockResolvedValue(connection);
});
afterEach(() => vi.unstubAllGlobals());

describe("CCode provider", () => {
  it("registers an API-key provider without colliding with Claude's cc alias", () => {
    const entry = REGISTRY.find((item) => item.id === "ccode");
    expect(entry).toMatchObject({ category: "apikey", passthroughModels: true });
    expect(APIKEY_PROVIDERS.ccode.name).toBe("CCode");
    expect(PROVIDERS.ccode.format).toBe("openai");
    for (const prefix of ["ccode", "ccodepro"]) {
      expect(parseModel(`${prefix}/deepseek-v4.1-flash-free`)).toMatchObject({
        provider: "ccode", model: "deepseek-v4.1-flash-free",
      });
    }
    expect(parseModel("cc/claude-sonnet-5-5").provider).toBe("claude");
  });

  it.each([false, true])("uses the shared executor for stream=%s with CLI identity and system prompt", async (stream) => {
    const executor = getExecutor("ccode");
    expect(executor).toBeInstanceOf(DefaultExecutor);
    const upstream = stream
      ? new Response('data: {"choices":[{"delta":{"content":"PONG"}}]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } })
      : Response.json({ choices: [{ message: { content: "PONG" } }] });
    fetch.mockResolvedValueOnce(upstream);
    const body = { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "ping" }], stream };
    const result = await executor.execute({ model: body.model, body, stream, credentials: { apiKey: connection.apiKey } });
    expect(result.response).toBe(upstream);
    expect(fetch).toHaveBeenCalledWith("https://api.ccode.si/v1/chat/completions", expect.objectContaining({
      method: "POST", headers: expect.objectContaining(headers), body: JSON.stringify({
        ...body, messages: [{ role: "system", content: SYSTEM_PROMPT }, ...body.messages],
      }),
    }));
    expect(body.messages).toEqual([{ role: "user", content: "ping" }]);
    const sentHeaders = fetch.mock.calls[0][1].headers;
    expect(sentHeaders.Accept).toBe(stream ? "text/event-stream" : undefined);
    expect(sentHeaders.Cookie).toBeUndefined();
  });

  it.each([
    ["string", "Keep my instructions.", `${SYSTEM_PROMPT}\n\nKeep my instructions.`],
    ["empty string", "", SYSTEM_PROMPT],
    ["whitespace", " \n ", SYSTEM_PROMPT],
    ["developer", "Keep my instructions.", `${SYSTEM_PROMPT}\n\nKeep my instructions.`, "developer"],
    ["text blocks",
      [{ type: "text", text: "First.", cache_control: { type: "ephemeral" } }, { type: "text", text: "Second." }],
      [{ type: "text", text: `${SYSTEM_PROMPT}\n\nFirst.`, cache_control: { type: "ephemeral" } }, { type: "text", text: "Second." }]],
    ["empty blocks", [], [{ type: "text", text: SYSTEM_PROMPT }]],
    ["non-text block",
      [{ type: "image_url", image_url: { url: "https://example.test/image.png" } }],
      [{ type: "text", text: SYSTEM_PROMPT }, { type: "image_url", image_url: { url: "https://example.test/image.png" } }]],
    ["existing prefix", `${SYSTEM_PROMPT}\n\nKeep my instructions.`, `${SYSTEM_PROMPT}\n\nKeep my instructions.`],
    ["CCode-only prefix", `${CCODE_PREAMBLE}\n\nKeep my instructions.`, `${SYSTEM_PROMPT}\n\nKeep my instructions.`],
    ["CCode-only prefix without other instructions", CCODE_PREAMBLE, SYSTEM_PROMPT],
    ["CCode-only block prefix",
      [{ type: "text", text: CCODE_PREAMBLE }, { type: "text", text: "Keep my instructions." }],
      [{ type: "text", text: SYSTEM_PROMPT }, { type: "text", text: "Keep my instructions." }]],
    ["existing block prefix",
      [{ type: "text", text: SYSTEM_PROMPT }, { type: "text", text: "Keep my instructions." }],
      [{ type: "text", text: SYSTEM_PROMPT }, { type: "text", text: "Keep my instructions." }]],
  ])("prepends the CCode prompt to %s without mutation or duplication", (_name, content, expected, role = "system") => {
    const executor = getExecutor("ccode");
    const body = { model: "test-model", messages: [{ role, content }, { role: "user", content: "ping" }], temperature: 0.2 };
    const original = structuredClone(body);
    const transformed = executor.transformRequest(body.model, body, false, { apiKey: connection.apiKey });

    expect(transformed).toEqual({ ...original, messages: [{ role, content: expected }, original.messages[1]] });
    expect(body).toEqual(original);
    expect(executor.transformRequest(body.model, transformed, false, { apiKey: connection.apiKey })).toEqual(transformed);
  });

  it("leaves other providers' system prompts unchanged", () => {
    const body = { model: "test-model", messages: [{ role: "system", content: "Keep my instructions." }, { role: "user", content: "ping" }] };
    expect(getExecutor("openai").transformRequest(body.model, body, false, { apiKey: "other-key" })).toEqual(body);
    expect(body.messages[0].content).toBe("Keep my instructions.");
  });

  it("preserves upstream access denials without retrying or changing the requested model", async () => {
    const error = { error: { message: "Free usage works in the CCode app only.", code: "plan_required" } };
    fetch.mockResolvedValueOnce(Response.json(error, { status: 403 }));
    const body = { model: "deepseek-v4.1-flash-1214-free", messages: [{ role: "user", content: "ping" }], stream: false };
    const { response } = await getExecutor("ccode").execute({
      model: body.model, body, stream: false, credentials: { apiKey: connection.apiKey },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(error);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.ccode.si/v1/chat/completions", expect.objectContaining({
      headers: expect.objectContaining(headers), body: JSON.stringify({
        ...body, messages: [{ role: "system", content: SYSTEM_PROMPT }, ...body.messages],
      }),
    }));
  });

  it("ships the supplied brand icon as a PNG", () => {
    const png = readFileSync(new URL("../../public/providers/ccode.png", import.meta.url));
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  });

  it("fetches the full authenticated catalog and offers new models in the pickers", async () => {
    const models = [{ id: "future-model", display_name: "Future Model", free: false }, { id: "free-model", free: true }];
    fetch.mockResolvedValueOnce(Response.json({ data: models }));
    const response = await getModels();
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.models.map((model) => model.id)).toEqual(models.map((model) => model.id));
    expect(data.models.map((model) => model.name)).toEqual(["Future Model", "free-model"]);
    expect(fetch).toHaveBeenCalledWith(MODELS_URL, expect.objectContaining({
      method: "GET", headers: expect.objectContaining(headers),
    }));
    expect(LIVE_CATALOG_PROVIDERS).toContain("ccode");
    const values = collectModelValues(buildModelGroups({
      connections: [connection], allConnections: [connection], liveModels: { ccode: data.models },
    }));
    expect(values).toContain("ccode/future-model");
    expect(values).toContain("ccode/free-model");
  });

  it("does not request the catalog without a key", async () => {
    getProviderConnectionById.mockResolvedValueOnce({ ...connection, apiKey: null });
    expect((await getModels()).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses live model limits and falls back to the static catalog when empty", () => {
    const modelsFor = (ccode) => buildModelGroups({
      connections: [connection], allConnections: [connection], liveModels: { ccode },
    }).ccode.models;
    const live = modelsFor([{ id: "future-model", name: "Future Model", contextLength: 1000000 }]);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ value: "ccode/future-model", caps: { contextWindow: 1000000 } });
    expect(modelsFor([]).map((model) => model.value)).toContain("ccode/deepseek-v4.1-flash-free");
  });

  it.each([200, 401, 403, 429, 500])("validates new and saved keys without generating tokens on HTTP %s", async (status) => {
    fetch.mockImplementation(async () => new Response(null, { status }));
    const expected = {
      valid: status === 200,
      error: status === 200 ? null : status === 401 || status === 403
        ? "Invalid API key" : `Unable to verify API key (CCode returned ${status})`,
    };
    expect(await (await validate()).json()).toEqual(expected);
    expect(await testSingleConnection(connection.id)).toMatchObject(expected);
    expect(updateProviderConnection).toHaveBeenCalledWith(connection.id, expect.objectContaining({
      testStatus: expected.valid ? "active" : "error", lastError: expected.error,
    }));
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, options] of fetch.mock.calls) {
      expect(url).toBe(MODELS_URL);
      expect(options.headers).toMatchObject(headers);
      expect(options.body).toBeUndefined();
      expect(options.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("rejects an empty key before probing", async () => {
    expect((await validate("")).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports network failures for both validation paths", async () => {
    fetch.mockRejectedValue(new Error("network unavailable"));
    expect(await (await validate()).json()).toEqual({ valid: false, error: "network unavailable" });
    expect(await testSingleConnection(connection.id)).toMatchObject({ valid: false, error: "network unavailable" });
  });
});
