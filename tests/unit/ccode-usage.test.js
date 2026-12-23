import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { USAGE_SUPPORTED_PROVIDERS, USAGE_APIKEY_PROVIDERS } from "../../src/shared/constants/providers.js";
import { formatQuotaAmount, getRemainingPercentage, parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

const LIMITS_URL = "https://api.ccode.si/v1/limits";
const SAMPLE_LIMITS = {
  plan: "free",
  windows: {
    five_hour: { used: 0, limit: 2, remaining: 2, percent: 0, resets_at: null },
    weekly: { used: 0.001484, limit: 5, remaining: 4.998516, percent: 0, resets_at: "2026-12-06T11:00:08.122Z" },
    monthly: { used: 0.001484, limit: 10, remaining: 9.998516, percent: 0, resets_at: "2026-12-29T11:00:08.122Z" },
  },
  models: {},
  limited: null,
  tiers: {
    paid: null,
    topup: {
      plan: "topup",
      windows: { weekly: { used: 0, limit: 50, percent: 0, resets_at: null } },
    },
  },
};
const jsonResponse = (body, status = 200) => Response.json(body, { status });
const callUsage = (apiKey = "ccode-test-key", proxyOptions = null) =>
  getUsageForProvider({ provider: "ccode", authType: "apikey", apiKey }, proxyOptions);

beforeEach(() => vi.mocked(proxyAwareFetch).mockReset());
afterEach(() => vi.useRealTimers());

describe("CCode quota tracker", () => {
  it("enables API-key quota discovery through the registry", () => {
    expect(USAGE_SUPPORTED_PROVIDERS).toContain("ccode");
    expect(USAGE_APIKEY_PROVIDERS).toContain("ccode");
    expect(PROVIDERS.ccode.usage.url).toBe(LIMITS_URL);
  });

  it("GETs the fixed limits URL with the saved key and connection proxy, without cookies or chat", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse(SAMPLE_LIMITS));
    const proxy = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:8080" };
    await callUsage("  ccode-test-key  ", proxy);
    expect(proxyAwareFetch).toHaveBeenCalledExactlyOnceWith(LIMITS_URL, expect.objectContaining({
      method: "GET",
      headers: { Authorization: "Bearer ccode-test-key", Accept: "application/json", "User-Agent": "CCode/1.12.10", "x-ccode-client": "cli" },
      redirect: "error",
      cache: "no-store",
      signal: expect.any(AbortSignal),
    }), proxy);
    expect(proxyAwareFetch.mock.calls[0][1].body).toBeUndefined();
  });

  it("maps the live free-plan shape without rounding small spend or inventing a session reset", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse(SAMPLE_LIMITS));
    const usage = await callUsage();
    expect(usage.plan).toBe("free");
    expect(usage.message).toBeUndefined();
    expect(Object.keys(usage.quotas)).toEqual(["Session (5h)", "Weekly (7d)", "Monthly"]);
    expect(usage.quotas["Session (5h)"]).toEqual({
      used: 0, total: 2, remainingPercentage: 100, resetAt: null, unlimited: false, unit: "USD",
    });
    expect(usage.quotas["Weekly (7d)"]).toMatchObject({
      used: 0.001484, total: 5, resetAt: SAMPLE_LIMITS.windows.weekly.resets_at, unit: "USD",
    });
    expect(usage.quotas.Monthly.used).toBe(0.001484);
    expect(usage.quotas.Monthly.total).toBe(10);
    expect(usage.quotas.Monthly.remainingPercentage).toBeCloseTo(99.98516);
    expect(JSON.stringify(usage)).not.toContain("ccode-test-key");
    expect(usage.tiers).toBeUndefined();
  });

  it("uses account limits instead of free-plan constants and clamps exhausted windows", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      plan: "pro-monthly",
      windows: {
        monthly: { used: "83.125", limit: "70", resets_at: 1798761600 },
        weekly: { used: 17.5, limit: 35, resets_at: "2026-12-07T00:00:00Z" },
        five_hour: { used: 7, limit: 14 },
      },
    }));
    const usage = await callUsage();
    expect(usage.plan).toBe("pro-monthly");
    expect(Object.keys(usage.quotas)).toEqual(["Session (5h)", "Weekly (7d)", "Monthly"]);
    expect(usage.quotas["Session (5h)"]).toMatchObject({ used: 7, total: 14, remainingPercentage: 50 });
    expect(usage.quotas.Monthly).toMatchObject({ used: 83.125, total: 70, remainingPercentage: 0, resetAt: new Date(1798761600000).toISOString() });
  });

  it("skips uncapped top-up windows instead of showing fake zero or unlimited allowances", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse({
      plan: "topup",
      windows: {
        five_hour: { used: 0, limit: null, percent: null, resets_at: null },
        weekly: { used: 12.5, limit: 50, percent: 25, resets_at: null },
        monthly: { used: 0, limit: null, percent: null, resets_at: null },
      },
    }));
    const usage = await callUsage();
    expect(Object.keys(usage.quotas)).toEqual(["Weekly (7d)"]);
    expect(usage.quotas["Weekly (7d)"]).toMatchObject({ used: 12.5, total: 50, remainingPercentage: 75, resetAt: null });
  });

  it.each([undefined, null, "", "   ", 123])("does not fetch without a usable key (%s)", async (key) => {
    const usage = await getUsageForProvider({ provider: "ccode", apiKey: key });
    expect(usage.message).toMatch(/key not available/i);
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 500])("reports HTTP %s without returning an error body containing credentials", async (status) => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse({ error: { message: "Bearer ccode-test-key" } }, status));
    const usage = await callUsage();
    expect(usage.message).toMatch(status === 401 || status === 403 ? /authentication failed/i : status === 429 ? /rate-limited/i : /500/);
    expect(usage.quotas).toBeUndefined();
    expect(JSON.stringify(usage)).not.toContain("ccode-test-key");
  });

  it.each([{}, { windows: {} }, { windows: { five_hour: { used: 0, limit: 0 }, weekly: { used: -1, limit: 5 }, monthly: { used: null, limit: 10 } } }])("does not fabricate quota for missing or invalid data (%j)", async (body) => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse(body));
    const usage = await callUsage();
    expect(usage).toMatchObject({ plan: "CCode", quotas: {}, message: expect.stringMatching(/no capped usage windows/i) });
  });

  it.each(["<html>Sign in</html>", "null", "[]"])("handles unexpected response bodies (%s)", async (body) => {
    proxyAwareFetch.mockResolvedValueOnce(new Response(body));
    const usage = await callUsage();
    expect(usage.message).toMatch(/not valid JSON/i);
    expect(usage.quotas).toBeUndefined();
  });

  it("hides credentials in network failures", async () => {
    proxyAwareFetch.mockRejectedValueOnce(new Error("request failed with Bearer ccode-test-key"));
    expect(await callUsage()).toEqual({ message: "Could not fetch CCode usage. Try again." });
  });

  it("aborts a stalled limits request after ten seconds", async () => {
    vi.useFakeTimers();
    proxyAwareFetch.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const pending = callUsage();
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ message: "CCode usage request timed out. Try again." });
    expect(proxyAwareFetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("keeps the timeout active while reading a stalled JSON response body", async () => {
    vi.useFakeTimers();
    proxyAwareFetch.mockImplementationOnce(async (_url, { signal }) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode("{"));
        signal.addEventListener("abort", () => stream.error(new DOMException("Aborted", "AbortError")), { once: true });
      },
    })));
    const pending = callUsage();
    await vi.advanceTimersByTimeAsync(10000);
    expect(await pending).toEqual({ message: "CCode usage request timed out. Try again." });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps USD units, exact usage, remaining percentage and reset dates in dashboard rows", async () => {
    proxyAwareFetch.mockResolvedValueOnce(jsonResponse(SAMPLE_LIMITS));
    const rows = parseQuotaData("ccode", await callUsage());
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ name: "Weekly (7d)", used: 0.001484, total: 5, unit: "USD", resetAt: SAMPLE_LIMITS.windows.weekly.resets_at });
    expect(rows[1].remaining).toBeUndefined();
    expect(rows[1].remainingPercentage).toBeCloseTo(99.97032);
    expect(getRemainingPercentage(rows[1])).toBe(100);
  });

  it("rounds USD amounts to at most three decimal places without changing non-currency counts", () => {
    expect(formatQuotaAmount(0.001484, "USD")).toBe((0.001).toLocaleString());
    expect(formatQuotaAmount(0.001584, "USD")).toBe((0.002).toLocaleString());
    expect(formatQuotaAmount(0.001484, "USD")).not.toBe(formatQuotaAmount(0, "USD"));
    expect(formatQuotaAmount(5, "USD")).toBe((5).toLocaleString(undefined, { minimumFractionDigits: 2 }));
    expect(formatQuotaAmount(1234)).toBe((1234).toLocaleString());
  });
});
