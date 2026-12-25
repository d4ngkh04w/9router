import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels, getProviderConnections } from "@/models";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getModelsByProviderId, PROVIDER_ID_TO_ALIAS } from "@/shared/constants/models";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { activeCatalogProviders, catalogModelsByProvider } from "@/shared/utils/selectableModels";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getCodexCatalog } from "@/sse/services/codexModels.js";

// GET /api/models - Get models with aliases
export async function GET() {
  try {
    const connections = await getProviderConnections({ isActive: true });
    if (!connections.length) return NextResponse.json({ models: [] });

    const [modelAliases, disabled, custom, catalogs] = await Promise.all([
      getModelAliases(), getDisabledModels(), getCustomModels(),
      readProviderCatalogs(activeCatalogProviders(connections)),
    ]);
    const saved = catalogModelsByProvider(catalogs);
    const enabledByProvider = new Map();
    const models = [];
    for (const providerId of new Set(connections.map(c => c.provider))) {
      const provider = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const alias = getProviderAlias(providerId);
      const keys = new Set([providerId, provider, alias]);
      const blocked = new Set([...keys].flatMap(key => disabled[key] || []));
      if (blocked.has("*")) continue;

      const accounts = connections.filter(c => c.provider === providerId);
      const selections = accounts.map(c => c.providerSpecificData?.enabledModels);
      const enabled = new Set(selections.filter(Array.isArray).flat());
      // Codex combines each account's own catalog, including unrestricted accounts.
      const codex = providerId === "codex" ? await getCodexCatalog(accounts) : null;
      if (codex && selections.some(ids => !ids?.length)) enabled.clear();
      const isEnabled = id => !blocked.has(id) && (
        !enabled.size || enabled.has(id) || enabled.has(`${alias}/${id}`) || enabled.has(`${providerId}/${id}`)
      );
      for (const key of keys) enabledByProvider.set(key, isEnabled);

      const rows = codex?.models.values() ?? saved[providerId] ?? getModelsByProviderId(providerId);
      for (const row of rows) {
        const { id, name } = row;
        if (!isEnabled(id)) continue;
        const fullModel = `${provider}/${id}`;
        const c = getCapabilitiesForModel(provider, id);
        const thinkingLevels = row.thinking_levels ?? getThinkingLevels(provider, id);
        models.push({
          provider, model: id, name: name || id,
          fullModel,
          routedModel: `${alias}/${id}`,
          alias: modelAliases[fullModel] || id,
          // Same per-model set /v1/models already publishes, so CLI-tool cards can
          // seed thinking levels instead of guessing them (Pi, opencode).
          ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
          caps: {
            vision: row.isVL ?? row.capabilities?.vision ?? c.vision,
            ...(codex && { audioInput: row.capabilities?.audioInput ?? c.audioInput }),
            search: row.capabilities?.search ?? c.search,
            reasoning: row.isReasoning ?? row.capabilities?.reasoning ?? c.reasoning,
            contextWindow: row.contextLength ?? row.capabilities?.contextWindow ?? c.contextWindow,
            maxOutput: row.maxOutputTokens ?? row.capabilities?.maxOutput ?? c.maxOutput,
          },
        });
      }
    }

    // Custom models ride along; their stored caps override the name heuristic.
    // A custom row whose provider alias routes to an already-listed model is a
    // pure shadow: the real entry wins (and is listed first), but this row would
    // land later with the same routedModel key and the client's last-write-wins
    // map then serves its thinner caps (a pre-registry "add custom model" row
    // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
    // resolve the survivors' provider id, not the UI alias: the capability
    // tables are keyed by provider id, and an alias like `ocg` misses the
    // provider-scoped entries and falls back to the generic patterns.
    const seenFull = new Set(models.map((m) => m.fullModel));
    const seenRouted = new Set(models.map((m) => m.routedModel));
    const customModels = custom.filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      if (!enabledByProvider.get(m.providerAlias)?.(m.id)) return false;
      if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
      return !seenFull.has(`${m.providerAlias}/${m.id}`);
    });
    for (const m of customModels) {
      const fullModel = `${m.providerAlias}/${m.id}`;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      const c = getCapabilitiesForModel(providerId, m.id);
      const thinkingLevels = getThinkingLevels(providerId, m.id);
      models.push({
        provider: m.providerAlias,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        alias: modelAliases[fullModel] || m.id,
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
          ...(m.caps || {}),
        },
      });
    }

    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Check if alias already exists for different model
    const existingModel = Object.entries(modelAliases).find(
      ([key, val]) => val === alias && key !== model
    );

    if (existingModel) {
      return NextResponse.json({ error: "Alias already in use" }, { status: 400 });
    }

    // Update alias
    await setModelAlias(model, alias);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
