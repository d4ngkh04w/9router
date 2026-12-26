import { fetchWithTimeout, parseResetTime, U } from "./shared.js";

// https://tokenharbor.ai/docs/api/allowance - Free and Pass share a 7-day window.
export async function getTokenHarborUsage(apiKey, proxyOptions = null) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return { message: "Token Harbor API key not available." };
  }

  try {
    const response = await fetchWithTimeout(U("tokenharbor").url, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey.trim()}`, Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
    }, 10000, proxyOptions);

    if (response.status === 401) return { message: "Check your Token Harbor API key." };
    if (response.status === 403) return { message: "Verify your email in Token Harbor to view usage." };
    if (!response.ok) return { message: `Token Harbor allowance API error (${response.status}).` };

    const data = await response.json().catch(() => null);
    const resetAt = parseResetTime(data?.reset_at ?? data?.period_ends_at);
    const quotas = {};
    function addAllowance(key, used, name = key) {
      if (!Number.isInteger(used) || used < 0 || used > 100) return;
      quotas[key] = { name, used, total: 100, unit: "%", remainingPercentage: 100 - used, resetAt };
    }

    let message;
    if (data?.free_unavailable === true) {
      message = "Free allowance is unavailable for this Token Harbor account.";
    } else if (data?.models_enabled === false) {
      message = "Free models are disabled in Token Harbor under Data & privacy.";
    } else {
      addAllowance("Free allowance", data?.used_pct);
      const free = quotas["Free allowance"];
      // Only the account's live list can authorize a free ping. Bare IDs are paid.
      if (free && data.models_enabled === true && data.exhausted === false && Array.isArray(data.models)) {
        free.pingModel = data.models.find((id) => typeof id === "string" && /^[\w.-]+(?:\/[\w.-]+)*:free$/.test(id));
        free.inactive = data.activated === false && data.reset_at == null && data.period_ends_at == null;
      }
    }

    let plan = "Free Access";
    if (data?.on_plan === true) {
      plan = typeof data.plan_name === "string" && data.plan_name.trim() || "Pass";
      addAllowance("Pass allowance", data.plan_used_pct, plan);
    }
    if (!Object.keys(quotas).length) return { message: message || "No valid Token Harbor allowance data." };
    return { plan, quotas, message };
  } catch {
    return { message: "Could not fetch Token Harbor usage. Try again." };
  }
}
