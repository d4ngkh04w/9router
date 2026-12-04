export default {
  id: "ccode",
  alias: "ccode",
  aliases: ["ccodepro"],
  category: "apikey",
  authType: "apikey",
  display: {
    name: "CCode",
    icon: "code",
    color: "#7B6CF6",
    textIcon: "CC",
    website: "https://ccode.si",
    notice: { apiKeyUrl: "https://ccode.si" },
  },
  transport: {
    baseUrl: "https://api.ccode.si/v1/chat/completions",
    validateUrl: "https://api.ccode.si/v1/models",
    headers: { "User-Agent": "Bun/1.4.2" },
    usage: { url: "https://api.ccode.si/v1/limits" },
  },
  models: [
    { id: "deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Flash Free" },
  ],
  passthroughModels: true,
  features: { usage: true, usageApikey: true },
};
