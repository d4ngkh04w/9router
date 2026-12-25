import { expect, it, vi } from "vitest";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const model = "deepseek/deepseek-v4.1-flash-1214-free";

it.each([true, false])("escapes NUL in TokenRouter prompt text on the wire (stream=%s)", async (stream) => {
  const executor = new DefaultExecutor("tokenrouter");
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } };
  const call = { id: "c1", type: "function", function: { name: "read", arguments: JSON.stringify({ key: "a\0b" }) } };
  const body = {
    model, stream,
    messages: [
      { role: "system", content: "skill\0example" },
      { role: "user", content: [{ type: "text", text: "a\0b\0\n\\0\\u0000" }, image] },
      { role: "assistant", content: null, reasoning_content: "a\0b", tool_calls: [call] },
      { role: "tool", tool_call_id: "c1", content: "result\0" },
    ],
    tools: [{ type: "function", function: { name: "read", description: "read\0file", parameters: { type: "object" } } }],
  };
  const original = structuredClone(body);
  proxyAwareFetch.mockResolvedValueOnce(new Response("OK"));
  await executor.execute({ model, body, stream, credentials: { apiKey: "test" } });
  const sent = JSON.parse(proxyAwareFetch.mock.lastCall[1].body);
  expect(sent.messages).toEqual([
    { role: "system", content: "skill\\0example" },
    { role: "user", content: [{ type: "text", text: "a\\0b\\0\n\\0\\u0000" }, image] },
    { role: "assistant", content: null, reasoning_content: "a\\0b", tool_calls: [call] },
    { role: "tool", tool_call_id: "c1", content: "result\\0" },
  ]);
  expect(sent.tools[0].function.description).toBe("read\\0file");
  expect(body).toEqual(original);
});

it("leaves other providers' prompts alone", () => {
  expect(Object.keys(PROVIDERS).filter(id => PROVIDERS[id].quirks?.escapePromptNuls)).toEqual(["tokenrouter"]);
  const body = { messages: [{ role: "user", content: "a\0b" }] };
  const other = new DefaultExecutor("openrouter").transformRequest(model, body, false, {});
  expect(other.messages[0].content).toBe("a\0b");
});
