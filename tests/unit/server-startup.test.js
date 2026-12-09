import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initConsoleLogCapture: vi.fn(),
  installCatalogSource: vi.fn(),
  installCustomCapsSource: vi.fn(),
  startModelCatalogSync: vi.fn(),
  ensureOutboundProxyInitialized: vi.fn(),
  initializeApp: vi.fn(),
}));

vi.mock("@/lib/consoleLogBuffer", () => ({
  initConsoleLogCapture: mocks.initConsoleLogCapture,
}));
vi.mock("open-sse/providers/catalogOverride.js", () => ({
  installCatalogSource: mocks.installCatalogSource,
}));
vi.mock("open-sse/providers/customCapsOverride.js", () => ({
  installCustomCapsSource: mocks.installCustomCapsSource,
}));
vi.mock("@/lib/modelCatalog/sync.js", () => ({
  startModelCatalogSync: mocks.startModelCatalogSync,
}));
vi.mock("@/lib/network/initOutboundProxy", () => ({
  ensureOutboundProxyInitialized: mocks.ensureOutboundProxyInitialized,
}));
vi.mock("@/shared/services/initializeApp.js", () => ({
  default: mocks.initializeApp,
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", "phase-production-server");
  mocks.installCatalogSource.mockResolvedValue(undefined);
  mocks.installCustomCapsSource.mockResolvedValue(undefined);
  mocks.ensureOutboundProxyInitialized.mockResolvedValue(true);
  mocks.initializeApp.mockResolvedValue(undefined);
  delete global.__appBootstrapped;
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete global.__appBootstrapped;
});

describe("server startup", () => {
  it("bootstraps background services without a dashboard or API request", async () => {
    const started = [];
    mocks.ensureOutboundProxyInitialized.mockImplementation(async () => { started.push("proxy"); return true; });
    mocks.initializeApp.mockImplementation(async () => { started.push("bootstrap"); });
    const { register } = await import("../../src/instrumentation.js");

    await register();

    expect(started).toEqual(["proxy", "bootstrap"]);
    expect(mocks.installCatalogSource).toHaveBeenCalledTimes(1);
    expect(mocks.installCustomCapsSource).toHaveBeenCalledTimes(1);
    expect(mocks.initializeApp).toHaveBeenCalledTimes(1);
    expect(global.__appBootstrapped).toBe(true);
  });

  it("does not bootstrap twice after a module reload", async () => {
    const first = await import("../../src/instrumentation.js");
    await first.register();
    vi.resetModules();
    const second = await import("../../src/instrumentation.js");
    await second.register();

    expect(mocks.initializeApp).toHaveBeenCalledTimes(1);
  });

  for (const phase of ["phase-production-build", "phase-export", "phase-static"]) {
    it(`does not start background services during ${phase}`, async () => {
      vi.stubEnv("NEXT_PHASE", phase);
      const { register } = await import("../../src/instrumentation.js");

      await register();

      expect(mocks.ensureOutboundProxyInitialized).not.toHaveBeenCalled();
      expect(mocks.initializeApp).not.toHaveBeenCalled();
      expect(global.__appBootstrapped).toBeUndefined();
    });
  }

  it("does not load server services in the edge runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const { register } = await import("../../src/instrumentation.js");

    await register();

    expect(mocks.initConsoleLogCapture).not.toHaveBeenCalled();
    expect(mocks.installCustomCapsSource).not.toHaveBeenCalled();
    expect(mocks.ensureOutboundProxyInitialized).not.toHaveBeenCalled();
    expect(mocks.initializeApp).not.toHaveBeenCalled();
  });
});
