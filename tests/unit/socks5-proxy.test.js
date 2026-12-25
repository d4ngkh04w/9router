import { expect, it, vi } from "vitest";
import net from "node:net";
import http from "node:http";
import http2 from "node:http2";
import forge from "node-forge";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { CursorExecutor } from "open-sse/executors/cursor.js";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { POST } from "@/app/api/proxy-pools/route";
import { PUT } from "@/app/api/proxy-pools/[id]/route";

vi.mock("@/dashboardGuard", () => ({ isLocalRequest: () => true }));
vi.mock("@/models", () => ({
  createProxyPool: async pool => pool,
  getProxyPoolById: async id => id === "inactive"
    ? { type: "socks5", proxyUrl: "socks5h://127.0.0.1:9050", isActive: false, strictProxy: true }
    : { type: "http", proxyUrl: "http://localhost:8080" },
  updateProxyPool: async (_, patch) => patch,
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: async () => ({ providerSpecificData: { proxyPoolId: "inactive" } }),
  updateProviderConnection: vi.fn(),
}));

it("stops provider validation before sending credentials when the strict SOCKS pool is inactive", async () => {
  const { testSingleConnection } = await import("@/app/api/providers/[id]/test/testUtils.js");
  expect(await testSingleConnection("conn")).toMatchObject({ valid: false, error: "Strict proxy pool is unavailable" });
});

it("recognizes SOCKS5 on create, import and edit, respects opt-out and rejects malformed URLs", async () => {
  const proxyUrl = "socks5h://127.0.0.1:9050";
  const request = data => ({ json: async () => ({ name: "Tor", proxyUrl, ...data }) });
  const params = { params: { id: "pool" } };
  for (const res of [await POST(request()), await PUT(request(), params)]) {
    expect((await res.json()).proxyPool).toMatchObject({ type: "socks5", strictProxy: true, proxyUrl });
  }
  const optOut = await POST(request({ type: "socks5", strictProxy: false }));
  expect((await optOut.json()).proxyPool.strictProxy).toBe(false);
  expect((await POST(request({ strictProxy: "false" }))).status).toBe(400);
  for (const bad of ["socks5://", "socks5://user:secret@host:0", "socks5h://host:99999", "socks5://host/path"]) {
    const res = await PUT(request({ proxyUrl: bad }), params);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("secret");
  }
});

it("keeps ordinary HTTP and HTTPS pools and partial edits compatible", async () => {
  for (const proxyUrl of ["http://localhost:7897", "https://proxy.test:443"]) {
    const res = await POST({ json: async () => ({ proxyUrl, name: "Office" }) });
    expect((await res.json()).proxyPool).toMatchObject({ proxyUrl, type: "http" });
  }
  const res = await PUT({ json: async () => ({ name: "Renamed" }) }, { params: { id: "inactive" } });
  expect((await res.json()).proxyPool).toEqual({ name: "Renamed" });
});

// Terminate the SOCKS handshake locally. The destination cannot resolve on the host.
async function startProxy(origin, auth = false) {
  const requests = [];
  const proxy = net.createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.once("data", greeting => {
      if (greeting[0] !== 5 || !greeting.subarray(2).includes(auth ? 2 : 0)) return socket.destroy();
      socket.write(Buffer.from([5, auth ? 2 : 0]));
      if (!auth) return socket.once("data", connect);
      socket.once("data", credentials => {
        const valid = credentials.equals(Buffer.from("\x01\x04user\x04p@ss"));
        if (!valid) return socket.end(Buffer.from([1, 1]));
        socket.write(Buffer.from([1, 0]));
        socket.once("data", connect);
      });
    });
    function connect(data) {
      if (!data.subarray(0, 4).equals(Buffer.from([5, 1, 0, 3]))) return socket.destroy();
      requests.push([data.toString("ascii", 5, 5 + data[4]), data.readUInt16BE(5 + data[4])]);
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
      origin.emit("connection", socket);
    }
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  return { proxy, requests, host: `127.0.0.1:${proxy.address().port}` };
}

it.each(["socks5", "socks5h"])("%s passes domain and decoded credentials on health check and fetch", async scheme => {
  const origin = http.createServer((req, res) => {
    res.setHeader("connection", "close");
    res.end(req.headers["proxy-authorization"] || "via proxy");
  });
  const { proxy, requests, host } = await startProxy(origin, true);
  const proxyUrl = `${scheme}://user:p%40ss@${host}`;
  const testUrl = "http://pool.invalid:8080/";
  const directFetch = vi.fn();
  try {
    expect(await testProxyUrl({ proxyUrl, testUrl })).toMatchObject({ ok: true, status: 200 });
    const pool = { connectionProxyEnabled: true, connectionProxyUrl: proxyUrl, strictProxy: true };
    const res = await proxyAwareFetch(testUrl, {}, pool);
    expect(await res.text()).toBe("via proxy");
    await expect(proxyAwareFetch(testUrl, { headers: { "Proxy-Authorization": "private" } }, pool))
      .rejects.toThrow(/Proxy-Authorization/);
    expect(requests).toEqual([["pool.invalid", 8080], ["pool.invalid", 8080]]);
    await expect(proxyAwareFetch(testUrl, { directFetch }, {
      ...pool, connectionProxyUrl: `${scheme}://user:wrong@${host}`,
    })).rejects.toThrow(/strictProxy=true/);
    expect(directFetch).not.toHaveBeenCalled();
  } finally {
    proxy.close();
  }
});

it("verifies destination TLS through SOCKS5H for HTTPS and Cursor HTTP/2", async () => {
  const { pki } = forge;
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.validity.notAfter = new Date(Date.now() + 60000);
  cert.setSubject([{ name: "commonName", value: "pool.invalid" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "subjectAltName", altNames: [{ type: 2, value: "pool.invalid" }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const caPem = pki.certificateToPem(cert);
  const origin = http2.createSecureServer({
    cert: caPem, key: pki.privateKeyToPem(keys.privateKey), allowHTTP1: true,
  }, (_, res) => res.end("ok"));
  const { proxy, requests, host } = await startProxy(origin);
  const proxyUrl = `socks5h://${host}`;
  const testUrl = "https://pool.invalid/";
  try {
    expect((await testProxyUrl({ proxyUrl, testUrl, caPem })).ok).toBe(true);
    await expect(proxyAwareFetch(testUrl, {}, { enabled: true, url: proxyUrl, strictProxy: true })).rejects.toThrow();
    const session = await new CursorExecutor().openAgentHttp2Stream(testUrl, {}, undefined, proxyUrl, { ca: caPem });
    try {
      session.end();
      expect((await session.responseHeaders)[":status"]).toBe(200);
      expect(requests).toEqual(Array(3).fill(["pool.invalid", 443]));
    } finally {
      session.close();
    }
  } finally {
    proxy.close();
  }
});

it("refuses unresolved strict pools before trying a system proxy or DNS bypass", async () => {
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1234");
  vi.stubEnv("NO_PROXY", "");
  const directFetch = Object.assign(vi.fn(), { proxyCapable: true });
  try {
    await expect(proxyAwareFetch("https://api2.cursor.sh/", { directFetch }, {
      proxyPoolId: "inactive", strictProxy: true,
    })).rejects.toThrow(/none resolved/);
    expect(directFetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
