import { PROVIDERS } from "../../providers/index.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { parseResetTime, toFiniteNumber, U } from "./shared.js";

const WINDOW_LABELS = {
  five_hour: "Session (5h)",
  weekly: "Weekly (7d)",
  monthly: "Monthly",
};

export async function getCCodeUsage(apiKey, proxyOptions = null) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "CCode API key not available. Add a key to view usage." };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await proxyAwareFetch(
      U("ccode").url,
      {
        method: "GET",
        headers: {
          ...PROVIDERS.ccode.headers,
          Authorization: `Bearer ${apiKey.trim()}`,
          Accept: "application/json",
        },
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      },
      proxyOptions,
    );

    if (response.status === 401 || response.status === 403) {
      return { message: "CCode authentication failed. Check the API key." };
    }
    if (response.status === 429) {
      return { message: "CCode usage is rate-limited. Please try again later." };
    }
    if (!response.ok) {
      return { message: `CCode limits API error (${response.status}).` };
    }

    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { message: "CCode limits response was not valid JSON." };
    }

    const quotas = {};
    for (const [key, name] of Object.entries(WINDOW_LABELS)) {
      const window = data.windows?.[key];
      const used = toFiniteNumber(window?.used, null);
      const total = toFiniteNumber(window?.limit, null);
      if (used === null || used < 0 || total === null || total <= 0) continue;
      quotas[name] = {
        used,
        total,
        remainingPercentage: Math.max(0, Math.min(100, ((total - used) / total) * 100)),
        resetAt: parseResetTime(window.resets_at),
        unlimited: false,
        unit: "USD",
      };
    }

    const plan = typeof data.plan === "string" && data.plan.trim() ? data.plan.trim() : "CCode";
    return Object.keys(quotas).length > 0
      ? { plan, quotas }
      : { plan, quotas, message: "CCode connected. No capped usage windows reported for this key." };
  } catch (error) {
    return {
      message: controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError"
        ? "CCode usage request timed out. Try again."
        : error?.name === "SyntaxError"
        ? "CCode limits response was not valid JSON."
        : "Could not fetch CCode usage. Try again.",
    };
  } finally {
    clearTimeout(timeout);
  }
}
