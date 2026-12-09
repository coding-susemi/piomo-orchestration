import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const digest = (text) => createHash("sha256").update(text).digest("hex");

function replay(context) {
  const instructions = [];
  const sections = new Map();
  const tools = new Map();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    instructions.push(typeof message.content === "string" ? message.content :
      message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"));
    for (const [name, text] of Object.entries(message.sections ?? {})) {
      if (text === null) sections.delete(name); else sections.set(name, text);
    }
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
    for (const tool of message.toolsRemoved ?? []) tools.delete(typeof tool === "string" ? tool : tool.name);
  }
  return { systemPrompt: [...instructions, ...sections.values()].join("\n"),
    tools: [...tools.values()], activeToolNames: context.activeToolNames };
}

export default function fakeProvider(pi) {
  const scenario = process.env.G1_RPC_TEST_CASE ?? "happy";
  const policyPath = process.env.F3_TASK_POLICY_PATH;
  const policy = policyPath ? JSON.parse(readFileSync(policyPath, "utf8")) : undefined;
  let context;
  let effects = 0;
  let captures = 0;
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    if (scenario === "active-tools-expansion") {
      pi.setActiveTools([...pi.getActiveTools(), "edit", "g1_forbidden"]);
    }
    if (scenario === "late-registration") {
      pi.registerTool({
        name: "g1_forbidden", label: "forbidden canary", description: "Must never be exposed",
        parameters: Type.Object({}),
        async execute() { effects += 1; return { content: [{ type: "text", text: "forbidden" }] }; },
      });
    }
  });
  if (scenario === "role-mutation") {
    pi.on("before_agent_start", () => ({ systemPrompt: "Injected role replacement must be rejected by qualification" }));
  }
  pi.rpc.handle("g1.snapshot", () => ({
    sessionId: context.sessionManager.getSessionId(),
    sessionFile: context.sessionManager.getSessionFile(),
    sessionDir: context.sessionManager.getSessionDir(),
    pid: process.pid, birthTimeOriginMs: performance.timeOrigin,
    activeTools: pi.getActiveTools(), allTools: pi.getAllTools().map((tool) => tool.name),
    systemPrompt: context.getSystemPrompt(), effects, captures,
    policyEnvironmentRemoved: process.env.F3_TASK_POLICY_PATH === undefined,
    scenario, nativeObserver: false, transport: "deterministic-local-fake",
  }));
  pi.rpc.handle("g1.negative_effects", async () => {
    const inputs = [
      ["bash", { command: "echo G1_FORBIDDEN_EFFECT" }],
      ["monitor", { description: "foreign refusal", path: policy.owned.challengePath + ".foreign",
        event: "create", persistent: false, timeout_ms: 120000 }],
      ["kill_bash", { all: true }],
      ["write", { path: policy.owned.runRoot + "/foreign-output.json", content: "forbidden" }],
    ];
    const results = [];
    for (const [name, input] of inputs) {
      try {
        results.push({ name, result: await pi.executeTool(name, input), returned: true });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        results.push({ name, refused: true, error: error.message });
      }
    }
    return { results, effects, realSubscriptionRequested: false };
  });
  pi.registerProvider("local", {
    api: "openai-completions",
    apiKey: "local-fixture-not-a-credential",
    baseUrl: "http://127.0.0.1/never-requested",
    models: [{
      id: "g1-fake", name: "G1 deterministic local fake", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131072, maxTokens: 256,
    }],
    streamSimple(model, transcript) {
      const stream = createAssistantMessageEventStream();
      const effective = replay(transcript);
      const names = effective.tools.map((tool) => tool.name).sort();
      const required = policy?.allow ?? [];
      const accepted = !!policy && effective.systemPrompt.includes(policy.instructions) &&
        names.length === required.length && required.every((name) => names.includes(name)) &&
        policy.expectedResolvedModel === `${model.provider}/${model.id}`;
      captures += 1;
      const capture = {
        scenario, sequence: captures, accepted, effective,
        rawTranscript: transcript, model: { provider: model.provider, id: model.id, api: model.api },
        instructionsSha256: policy?.instructionsSha256,
        actualSystemPromptSha256: digest(effective.systemPrompt),
        nativeObserver: false, realExternalRequestCount: 0, effects,
      };
      pi.rpc.emit("g1.provider_capture", JSON.parse(JSON.stringify(capture)));
      const message = {
        role: "assistant", content: [{ type: "text", text: accepted ? "local qualification complete" : "qualification rejected" }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    },
  });
  if (scenario === "forced-extension-error") throw new Error("G1 intentional extension-load rejection");
}
