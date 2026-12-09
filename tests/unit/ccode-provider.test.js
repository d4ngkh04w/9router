import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

vi.mock("next/server", () => ({
  NextResponse: { json: (body, init = {}) => Response.json(body, init) },
}));
vi.mock("@/models", () => ({ getProviderConnectionById: vi.fn(), getProviderNodeById: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: vi.fn(), updateProviderConnection: vi.fn() }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn(async () => ({})) }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: (url, options) => fetch(url, options),
}));

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { parseModel } from "../../open-sse/services/model.js";
import { APIKEY_PROVIDERS, AI_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, getProviderAlias } from "@/shared/constants/providers";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { buildModelGroups, buildStandardProviderModels, collectModelValues, LIVE_CATALOG_PROVIDERS, PROVIDER_ORDER, TYPED_KINDS, liveModelCaps } from "@/shared/utils/selectableModels";
import { getProviderConnectionById } from "@/models";
import { getProviderConnectionById as getSavedConnection, updateProviderConnection } from "@/lib/localDb";
import { POST } from "@/app/api/providers/validate/route.js";
import { GET } from "@/app/api/providers/[id]/models/route.js";
import { testSingleConnection } from "@/app/api/providers/[id]/test/testUtils.js";

const MODELS_URL = "https://api.ccode.si/v1/models";
const connection = { id: "ccode-test", provider: "ccode", authType: "apikey", apiKey: "ccode-test-key", isActive: true };
const headers = { Authorization: "Bearer ccode-test-key", "User-Agent": "Bun/1.4.2" };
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

  it.each([false, true])("uses the shared executor for stream=%s with the gateway's headers", async (stream) => {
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
      method: "POST", headers: expect.objectContaining(headers), body: JSON.stringify(body),
    }));
    const sentHeaders = fetch.mock.calls[0][1].headers;
    expect(sentHeaders.Accept).toBe(stream ? "text/event-stream" : undefined);
    expect(sentHeaders.Cookie).toBeUndefined();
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

  it("wires CCode into the combo modal and selects live models with a static fallback", async () => {
    const source = readFileSync(new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url), "utf8");
    expect(source).toContain("const ccodeConnectionIds = liveConnectionIdsByProvider.ccode;");
    expect(source).toContain('useLiveProviderModels(isOpen, ccodeConnectionIds, "CCode")');
    expect(source).toMatch(/import \{[^}]*\bliveModelCaps\b[^}]*\} from "@\/shared\/utils\/selectableModels"/);
    expect(source).toMatch(/commandcodeModels, ccodeModels\]\);/);
    const body = source.split("const groupedModels = useMemo(() => {")[1].split("return groups;")[0];
    fetch.mockResolvedValueOnce(Response.json({ data: [
      { id: "future-model", display_name: "Future Model", contextLength: 1000000 },
      { id: "another-model", display_name: "Another Model" },
    ] }));
    const { models } = await (await getModels()).json();
    const scope = {
      APIKEY_PROVIDERS, AI_PROVIDERS, PROVIDER_ORDER, getModelsByProviderId, getModelKind,
      isOpenAICompatibleProvider, isAnthropicCompatibleProvider, getProviderAlias, liveModelCaps,
      TYPED_KINDS, buildStandardProviderModels,
      filteredActiveProviders: [connection], effectiveConnections: [connection],
      allProviders: APIKEY_PROVIDERS, deactivatedProviderIds: new Set(), NO_AUTH_PROVIDER_IDS: [],
      providerNodes: [], customModels: [], modelAliases: {}, disabledModels: {}, kindFilter: null,
      cursorModels: [], clineModels: [], clinepassModels: [], zedModels: [], claudeModels: [], commandcodeModels: [],
      ccodeModels: models,
    };
    const group = runInNewContext(`(() => { ${body} return groups; })()`, scope).ccode;
    expect(group.models.map((model) => model.value)).toEqual(["ccode/future-model", "ccode/another-model"]);
    expect(group.models[0].caps.contextWindow).toBe(1000000);
    const sortBody = source.split("const sortModels = (models) => {")[1].split("\n  };")[0];
    const sorted = runInNewContext(`((models) => { ${sortBody} })(models)`, { models: group.models, addedModelValues: [] });
    expect(sorted.map((model) => model.name)).toEqual(["Another Model", "Future Model"]);
    scope.ccodeModels = [];
    expect(runInNewContext(`(() => { ${body} return groups; })()`, scope).ccode.models[0].value)
      .toBe("ccode/deepseek-v4.1-flash-free");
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
