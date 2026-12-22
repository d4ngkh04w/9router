import { createHash } from "node:crypto";
import { getProviderConnections, getSettings } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { CODEX_MODELS_URL, codexAccountId, codexClientHeaders, codexModelIndex, getCodexPublicModels } from "open-sse/config/codexClient.js";
import { getProviderModels, getModelUpstreamId } from "open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { withCodexReviewModels } from "open-sse/providers/models/helpers.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { CODEX_PERSISTENT } from "open-sse/providers/registry/codex.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { checkAndRefreshToken } from "./tokenRefresh.js";

const TTL = 10 * 60 * 1000;
const RETRY = 60 * 1000;
const cache = new Map();
const registry = getProviderModels("cx");
const serviceModels = registry.filter(m => m.kind && m.kind !== "llm");
// Delegation modes aren't fixed reasoning efforts.
const fixedEfforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", CODEX_PERSISTENT.level]);
const positive = n => Number.isSafeInteger(n) && n > 0;

function normalize(index, metadata, version) {
  const models = [];
  for (const [id, row] of index) {
    const info = { ...metadata?.get(id), ...row };
    const min = info.minimal_client_version;
    if ((info.visibility && info.visibility !== "list") || info.supported_in_api === false) continue;
    if (typeof min === "string" && version.localeCompare(min, "en", { numeric: true }) < 0) continue;
    if (serviceModels.some(m => m.id === id) || /embed/i.test(id) || ["image", "stt", "tts"].includes(info.type)) continue;
    const known = registry.find(m => m.id === id);
    const caps = { ...getCapabilitiesForModel("codex", id) };
    const inputs = info.input_modalities;
    if (Array.isArray(inputs)) {
      caps.vision = inputs.includes("image");
      caps.audioInput = inputs.includes("audio");
    }
    if (typeof info.supports_search_tool === "boolean") caps.search = info.supports_search_tool;
    if (positive(info.context_window)) caps.contextWindow = info.context_window;
    if (positive(info.max_output_tokens)) caps.maxOutput = info.max_output_tokens;
    const efforts = info.supported_reasoning_levels;
    const levels = Array.isArray(efforts)
      ? [...new Set(efforts.map(e => e?.effort || e).filter(e => fixedEfforts.has(e)))]
      : getThinkingLevels("codex", id);
    if (levels) {
      caps.reasoning = levels.length > 0;
      caps.thinkingFormat = "openai";
      caps.thinkingCanDisable = levels.includes("none");
    }
    const name = row.display_name || row.displayName || row.name || info.display_name || known?.name;
    const model = {
      id, name: typeof name === "string" ? name : id,
      responsesLite: typeof info.use_responses_lite === "boolean" ? info.use_responses_lite : known?.responsesLite,
      defaultEffort: levels?.includes(info.default_reasoning_level) ? info.default_reasoning_level : undefined,
      thinking_levels: levels, capabilities: caps,
      isVL: caps.vision, isReasoning: caps.reasoning, contextLength: caps.contextWindow, maxTokens: caps.maxOutput,
    };
    models.push(model);
    const extended = registry.find(m => m.id === `${id}[1m]`);
    const max = info.max_context_window ?? (extended && getCapabilitiesForModel("codex", extended.id).contextWindow);
    if (positive(max) && max > caps.contextWindow) {
      models.push({ ...model, id: `${id}[1m]`, name: `${model.name} (extended context)`, upstreamModelId: id,
        contextLength: max, capabilities: { ...caps, contextWindow: max } });
    }
  }
  return [...new Map(withCodexReviewModels(models).map(m => [m.id, m])).values(), ...serviceModels];
}

async function fetchAccount(conn, client) {
  try {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const account = codexAccountId(conn.providerSpecificData);
    const request = token => proxyAwareFetch(`${CODEX_MODELS_URL}?client_version=${client.version}`, {
      headers: { ...client, Accept: "application/json", Authorization: `Bearer ${token}`,
        ...(account ? { "ChatGPT-Account-ID": account } : {}) },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5000),
    }, proxy);
    let response = await request(conn.accessToken);
    if ([401, 403].includes(response.status) && conn.refreshToken) {
      const fresh = await checkAndRefreshToken("codex", conn, { force: true });
      if (fresh.accessToken && fresh.accessToken !== conn.accessToken) response = await request(fresh.accessToken);
    }
    return response.ok ? codexModelIndex(await response.json()) : null;
  } catch { return null; }
}

async function accountCatalog(conn, client, forceRefresh) {
  const identity = codexAccountId(conn.providerSpecificData) || conn.accessToken;
  const key = createHash("sha256").update(JSON.stringify([conn.id, identity, client])).digest("hex");
  const previous = cache.get(key);
  if (previous?.pending) return previous.pending;
  if (!forceRefresh && previous?.expiresAt > Date.now()) return previous;
  const pending = (async () => {
    const [live, metadata] = await Promise.all([fetchAccount(conn, client), getCodexPublicModels()]);
    if (!live && previous?.advertised) return { ...previous, expiresAt: Date.now() + RETRY };
    const index = live || metadata;
    const models = index ? normalize(index, metadata, client.version) : registry;
    return {
      key, models: new Map(models.map(m => [m.id, m])),
      advertised: live ? new Set(live.keys()) : null,
      expiresAt: Date.now() + (live ? TTL : RETRY),
    };
  })();
  if (!previous && cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, { pending });
  const result = await pending;
  if (cache.get(key)?.pending === pending) cache.set(key, result);
  return result;
}

// Keep the union for pickers separate from each connection's actual inventory.
export async function getCodexCatalog(connections, forceRefresh = false) {
  const active = (connections ?? await getProviderConnections({ provider: "codex", isActive: true }))
    .filter(c => c.provider === "codex" && c.isActive !== false && c.accessToken);
  if (!active.length) return null;
  const settings = await getSettings();
  const headers = await codexClientHeaders(settings.providerOverrides?.codex?.headers);
  const catalogs = await Promise.all(active.map(conn => accountCatalog(conn, headers, forceRefresh)));
  const accounts = new Map();
  const models = new Map();
  for (const [i, catalog] of catalogs.entries()) {
    const conn = active[i];
    accounts.set(conn.id, catalog);
    const enabled = conn.providerSpecificData?.enabledModels;
    const byId = catalog.models;
    const selected = Array.isArray(enabled) && enabled.length ? enabled : byId.keys();
    for (const raw of selected) {
      if (typeof raw !== "string") continue;
      const id = raw.replace(/^(cx|codex)\//, "");
      if (!id || (models.has(id) && (!catalog.advertised || !byId.has(id)))) continue;
      models.set(id, byId.get(id) || registry.find(m => m.id === id) || { id, name: id });
    }
  }
  return { accounts, models, headers };
}

export async function resolveCodexModels(conn, forceRefresh = false) {
  const catalog = await getCodexCatalog(conn ? [conn] : undefined, forceRefresh);
  return { models: catalog ? [...catalog.models.values()] : registry };
}

export async function codexSelection(catalog, model) {
  const id = model.replace(/\([^()]+\)\s*$/, "");
  const base = getModelUpstreamId("cx", id);
  const preferred = new Set();
  for (const [connectionId, account] of catalog.accounts) {
    if (account.advertised?.has(base) && account.models.has(base)) preferred.add(connectionId);
  }
  // Direct custom IDs can precede account rollout. Use public transport metadata only, never as an entitlement.
  let fallback;
  if (!preferred.size) {
    const metadata = await getCodexPublicModels();
    if (metadata?.has(base)) {
      const variants = normalize(new Map([[base, metadata.get(base)]]), metadata, catalog.headers.version);
      fallback = variants.find(m => m.id === id) || variants.find(m => m.id === base);
    }
  }
  return {
    preferred,
    modelFor(connectionId) {
      const account = catalog.accounts.get(connectionId);
      return account?.models.get(id) || account?.models.get(base) || fallback || catalog.models.get(id) || catalog.models.get(base);
    },
    invalidate(connectionId) {
      const account = catalog.accounts.get(connectionId);
      if (account && cache.get(account.key) === account) account.expiresAt = 0;
    },
  };
}
