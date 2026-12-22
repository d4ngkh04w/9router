import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ run: vi.fn(), get: vi.fn(() => ({ c: 1 })), transaction: (fn) => fn() }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => db }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: async () => ({ enableObservability: true, observabilityBatchSize: 1 }),
}));

import { saveRequestDetail } from "@/lib/db/repos/requestDetailsRepo.js";

describe("request detail replay privacy", () => {
  it("keeps full payloads and headers without storing private replay data", async () => {
    const content = "full-payload-".repeat(100000);
    await saveRequestDetail({
      id: "privacy-test",
      request: { headers: { authorization: "Bearer fixture" }, body: { content } },
      providerResponse: { output: [{ type: "reasoning", encrypted_content: "private-replay" }] },
    });
    await vi.waitFor(() => expect(db.run).toHaveBeenCalled());
    const stored = JSON.parse(db.run.mock.calls.find(([sql]) => sql.startsWith("INSERT INTO requestDetails"))[1].at(-1));
    expect(stored.request).toEqual({ headers: { authorization: "Bearer fixture" }, body: { content } });
    expect(stored.providerResponse.output[0].encrypted_content).toBe("[redacted]");
  });
});
