import { it, expect, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import forge from "node-forge";
import { applyPoolCa } from "@/lib/network/proxyCa";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

vi.mock("@/dashboardGuard", () => ({ isLocalRequest: (req) => req.local }));
vi.mock("@/models", () => ({ getProxyPoolById: vi.fn() }));
import { getProxyPoolById } from "@/models";

it("imports only a local public CA, preserves it on partial edits and supports removal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pool ca-"));
  const caPath = path.join(dir, "root.pem");
  const pool = {};
  const local = { local: true };
  try {
    fs.writeFileSync(caPath, tls.rootCertificates[0]);
    expect(await applyPoolCa({}, { caPath }, pool)).toBeTruthy();
    expect(await applyPoolCa(local, { caPath: "relative.pem" }, pool)).toBeTruthy();
    expect(await applyPoolCa(local, { caPath }, pool)).toBeUndefined();
    expect(pool.caPem).toContain("BEGIN CERTIFICATE");
    fs.appendFileSync(caPath, "\n-----BEGIN PRIVATE KEY-----");
    const patch = {};
    expect(await applyPoolCa(local, { caPath }, patch, pool)).toBeTruthy();
    await applyPoolCa(local, { isActive: true }, patch, pool);
    expect(patch).toEqual({});
    await applyPoolCa(local, { caPath: "" }, patch, pool);
    expect(patch).toEqual({ caPath: "", caPem: "" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("isolates CONNECT trust across pools at the same URL, retries and no-proxy routes", async () => {
  const { pki } = forge;
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 60000);
  cert.setSubject([{ name: "commonName", value: "pool.test" }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "basicConstraints", cA: true },
    { name: "subjectAltName", altNames: [{ type: 2, value: "pool.test" }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const caPem = pki.certificateToPem(cert);
  const target = https.createServer({ cert: caPem, key: pki.privateKeyToPem(keys.privateKey) }, (_, res) => {
    res.setHeader("Connection", "close");
    res.end("via pool");
  });
  const proxy = http.createServer();
  proxy.on("connect", (_, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    target.emit("connection", socket);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const url = "https://pool.test/";
  const directFetch = Object.assign(vi.fn(async () => new Response("direct")), { proxyCapable: true });
  vi.stubEnv("NO_PROXY", "*");
  try {
    getProxyPoolById.mockResolvedValue({ isActive: true, proxyUrl, caPem, strictProxy: true });
    const pool = await resolveConnectionProxyConfig({ proxyPoolId: "A" });
    expect((await testProxyUrl({ proxyUrl, caPem, testUrl: url })).ok).toBe(true);
    for (const forceFreshSocket of [false, true]) {
      const res = await proxyAwareFetch(url, { directFetch, forceFreshSocket }, pool);
      expect(await res.text()).toBe("via pool");
    }
    expect(directFetch).not.toHaveBeenCalled();
    const other = { ...pool, proxyPoolId: "B", connectionProxyCa: tls.rootCertificates[0] };
    await expect(proxyAwareFetch(url, { directFetch }, other)).rejects.toThrow();
    getProxyPoolById.mockResolvedValue({ isActive: true, proxyUrl, strictProxy: true });
    const untrusted = await resolveConnectionProxyConfig({ proxyPoolId: "C" });
    await expect(proxyAwareFetch(url, {}, untrusted)).rejects.toThrow();
    const bypass = { ...pool, connectionNoProxy: "pool.test", strictProxy: false };
    expect(await (await proxyAwareFetch(url, { directFetch }, bypass)).text()).toBe("direct");
    expect(directFetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    proxy.close();
  }
});
