import codex from "../providers/registry/codex.js";

export const CODEX_STABLE_VERSION = /^\d+\.\d+\.\d+$/;
const SIX_HOURS = 6 * 60 * 60 * 1000;
const RETRY = 5 * 60 * 1000;
const NPM_URL = "https://registry.npmjs.org/@openai%2Fcodex/latest";
const CATALOG_URL = "https://raw.githubusercontent.com/openai/codex/refs/heads/main/codex-rs/models-manager/models.json";
export const CODEX_MODELS_URL = new URL("models", codex.transport.baseUrl).href;

// Public metadata never receives a connection, token or custom headers.
function cachedPublicJson(url, parse) {
  let value, pending, expiresAt = 0;
  return async () => {
    if (Date.now() < expiresAt) return value;
    if (pending) return pending;
    pending = (async () => {
      try {
        const response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000) });
        const next = response.ok && parse(await response.json());
        if (next) {
          value = next;
          expiresAt = Date.now() + SIX_HOURS;
          return value;
        }
      } catch { /* keep last good value */ }
      expiresAt = Date.now() + RETRY;
      return value;
    })();
    try { return await pending; } finally { pending = null; }
  };
}

export function codexModelIndex(data) {
  const list = Array.isArray(data) ? data : data?.models ?? data?.data ?? data?.results;
  if (!Array.isArray(list)) return null;
  const index = new Map();
  for (const row of list) {
    const id = row?.slug || row?.id || row?.model;
    if (typeof id === "string" && /^[a-zA-Z0-9][\w.-]{0,127}$/.test(id)) index.set(id, row);
  }
  return index.size ? index : null;
}

const latestVersion = cachedPublicJson(NPM_URL, ({ version }) => typeof version === "string" && CODEX_STABLE_VERSION.test(version) && version);
export const getCodexPublicModels = cachedPublicJson(CATALOG_URL, codexModelIndex);

export function codexAccountId(data) {
  return data?.workspaceId || data?.chatgptAccountId || data?.accountId;
}

const canonical = { "user-agent": "User-Agent", version: "version", originator: "originator" };

export async function codexClientHeaders(overrides = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(overrides)) {
    const key = name.toLowerCase();
    headers[Object.hasOwn(canonical, key) ? canonical[key] : name] = value;
  }
  const agent = headers["User-Agent"];
  const agentVersion = agent?.match(/^codex_cli_rs\/(\d+\.\d+\.\d+)(?=\s|$)/)?.[1];
  const version = [headers.version, agentVersion, process.env.CODEX_CLIENT_VERSION].find(v => v && CODEX_STABLE_VERSION.test(v))
    || await latestVersion() || codex.transport.cliVersion;
  return {
    originator: codex.transport.headers.originator,
    ...headers,
    version,
    "User-Agent": agentVersion ? agent.replace(agentVersion, version) : agent || `codex_cli_rs/${version}`,
  };
}
