import { isSocks5Url, parseSocks5Proxy } from "open-sse/utils/socks5.js";

const RELAY_TYPES = ["vercel", "cloudflare", "deno", "netlify"];

export function applyPoolProtocol(body, updates, existing = {}) {
  const url = updates.proxyUrl ?? existing.proxyUrl;
  if (body.strictProxy !== undefined) {
    if (isSocks5Url(url) && typeof body.strictProxy !== "boolean") return "Strict Proxy must be a boolean";
    updates.strictProxy = body.strictProxy === true;
  }
  if (updates.proxyUrl === undefined && body.type === undefined) return;

  const type = body.type ?? existing.type;
  if (isSocks5Url(url)) {
    if (RELAY_TYPES.includes(type)) return "Relay pools require an HTTP(S) URL";
    try {
      parseSocks5Proxy(url);
    } catch (error) {
      return error.message;
    }
    updates.type = "socks5";
    if (body.strictProxy === undefined && !isSocks5Url(existing.proxyUrl)) updates.strictProxy = true;
  } else {
    if (body.type === "socks5" || body.type === "socks5h") return "Expected a socks5:// or socks5h:// URL";
    updates.type = RELAY_TYPES.includes(type) ? type : "http";
  }
}
