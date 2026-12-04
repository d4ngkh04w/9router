import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getConnection: vi.fn(), getConnections: vi.fn(), getUsage: vi.fn() }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getConnection,
  getProviderConnections: mocks.getConnections,
  updateProviderConnection: vi.fn(),
}));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: mocks.getUsage }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: vi.fn() }));
vi.mock("next/server", () => ({ NextResponse: { json: (body, init) => Response.json(body, init) } }));

import { GET } from "../../src/app/api/usage/[connectionId]/route.js";
import { GET as getClientProviders } from "../../src/app/api/providers/client/route.js";

const connection = { id: "ccode-quota", provider: "ccode", authType: "apikey", apiKey: "ccode-test-key", isActive: true };
const usage = { plan: "free", quotas: { Monthly: { used: 0.001484, total: 10, unit: "USD" } } };
const call = (id = connection.id) => GET(new Request(`http://localhost/api/usage/${id}`), { params: Promise.resolve({ connectionId: id }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getConnection.mockResolvedValue(connection);
  mocks.getConnections.mockResolvedValue([connection]);
  mocks.getUsage.mockResolvedValue(usage);
});

describe("CCode quota API wiring", () => {
  it.each(["apikey", "api_key"])("accepts %s connections and fetches usage without OAuth refresh", async (authType) => {
    mocks.getConnection.mockResolvedValue({ ...connection, authType });
    expect(await (await call()).json()).toEqual(usage);
    expect(mocks.getConnection).toHaveBeenCalledExactlyOnceWith(connection.id);
    expect(mocks.getUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: "ccode", apiKey: connection.apiKey }), expect.objectContaining({ strictProxy: false }), { force: false });
  });

  it("includes CCode in the quota connection list without sending the key to the browser", async () => {
    const response = await getClientProviders(new Request("http://localhost/api/providers/client?provider=ccode"));
    const body = await response.json();
    expect(body.providerOptions).toContain("ccode");
    expect(body.connections).toEqual([{ id: connection.id, provider: "ccode", authType: "apikey", isActive: true }]);
    expect(JSON.stringify(body)).not.toContain(connection.apiKey);
  });

  it("does not query upstream for an unknown connection", async () => {
    mocks.getConnection.mockResolvedValue(null);
    expect((await call("unknown")).status).toBe(404);
    expect(mocks.getUsage).not.toHaveBeenCalled();
  });
});
