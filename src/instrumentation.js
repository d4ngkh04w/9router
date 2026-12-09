export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build"
      || process.env.NEXT_PHASE === "phase-export"
      || process.env.NEXT_PHASE === "phase-static";
    if (!isBuildPhase) {
      const { ensureOutboundProxyInitialized } = await import("@/lib/network/initOutboundProxy");
      await ensureOutboundProxyInitialized();
      await import("@/shared/services/bootstrap");
    }

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
  }
}
