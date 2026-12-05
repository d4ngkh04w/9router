import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb", () => ({ getRequestDetails: vi.fn() }));

import { getRequestDetails } from "@/lib/usageDb";
import { GET } from "@/app/api/usage/request-details/route.js";

beforeEach(() => vi.clearAllMocks());

describe("request-details full payloads", () => {
  it("returns all four payloads and metadata without masking or truncation", async () => {
    const content = "full-payload-".repeat(2048);
    const result = {
      details: [{
        id: "detail-1",
        provider: "opencode",
        model: "test-model",
        tokens: { prompt_tokens: 10, completion_tokens: 5 },
        request: { headers: { authorization: "Bearer test-key", cookie: "session=test-cookie" }, body: { input: content } },
        providerRequest: { headers: { "x-api-key": "test-provider-key" }, body: { messages: [{ role: "user", content }] } },
        providerResponse: { headers: { "set-cookie": "test-provider-cookie" }, body: content },
        response: { output: [{ type: "function_call", arguments: content }] }
      }],
      pagination: { page: 2, pageSize: 1, totalItems: 3, totalPages: 3, hasNext: true, hasPrev: true }
    };
    getRequestDetails.mockResolvedValue(result);

    const res = await GET(new Request("http://localhost/api/usage/request-details?page=2&pageSize=1&provider=opencode"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
    expect(getRequestDetails).toHaveBeenCalledExactlyOnceWith({ page: 2, pageSize: 1, provider: "opencode" });
  });

  it.each([[], [{ id: "sparse", status: "error" }]])("preserves empty or sparse details: %j", async (details) => {
    const result = { details, pagination: { page: 1, pageSize: 20 } };
    getRequestDetails.mockResolvedValue(result);
    const res = await GET(new Request("http://localhost/api/usage/request-details"));
    expect(await res.json()).toEqual(result);
  });
});
