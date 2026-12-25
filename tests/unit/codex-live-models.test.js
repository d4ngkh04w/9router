import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  connections: [], headers: {}, disabled: {}, update: vi.fn(), upstream: vi.fn(), refresh: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => db.connections,
  getProviderConnectionById: async id => db.connections.find(c => c.id === id),
  getSettings: async () => ({ providerOverrides: { codex: { headers: db.headers } } }),
  updateSettings: async settings => { db.headers = settings.providerOverrides.codex?.headers; },
  updateProviderConnection: db.update,
  getCombos: async () => [{ name: "dynamic", models: ["cx/gpt-6.3-astra(max)"] }],
  getComboByName: async () => null, getCustomModels: async () => [], getModelAliases: async () => ({}),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ readProviderCatalogs: async () => new Map() }));
vi.mock("@/models", () => ({
  getProviderConnections: async ({ isActive }) => db.connections.filter(c => c.isActive === isActive),
  getProviderConnectionById: async id => db.connections.find(c => c.id === id),
  getCustomModels: async () => [], getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => db.disabled }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({ strictProxy: true }) }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: db.refresh }));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({ recoverCodexRateLimitLocks: vi.fn() }));
vi.mock("@/sse/services/claudeQuotaRecovery.js", () => ({ recoverClaudeRateLimitLocks: vi.fn() }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: db.upstream }));
vi.mock("open-sse/utils/requestLogger.js", () => ({ createRequestLogger: async () => ({
  logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(), logProviderResponse: vi.fn(),
  logConvertedResponse: vi.fn(), logError: vi.fn(), logOpenAIRequest: vi.fn(),
}) }));
vi.mock("@/lib/usageDb.js", () => ({ trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}) }));

import { codexClientHeaders } from "open-sse/config/codexClient.js";
import { getModelUpstreamId, getModelQuotaFamily } from "open-sse/config/providerModels.js";
import { getCodexCatalog, resolveCodexModels } from "@/sse/services/codexModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET as dashboard, POST as refreshDashboard } from "@/app/api/providers/[id]/models/route.js";
import { discoverConnectionModels } from "@/lib/modelCatalog/discovery.js";
import { GET as readHeaders, PUT as saveHeaders } from "@/app/api/providers/[id]/overrides/route.js";
import { GET as picker } from "@/app/api/models/route.js";
import { handleChat } from "@/sse/handlers/chat.js";

const slug = "gpt-6.3-astra";
const levels = ["low", "medium", "high", "xhigh", "max", "persistent"];
const astra = {
  slug, display_name: "GPT 6.3 Astra", minimal_client_version: "0.177.0", visibility: "list",
  use_responses_lite: true, context_window: 272000, max_context_window: 872000,
  input_modalities: ["text", "image", "audio"], default_reasoning_level: "low",
  supported_reasoning_levels: [...levels, "ultra"].map(effort => ({ effort })),
};
const conn = id => ({ id, provider: "codex", accessToken: `test-${id}`, isActive: true,
  providerSpecificData: { chatgptAccountId: `workspace-${id}` } });
const request = (id, content = "hello") => new Request("http://localhost/v1/chat/completions", {
  method: "POST", body: JSON.stringify({ model: `cx/${id}`, messages: [{ role: "user", content }] }),
});
const publicFetch = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("CODEX_CLIENT_VERSION", "0.177.3");
  vi.stubGlobal("fetch", publicFetch);
  publicFetch.mockImplementation(async url => url.includes("registry.npmjs.org")
    ? Response.json({ version: "0.181.0" }) : Response.json({ models: [astra, { slug: "public-only" }] }));
  db.connections = [];
  db.headers = {};
  db.disabled = {};
  db.refresh.mockImplementation(async (_, c) => c);
  db.upstream.mockImplementation(async () => Response.json({ models: [{ slug }] }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Codex live catalog", () => {
  it("honors a case-insensitive dashboard pin, env, then cached stable npm metadata", async () => {
    expect(await codexClientHeaders({ Version: "0.179.1", "user-agent": "codex_cli_rs/0.177.3" }))
      .toMatchObject({ version: "0.179.1", "User-Agent": "codex_cli_rs/0.179.1" });
    expect((await codexClientHeaders()).version).toBe("0.177.3");
    expect(publicFetch).not.toHaveBeenCalled();
    vi.stubEnv("CODEX_CLIENT_VERSION", "");
    await Promise.all([codexClientHeaders(), codexClientHeaders()]);
    expect((await codexClientHeaders()).version).toBe("0.181.0");
    expect(publicFetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 7 * 3600000);
    publicFetch.mockResolvedValueOnce(Response.json({ version: "0.182.0-beta" }));
    expect((await codexClientHeaders()).version).toBe("0.181.0");
  });

  it("keeps effective headers and Reset defaults separate and rejects invalid pins", async () => {
    const params = { params: { id: "cx" } };
    const save = headers => saveHeaders({ json: async () => ({ headers }) }, params);
    expect((await save({ Version: "beta" })).status).toBe(400);
    expect((await save({ Authorization: "blocked" })).status).toBe(400);
    const result = await (await save({ version: "0.180.3" })).json();
    expect(result.effectiveHeaders["User-Agent"]).toBe("codex_cli_rs/0.180.3");
    const saved = await (await readHeaders(null, params)).json();
    expect(saved.builtinHeaders.version).toBe("0.177.3");
    expect(saved.effectiveHeaders.version).toBe("0.180.3");
    expect(await (await save({})).json()).toMatchObject({ headers: {}, effectiveHeaders: { version: "0.177.3" } });
    expect(db.headers).toBeUndefined();
  });

  it("uses account membership, merges metadata, and never sends private headers to public sources", async () => {
    db.headers = { version: "0.178.0", "X-Fixture": "private" };
    const account = conn("one");
    db.upstream.mockResolvedValueOnce(Response.json({ models: [
      { slug }, { slug: "hidden", visibility: "hide" }, { slug: "unsupported", supported_in_api: false },
      { slug: "future", minimal_client_version: "0.200.0" },
    ] }));
    const [a, b] = await Promise.all([resolveCodexModels(account), resolveCodexModels(account)]);
    expect(a.models).toEqual(b.models);
    expect(db.upstream).toHaveBeenCalledTimes(1);
    expect(db.upstream).toHaveBeenCalledWith("https://chatgpt.com/backend-api/codex/models?client_version=0.178.0",
      expect.objectContaining({ redirect: "error", headers: expect.objectContaining({ Authorization: "Bearer test-one",
        "User-Agent": "codex_cli_rs/0.178.0", "ChatGPT-Account-ID": "workspace-one", "X-Fixture": "private" }) }), { strictProxy: true });
    for (const [, options] of publicFetch.mock.calls) expect(options.headers).toBeUndefined();
    const ids = a.models.map(m => m.id);
    for (const excluded of ["public-only", "hidden", "unsupported", "future"]) expect(ids).not.toContain(excluded);
    expect(ids).toEqual(expect.arrayContaining([slug, `${slug}[1m]`, `${slug}-review`, "transcribe", "gpt-image-2"]));
    expect(getModelUpstreamId("cx", `${slug}[1m]-review(max)`)).toBe(`${slug}(max)`);
    expect(getModelQuotaFamily("cx", `${slug}[1m]-review(max)`)).toBe("review");
    expect(a.models.find(m => m.id === slug)).toMatchObject({ responsesLite: true, defaultEffort: "low", thinking_levels: levels,
      capabilities: { contextWindow: 272000, maxOutput: 128000, vision: true, audioInput: true } });
    db.headers.version = "0.176.9";
    expect((await resolveCodexModels(account)).models.some(m => m.id === slug)).toBe(false);
    expect(db.upstream).toHaveBeenCalledTimes(2);
  });

  it("prefers the supporting account on cold chat, sends Lite, then rotates without writing a false quota lock", async () => {
    db.connections = [conn("first"), conn("second")];
    db.headers = { version: "0.180.1" };
    db.upstream.mockImplementation(async (url, { headers }) => {
      if (url.includes("/models?")) return Response.json({ models: [{ slug: headers.Authorization === "Bearer test-first" ? "other" : slug }] });
      return Response.json({ error: { code: "model_not_found", message: "unsupported" } }, { status: 400 });
    });
    const response = await handleChat(request(slug));
    const posts = db.upstream.mock.calls.filter(([url]) => url.endsWith("/responses"));
    expect(posts.map(([, options]) => options.headers.Authorization)).toEqual(["Bearer test-second", "Bearer test-first"]);
    expect(posts[0][1].headers).toMatchObject({ version: "0.180.1", "User-Agent": "codex_cli_rs/0.180.1", "x-openai-internal-codex-responses-lite": "true" });
    expect(JSON.parse(posts[0][1].body)).toMatchObject({ model: slug, reasoning: { effort: "low", context: "all_turns" } });
    expect(response.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
    await getCodexCatalog();
    expect(db.upstream.mock.calls.filter(([url]) => url.includes("/models?"))).toHaveLength(4);
  });

  it("uses public transport for direct IDs missing from the account list and preserves audio and effort", async () => {
    db.connections = [conn("custom")];
    db.upstream.mockResolvedValueOnce(Response.json({ models: [{ slug: "other" }] }))
      .mockResolvedValueOnce(Response.json({ error: { code: "model_not_found" } }, { status: 400 }));
    await handleChat(request(`${slug}[1m]-review(max)`, [{ type: "input_audio", input_audio: { format: "wav", data: "QQ==" } }]));
    const options = db.upstream.mock.calls.find(([url]) => url.endsWith("/responses"))[1];
    const sent = JSON.parse(options.body);
    expect(sent.model).toBe(slug);
    expect(sent.reasoning).toMatchObject({ effort: "max", context: "all_turns" });
    expect(sent.input.at(-1).content).toContainEqual({ type: "input_audio", audio_url: "data:audio/wav;base64,QQ==" });
  });

  it("maps Persistent effort with live account metadata", async () => {
    db.connections = [conn("persistent")];
    db.upstream.mockResolvedValueOnce(Response.json({ models: [astra] }))
      .mockResolvedValueOnce(Response.json({ error: { code: "model_not_found" } }, { status: 400 }));
    await handleChat(request(slug + "(persistent)"));
    const sent = JSON.parse(db.upstream.mock.calls.find(([url]) => url.endsWith("/responses"))[1].body);
    expect(sent.reasoning.effort).toBe("disabled");
  });

  it("preserves Codex transport and limits in the shared catalog", async () => {
    db.upstream.mockResolvedValueOnce(Response.json({ models: [astra] }));
    const result = await discoverConnectionModels(conn("shared-catalog"));
    expect(result.models.find(model => model.id === slug)).toMatchObject({
      contextLength: 272000, maxOutputTokens: 128000, isVL: true, thinking_levels: levels,
      responsesLite: true, defaultEffort: "low",
    });
  });

  it("refreshes the account catalog on POST despite the warm cache", async () => {
    db.connections = [conn("force-refresh")];
    const context = { params: { id: "force-refresh" } };
    await dashboard(null, context);
    db.upstream.mockResolvedValueOnce(Response.json({ models: [{ slug: "account-new-model" }] }));
    const result = await (await refreshDashboard(null, context)).json();
    expect(result.models.some(model => model.id === "account-new-model")).toBe(true);
    expect(db.upstream).toHaveBeenCalledTimes(2);
  });

  it("applies per-account enabled models even when another account is unrestricted", async () => {
    const limited = conn("filtered");
    limited.providerSpecificData.enabledModels = ["cx/allowed"];
    db.connections = [limited, conn("unrestricted")];
    db.upstream.mockResolvedValueOnce(Response.json({ models: [{ slug: "allowed" }, { slug: "excluded" }] }));
    const catalog = await getCodexCatalog();
    expect(catalog.models.has(slug)).toBe(true);
    expect(catalog.models.has("allowed")).toBe(true);
    expect(catalog.models.has("excluded")).toBe(false);
  });

  it("exposes the active union and combo limits without disabled models or account details", async () => {
    db.connections = [conn("a"), conn("b"), { ...conn("off"), isActive: false }];
    db.disabled = { cx: [`${slug}-review`] };
    db.upstream.mockResolvedValueOnce(Response.json({ data: [{ id: "other" }] }));
    const models = await buildModelsList(["llm"]);
    expect(models.find(m => m.id === `cx/${slug}`)).toMatchObject({ context_length: 272000, max_completion_tokens: 128000, thinking_levels: levels });
    expect(models.find(m => m.id === `cx/${slug}[1m]`).context_length).toBe(872000);
    expect(models.find(m => m.id === "dynamic").context_length).toBe(272000);
    expect(models.some(m => m.id === `cx/${slug}-review`)).toBe(false);
    const list = await (await picker()).json();
    expect(list.models.every(m => m.provider === "cx" && m.model !== `${slug}-review`)).toBe(true);
    expect(list.models.find(m => m.routedModel === `cx/${slug}`)?.caps.contextWindow).toBe(272000);
    const data = await (await dashboard({ nextUrl: new URL("http://localhost/?allActive=1") }, { params: { id: "a" } })).json();
    expect(data.models.map(m => m.id)).toEqual(expect.arrayContaining([slug, "other"]));
    expect(JSON.stringify(data)).not.toContain("test-b");
    expect(db.upstream).toHaveBeenCalledTimes(2);
  });

  it("refreshes once on 401, then uses last good per account before public fallback", async () => {
    const account = { ...conn("expired"), refreshToken: "fixture" };
    db.upstream.mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ models: [{ slug: "private-only" }] }));
    db.refresh.mockResolvedValueOnce({ accessToken: "fresh" });
    await resolveCodexModels(account);
    expect(db.refresh).toHaveBeenCalledWith("codex", account, { force: true });
    expect(db.upstream.mock.calls[1][1].headers.Authorization).toBe("Bearer fresh");
    vi.setSystemTime(Date.now() + 11 * 60000);
    db.upstream.mockRejectedValue(new Error("offline"));
    expect((await resolveCodexModels(account)).models.map(m => m.id)).toContain("private-only");
    const other = (await resolveCodexModels(conn("offline"))).models.map(m => m.id);
    expect(other).not.toContain("private-only");
    expect(other).toContain(slug);
  });

  it("keeps the registry when both sources fail on cold start", async () => {
    vi.resetModules();
    const { resolveCodexModels: cold } = await import("@/sse/services/codexModels.js");
    publicFetch.mockRejectedValue(new Error("offline"));
    db.upstream.mockRejectedValue(new Error("offline"));
    const { models } = await cold(conn("both-offline"));
    expect(models.map(m => m.id)).toEqual(expect.arrayContaining(["gpt-6.2-sol", "codex-auto-review", "transcribe"]));
  });
});
