// GitHub Copilot embeddings — api.githubcopilot.com/embeddings with the short-lived Copilot token.
// The GitHub Models inference API (models.github.ai) was retired on 2026-07-30.
import createOpenAIEmbeddingAdapter from "./openai.js";
import { COPILOT_CLIENT_HEADERS } from "../../providers/registry/github.js";

const baseAdapter = createOpenAIEmbeddingAdapter("github");

export default {
  ...baseAdapter,
  buildHeaders: (creds) => ({
    "Content-Type": "application/json",
    "Authorization": `Bearer ${creds.copilotToken || creds.providerSpecificData?.copilotToken || creds.accessToken}`,
    ...COPILOT_CLIENT_HEADERS,
  }),
};
