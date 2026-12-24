import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export function offlineStream(
  model,
  { messages },
  toolName = "read_probe",
  args = {},
) {
  const stream = createAssistantMessageEventStream();
  const tool = messages.find((m) => m.role === "toolResult");
  const message = {
    role: "assistant",
    api: model.api,
    model: model.id,
    provider: model.provider,
    timestamp: Date.now(),
    stopReason: tool ? "stop" : "toolUse",
    content: tool
      ? tool.content
      : [
          {
            type: "toolCall",
            name: typeof toolName === "string" ? toolName : "read_probe",
            id: "probe1",
            arguments: args,
          },
        ],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  stream.push({ type: "done", reason: message.stopReason, message });
  return stream;
}
