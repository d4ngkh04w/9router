import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import {
  getClineAccessToken,
  getClineAuthorizationHeader,
} from "../../open-sse/shared/clineAuth.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

test("getClineAccessToken keeps an existing workos: prefix", () => {
  const token = "workos:eyJhbGciOiJSUzI1NiJ9.eyJwYXAiJ9";
  assert.equal(getClineAccessToken(token), token);
  assert.equal(getClineAccessToken(`  ${token}  `), token);
});

test("getClineAccessToken prefixes a bare WorkOS JWT with workos:", () => {
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJwYXAiJ9";
  assert.equal(getClineAccessToken(jwt), `workos:${jwt}`);
});

test("getClineAccessToken does NOT prefix ClinePass API keys", () => {
  // ClinePass API keys are opaque strings (e.g. clp_…). Sending them as
  // `workos:clp_…` makes api.cline.bot respond 401.
  assert.equal(getClineAccessToken("clp_1234567890abcdef"), "clp_1234567890abcdef");
  assert.equal(getClineAccessToken("sk-9r-abcdef"), "sk-9r-abcdef");
  assert.equal(getClineAccessToken(""), "");
  assert.equal(getClineAccessToken("   "), "");
  assert.equal(getClineAccessToken(undefined), "");
  assert.equal(getClineAccessToken(null), "");
});

test("getClineAuthorizationHeader builds a Bearer header without double prefixing", () => {
  assert.equal(getClineAuthorizationHeader("clp_abc"), "Bearer clp_abc");
  assert.equal(
    getClineAuthorizationHeader("eyJpeg.eyJbG"),
    "Bearer workos:eyJpeg.eyJbG"
  );
  assert.equal(
    getClineAuthorizationHeader("workos:eyJpeg.eyJbG"),
    "Bearer workos:eyJpeg.eyJbG"
  );
});

const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJ0ZXN0Ijp0cnVlfQ.synthetic";

for (const provider of ["cline", "clinepass"]) {
  test(`${provider} executor preserves WorkOS formatting in the final auth header`, () => {
    const executor = new DefaultExecutor(provider);
    for (const accessToken of [jwt, `workos:${jwt}`, `  ${jwt}  `]) {
      const credentials = Object.freeze({ accessToken });
      assert.equal(executor.buildHeaders(credentials).Authorization, `Bearer workos:${jwt}`);
    }
  });

  test(`${provider} executor keeps opaque API keys and API-key priority`, () => {
    const executor = new DefaultExecutor(provider);
    assert.equal(
      executor.buildHeaders({ apiKey: "clp_test_key", accessToken: jwt }).Authorization,
      "Bearer clp_test_key",
    );
  });

  test(`${provider} executor applies credentials after transport header overlays`, () => {
    const executor = new DefaultExecutor(provider);
    const headers = executor.buildHeaders({
      accessToken: jwt,
      runtimeTransport: {
        headers: { Authorization: "Bearer stale-transport-token" },
        auth: executor.config.auth,
      },
    });
    assert.equal(headers.Authorization, `Bearer workos:${jwt}`);
  });

  test.each([false, true])(`${provider} sends normalized OAuth auth with stream=%s`, async (stream) => {
    proxyAwareFetch.mockReset();
    proxyAwareFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const executor = new DefaultExecutor(provider);
    const result = await executor.execute({
      model: "cline-free/test-model",
      body: { model: "cline-free/test-model", messages: [{ role: "user", content: "Reply OK" }], stream },
      stream,
      credentials: { accessToken: jwt },
    });
    assert.equal(result.response.status, 200);
    assert.equal(proxyAwareFetch.mock.calls.length, 1);
    const [url, options] = proxyAwareFetch.mock.calls[0];
    assert.equal(url, executor.config.baseUrl);
    assert.equal(options.headers.Authorization, `Bearer workos:${jwt}`);
  });
}

test("other bearer providers do not receive Cline token formatting", () => {
  const executor = new DefaultExecutor("openai");
  assert.equal(executor.buildHeaders({ accessToken: jwt }).Authorization, `Bearer ${jwt}`);
});
