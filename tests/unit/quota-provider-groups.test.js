import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchQuotaConnections, groupQuotaAccounts } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/providerGroups.js";

afterEach(() => vi.unstubAllGlobals());

describe("Quota Tracker provider groups", () => {
  it("includes all 16 Codex accounts even when the API splits them across pages", async () => {
    const accounts = ["antigravity", "ccode", "codex", "commandcode", "deepseek"].flatMap((provider, i) =>
      Array.from({ length: [5, 1, 16, 1, 1][i] }, (_, n) => ({ provider, id: `${provider}-${n}` })),
    );
    const first = [...accounts.slice(0, 18), ...accounts.slice(22)];
    const second = accounts.slice(18, 22);
    const request = vi.fn(async (url) => {
      const params = new URL(url, "http://localhost").searchParams;
      expect(params.get("accountStatus")).toBe("active");
      return Response.json({
        connections: params.get("page") === "1" ? first : second,
        pagination: { totalPages: 2 },
      });
    });
    vi.stubGlobal("fetch", request);

    const { connections } = await fetchQuotaConnections("all", "active");
    const groups = groupQuotaAccounts(connections, {}, {}, {}, {});
    expect(request).toHaveBeenCalledTimes(2);
    expect(connections).toHaveLength(24);
    expect(groups.map((group) => group.accounts.length)).toEqual([5, 1, 16, 1, 1]);
    expect(groups[2].accounts).toEqual(accounts.slice(6, 22));
  });

  it("counts the visible readings without changing account order, hiding empty accounts or inventing quota", () => {
    const accounts = ["a", "b", "c", "d"].map((id) => ({ provider: "antigravity", id, isActive: id !== "d" }));
    const weekly = Object.freeze({ name: "Weekly", modelKey: "gemini_weekly", remainingPercentage: 90 });
    const quotaData = {
      a: { quotas: [weekly, { name: "Session", modelKey: "gemini_session", remainingPercentage: 0 }] },
      b: { quotas: [] },
      c: { quotas: [{ name: "Session", remainingPercentage: 0 }] },
    };
    const [group] = groupQuotaAccounts(accounts, quotaData, { antigravity: { hidden: ["gemini_session"] } }, {}, {});
    expect(group.counts).toEqual({ green: 1, unknown: 1, red: 1, off: 1 });
    expect(group.accounts).toEqual(accounts);
    expect(quotaData.a.quotas).toHaveLength(2);
    expect(quotaData.b.quotas).toEqual([]);
  });
});
