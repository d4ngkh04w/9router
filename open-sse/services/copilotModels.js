/**
 * GitHub Copilot model catalog fetcher.
 *
 * Calls Copilot's `GET /models` endpoint to get the live catalog for an
 * authenticated account, so `/v1/models` reflects what the account can
 * actually use (e.g. newly shipped `claude-opus-4.8`, `gpt-5.5`) instead of
 * the hand-maintained static registry, which inevitably lags behind.
 *
 * Returns chat-capable models the account's policy allows. Embeddings and
 * disabled models are filtered out.
 */

import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { COPILOT_AUTO_MODEL, COPILOT_CLIENT_HEADERS } from "../providers/registry/github.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { OPENAI_BLOCK, ROLE } from "../translator/schema/index.js";
import { refreshCopilotToken } from "./tokenRefresh.js";

export const COPILOT_MODELS_URL = "https://api.githubcopilot.com/models";
const FETCH_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes per credential
const AUTO_URL = "https://api.githubcopilot.com/auto";
const AUTO_REFRESH_MS = 5 * 60_000;

const catalogCache = new Map();

export function copilotToken(credentials) {
  return credentials?.copilotToken || credentials?.providerSpecificData?.copilotToken || credentials?.accessToken;
}

async function loadCopilotCatalog(token, { signal, proxyOptions, forceRefresh } = {}) {
  const now = Date.now();
  const cached = catalogCache.get(token);
  if (!forceRefresh && cached?.expiresAt > now) return cached.models;

  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await proxyAwareFetch(COPILOT_MODELS_URL, {
    method: "GET",
    headers: { ...COPILOT_CLIENT_HEADERS, Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }, proxyOptions);
  if (!response.ok) {
    const err = new Error(`Copilot /models returned ${response.status}`);
    err.status = response.status;
    err.response = response;
    throw err;
  }
  const data = await response.json();
  const models = copilotChatModels(data?.data);
  for (const [key, entry] of catalogCache) if (entry.expiresAt <= now) catalogCache.delete(key);
  if (models.length) catalogCache.set(token, { expiresAt: now + CACHE_TTL_MS, models });
  return models;
}

// Auto is a virtual model. Some accounts advertise only its pool, not an Auto row.
export function copilotChatModels(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const models = [];
  for (const m of raw) {
    if (typeof m?.id !== "string" || !m.id || seen.has(m.id)) continue;
    const caps = m.capabilities;
    if (caps?.type ? caps.type !== "chat" : typeof caps?.supports?.tool_calls !== "boolean") continue;
    if (m.policy && m.policy.state !== "enabled") continue;
    seen.add(m.id);
    models.push(m);
  }
  const pool = models.filter(m => m.auto === true || typeof m.billing?.auto_discount === "number");
  if (pool.length && !raw.some(m => m?.id === COPILOT_AUTO_MODEL.id)) {
    // Any pool member can serve the next session, so advertise the smallest known limits.
    const limits = pool.map(m => m.capabilities.limits);
    const contexts = limits.map(l => l?.max_context_window_tokens ?? l?.max_prompt_tokens).filter(Number.isFinite);
    const outputs = limits.map(l => l?.max_output_tokens).filter(Number.isFinite);
    models.push({
      ...COPILOT_AUTO_MODEL,
      ...(contexts.length && { contextLength: Math.min(...contexts) }),
      ...(outputs.length && { maxOutputTokens: Math.min(...outputs) }),
    });
  }
  return models;
}

/**
 * Resolve the live Copilot model catalog for a connection.
 *
 * @param {object} credentials Connection record (accessToken, refreshToken,
 *   providerSpecificData {copilotToken, copilotTokenExpiresAt}).
 * @param {object} [options]
 * @param {boolean} [options.forceRefresh] Bypass the per-credential cache.
 * @param {object}  [options.log] Logger.
 * @param {function} [options.onCredentialsRefreshed] Persist a refreshed
 *   Copilot token back to your store. Called with `{ copilotToken,
 *   copilotTokenExpiresAt }` whenever a 401 triggers a refresh.
 * @returns {Promise<{ models: object[] } | null>}
 */
export async function resolveCopilotModels(credentials, options = {}) {
  const token = copilotToken(credentials);
  if (!token) {
    options.log?.debug?.("COPILOT_MODELS", "No copilotToken/accessToken; skipping live fetch");
    return null;
  }

  let chat;
  try {
    chat = await loadCopilotCatalog(token, options);
  } catch (err) {
    // A 401/403 means the Copilot token is stale — refresh from the GitHub
    // access token and retry once.
    if (err && (err.status === 401 || err.status === 403) && credentials.accessToken) {
      options.log?.info?.("COPILOT_MODELS", `Got ${err.status}; refreshing Copilot token`);
      const refreshed = await refreshCopilotToken(credentials.accessToken);
      if (refreshed?.token) {
        if (typeof options.onCredentialsRefreshed === "function") {
          try {
            await options.onCredentialsRefreshed({
              copilotToken: refreshed.token,
              copilotTokenExpiresAt: refreshed.expiresAt,
            });
          } catch (e) {
            options.log?.warn?.("COPILOT_MODELS", `onCredentialsRefreshed failed: ${e?.message || e}`);
          }
        }
        try {
          chat = await loadCopilotCatalog(refreshed.token, options);
        } catch (err2) {
          options.log?.warn?.("COPILOT_MODELS", `Retry after refresh failed: ${err2?.message || err2}`);
          return null;
        }
      } else {
        options.log?.warn?.("COPILOT_MODELS", "Token refresh did not return a token");
        return null;
      }
    } else {
      options.log?.warn?.("COPILOT_MODELS", `Live model fetch failed: ${err?.message || err}`);
      return null;
    }
  }

  if (!chat.length) return null;
  const models = chat.map(m => {
    const model = { id: m.id, name: m.name || m.id };
    if (m.id === COPILOT_AUTO_MODEL.id) {
      model.capabilities = getCapabilitiesForModel("github", m.id);
      if (m.contextLength) model.capabilities.contextWindow = m.contextLength;
      if (m.maxOutputTokens) model.capabilities.maxOutput = m.maxOutputTokens;
    }
    return model;
  });
  return { models };
}

export function clearCopilotModelCache() {
  catalogCache.clear();
}

export function hasCopilotImage(content) {
  return Array.isArray(content) && content.some(p => p?.type === OPENAI_BLOCK.IMAGE_URL || p?.type === OPENAI_BLOCK.IMAGE);
}

function autoPrompt(messages) {
  const content = messages?.findLast(m => m?.role === ROLE.USER)?.content;
  if (!Array.isArray(content)) return { prompt: typeof content === "string" ? content : "" };
  const prompt = content.filter(p => p?.type === OPENAI_BLOCK.TEXT).map(p => p.text).join("\n");
  return hasCopilotImage(content) ? { prompt, has_image: true } : { prompt };
}

export async function selectCopilotRoute(token, { body, signal, proxyOptions, log }) {
  let catalog;
  try {
    catalog = await loadCopilotCatalog(token, { signal, proxyOptions });
  } catch (err) {
    if (err.response) return { response: err.response, url: COPILOT_MODELS_URL };
    throw err;
  }
  if (!catalog.some(m => m.id === COPILOT_AUTO_MODEL.id)) {
    throw new Error("Copilot Auto is not available for this account");
  }
  const candidates = catalog.filter(m => m.id !== COPILOT_AUTO_MODEL.id);
  const timeout = AbortSignal.timeout(5000);
  let response, pick;
  try {
    response = await proxyAwareFetch(AUTO_URL, {
      method: "POST",
      headers: { ...COPILOT_CLIENT_HEADERS, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(autoPrompt(body.messages)),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }, proxyOptions);
    // Preserve auth, quota and policy errors for the normal account/refresh loop.
    if (!response.ok && response.status < 500) return { response, url: AUTO_URL };
    if (response.ok) pick = await response.json();
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  const selected = candidates.find(m => m.id === pick?.selected_model?.id);
  const expiresAt = pick?.expires_at * 1000;
  if (selected && typeof pick.session_token === "string" && pick.session_token &&
      Number.isFinite(expiresAt) && expiresAt > Date.now()) {
    return { model: selected, token: pick.session_token, until: expiresAt - AUTO_REFRESH_MS };
  }

  // Auto-only models require a router-issued token; never send them directly.
  const fallback = candidates.find(m => m.is_chat_fallback) || candidates.find(m => m.billing?.auto_discount > 0);
  if (!fallback) {
    if (response && !response.ok) return { response, url: AUTO_URL };
    throw new Error("Copilot Auto could not select an available model");
  }
  log?.warn?.("GITHUB", `Copilot Auto unavailable; using ${fallback.id}`);
  return { model: fallback, until: Date.now() + AUTO_REFRESH_MS };
}
