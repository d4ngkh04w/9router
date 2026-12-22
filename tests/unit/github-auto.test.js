import { beforeEach, describe, expect, it, vi } from "vitest";
import { GithubExecutor } from "../../open-sse/executors/github.js";
import { clearCopilotModelCache, resolveCopilotModels } from "../../open-sse/services/copilotModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { resolveSessionId } from "../../open-sse/utils/sessionManager.js";
import "../translator/registerAll.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [connection],
  getCombos: async () => [], getCustomModels: async () => [], getModelAliases: async () => ({}),
}));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => connection }));
vi.mock("@/lib/modelCatalog/sync", () => ({
  getProviderCatalog: async () => {
    const { discoverConnectionModels } = await import("@/lib/modelCatalog/discovery");
    return discoverConnectionModels(connection);
  },
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));

const connection = { id: "gh1", provider: "github", isActive: true, providerSpecificData: { copilotToken: "account-a" } };
const chat = { capabilities: { type: "chat" } };
const pool = [
  { id: "gemini-3.8-flash", auto: true, capabilities: {
    type: "chat", limits: { max_context_window_tokens: 300000, max_output_tokens: 16000 },
  } },
  { id: "gpt-5.5", billing: { auto_discount: 0.1 }, supported_endpoints: ["/responses"], capabilities: {
    supports: { tool_calls: true }, limits: { max_prompt_tokens: 128000, max_output_tokens: 32000 },
  } },
  { ...chat, id: "claude-sonnet-5", auto: true, supported_endpoints: ["/v1/messages"] },
  { ...chat, id: "blocked", auto: true, policy: { state: "disabled" } },
  { ...chat, id: "gpt-5-mini", is_chat_fallback: true },
];
const request = {
  model: "auto", providerSessionId: "thread", stream: true,
  credentials: { copilotToken: "account-a" },
  body: { model: "auto", messages: [{ role: "user", content: "hello" }] },
};
const pick = (id, seconds = 3600) => Response.json({
  selected_model: { id }, session_token: `pick-${id}`, expires_at: Date.now() / 1000 + seconds,
});

beforeEach(() => {
  clearCopilotModelCache();
  proxyAwareFetch.mockReset();
});

describe("GitHub Copilot Auto", () => {
  it("publishes the same Auto pool limits in the dashboard and /v1/models", async () => {
    const [{ GET }, { buildModelsList }] = await Promise.all([
      import("../../src/app/api/providers/[id]/models/route.js"),
      import("../../src/app/api/v1/models/route.js"),
    ]);
    const fetch = vi.fn(async () => Response.json({ data: pool }));
    vi.stubGlobal("fetch", fetch);
    try {
      proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool }));
      const dashboard = await GET(null, { params: { id: connection.id } });
      const { models } = await dashboard.json();
      expect(models.find(m => m.id === "auto")).toMatchObject({ contextLength: 128000, maxOutputTokens: 16000, isVL: true });
      proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool }));
      const list = await buildModelsList(["llm"]);
      expect(list.find(m => m.id === "gh/auto")).toMatchObject({ context_length: 128000, max_completion_tokens: 16000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists Auto once for eligible accounts and preserves images before routing", async () => {
    expect(getModelsByProviderId("github").filter(m => m.id === "auto")).toHaveLength(1);
    expect(getCapabilitiesForModel("github", "auto").vision).toBe(true);
    proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool }))
      .mockResolvedValueOnce(Response.json({ data: pool.slice(3) }));
    const live = await resolveCopilotModels(request.credentials);
    expect(live.models.filter(m => m.id === "auto")).toMatchObject([{
      id: "auto", name: "Auto", capabilities: { vision: true, contextWindow: 128000, maxOutput: 16000 },
    }]);
    const other = await resolveCopilotModels({ accessToken: "other" });
    expect(other.models.map(m => m.id)).toEqual(["gpt-5-mini"]);
  });

  it.each([
    ["gemini-3.8-flash", "/chat/completions"], ["gpt-5.5", "/responses"], ["claude-sonnet-5", "/v1/messages"],
  ])("uses the selected %s with its token on %s only", async (id, path) => {
    const exec = new GithubExecutor();
    const proxyOptions = { proxyPoolId: "test" };
    proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool }))
      .mockResolvedValueOnce(pick(id)).mockImplementation(async () => new Response(null));
    const result = await exec.execute({ ...request, proxyOptions });
    const calls = proxyAwareFetch.mock.calls;
    expect(calls.map(([url]) => new URL(url).pathname)).toEqual(["/models", "/auto", path]);
    for (const [, init, proxy] of calls) {
      expect(proxy).toBe(proxyOptions);
      expect(init.headers).toMatchObject({
        Authorization: "Bearer account-a", "editor-version": "vscode/1.150.0",
        "editor-plugin-version": "copilot-chat/0.78.0", "user-agent": "GitHubCopilotChat/0.78.0",
        "x-github-api-version": "2026-08-01",
      });
    }
    expect(JSON.parse(calls[1][1].body)).toEqual({ prompt: "hello" });
    expect(JSON.parse(calls[2][1].body).model).toBe(id);
    expect(calls[2][1].headers["Copilot-Session-Token"]).toBe(`pick-${id}`);
    expect(result.headers).not.toHaveProperty("Copilot-Session-Token");
    expect(request.body.model).toBe("auto");
    await exec.execute(request);
    expect(calls[3][1].headers["Copilot-Session-Token"]).toBe(`pick-${id}`);
    await exec.execute({ ...request, model: id, body: { ...request.body, model: id } });
    expect(calls[4][1].headers).not.toHaveProperty("Copilot-Session-Token");
  });

  it("routes only the latest user text and image flag; refreshes early and isolates accounts", async () => {
    const exec = new GithubExecutor();
    const body = { messages: [...request.body.messages, { role: "user", content: [
      { type: "text", text: "describe" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    ] }, { role: "tool", content: "private tool output" }] };
    proxyAwareFetch.mockImplementation(async (url) => {
      if (url.endsWith("/models")) return Response.json({ data: pool });
      if (url.endsWith("/auto")) return pick("gemini-3.8-flash", proxyAwareFetch.mock.calls.length === 2 ? 60 : 3600);
      return new Response(null);
    });
    await exec.execute({ ...request, body });
    expect(proxyAwareFetch.mock.calls[2][1].headers["Copilot-Vision-Request"]).toBe("true");
    await exec.execute(request);
    await exec.execute({ ...request, credentials: { copilotToken: "account-b" } });
    await exec.execute({ ...request, providerSessionId: "another-thread" });
    const picks = proxyAwareFetch.mock.calls.filter(([url]) => url.endsWith("/auto"));
    expect(picks).toHaveLength(4);
    expect(JSON.parse(picks[0][1].body)).toEqual({ prompt: "describe", has_image: true });
    const anonymous = { scope: "github", connectionId: "same", body: request.body };
    expect(resolveSessionId(anonymous)).not.toBe(resolveSessionId(anonymous));
  });

  it("never sends a disabled pick or its token to the fallback", async () => {
    proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool }))
      .mockResolvedValueOnce(pick("blocked")).mockResolvedValueOnce(new Response(null));
    await new GithubExecutor().execute(request);
    const [, init] = proxyAwareFetch.mock.calls[2];
    expect(JSON.parse(init.body).model).toBe("gpt-5-mini");
    expect(init.headers).not.toHaveProperty("Copilot-Session-Token");
  });

  it("passes a router 401 to the account refresh loop without making a generation request", async () => {
    proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await new GithubExecutor().execute(request)).response.status).toBe(401);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
  });

  it("does not call the router or a paid fallback when the account lacks Auto", async () => {
    proxyAwareFetch.mockResolvedValueOnce(Response.json({ data: pool.slice(3) }));
    await expect(new GithubExecutor().execute(request)).rejects.toThrow("not available for this account");
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });
});
