import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discover, functionText, MARKER } from "./patch.mjs";

// Execute the actual SDK/bundle generator body with a captured transport.
// Projection helpers are identity fixtures: their production behavior is not
// changed by this delta and is covered by the separate live formal-path check.
export async function capture(source, sdk, provider, id, tools) {
  let captured;
  const identity = value => value;
  const dependencies = {
    convertToLlm: identity, normalizeSummarizationTurnOrder: identity,
    repairOrphanedToolResults: identity, repairOrphanedToolResults2: identity,
    sanitizeAnthropicPayload: identity, sanitizeAnthropicToolPairs: identity,
    DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS: 1000,
    summarizationMaxDurationMs: () => 1000, estimateSummaryRequestTokens: () => 1,
    consumeStreamWithIdleTimeout: async (_stream, options) => options.settle(),
    summarizationStream: (context, model, request, options) => {
      captured = { context, model, request, options };
      return { result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "checkpoint" }] }) };
    }
  };
  const body = functionText(source, "generateSummaryMessage");
  for (const alias of body.match(/\b(?:repairOrphanedToolResults|sanitizeAnthropicToolPairs|convertToLlm|normalizeSummarizationTurnOrder)\d*\b/g) ?? []) {
    dependencies[alias] = identity;
  }
  const helpers = ["summaryMaxTokens", "summarizationReasoningOptions", "compactionSessionId"]
    .map(name => functionText(sdk, name)).join("\n");
  const generate = new Function(...Object.keys(dependencies),
    `const SUMMARY_TOKEN_HEADROOM=32768; const SUMMARY_CONTEXT_WINDOW_RESERVE_RATIO=0.5;
     ${helpers}
     return (${body});`)(...Object.values(dependencies));
  const messages = [
    { role: "user", content: [{ type: "text", text: "task" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "fixture", arguments: {} }], timestamp: 2 },
    { role: "toolResult", toolCallId: "call-1", toolName: "fixture", content: [{ type: "text", text: "unchanged result" }], timestamp: 3 }
  ];
  await generate({
    messages, maxDurationMs: 1000, signal: new AbortController().signal,
    prompt: { user: "summary request", system: "summary system" }, auth: { headers: {}, extraBody: { fixture: true } },
    snapshot: { model: { provider, id, api: "openai-completions", reasoning: true, maxTokens: 32768 },
      contextWindow: 500000, tools, systemPrompt: "existing system", systemPromptStablePrefix: "prefix" },
    context: {
      cwd: "C:/fixture", sessionManager: { getSessionId: () => "fixture-session" },
      prepareProviderRequest: async input => ({
        messages: input, transformHeaders: async headers => headers, transformPayload: async payload => payload
      })
    },
    forbidToolCalls: true
  });
  assert.deepEqual(captured.request.messages.slice(0, -1), messages);
  assert.equal(captured.request.systemPrompt, "existing system");
  assert.equal(captured.request.systemPromptStablePrefix, "prefix");
  assert.equal(captured.options.reasoningEffort, "low");
  assert.equal(captured.options.maxTokens, 32768);
  assert.equal(captured.options.toolChoice, "none");
  assert.deepEqual(captured.options.extraBody, { fixture: true });
  return captured;
}

// A changed SDK helper signature must surface as a probe error, never as an
// unsettled top-level await: Node exits 13 and writes no verdict in that case.
const bounded = (promise, ms = 15_000) => {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`PROBE_TIMEOUT_${ms}MS`)), ms);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
};

export async function probeFiles(files) {
  const sdk = files.find(f => f.flavor === "core").source;
  const tools = Array.from({ length: 29 }, (_, i) => ({
    name: `fixture_${i}`, description: "fixture", parameters: { type: "object", properties: {} }
  }));
  const results = [];
  for (const file of files) {
    try {
      const selected = await bounded(capture(file.source, sdk, "antigravity-ocx", "google-antigravity/gemini-4-hydrogen", tools));
      let otherModelsPreserved = true;
      for (const [provider, id] of [
        ["antigravity-ocx", "google-antigravity/gemini-4-argon"],
        ["other-provider", "google-antigravity/gemini-4-hydrogen"],
        ["anthropic-subscription", "claude"],
        ["opencode-go", "fixture"]
      ]) {
        const other = await bounded(capture(file.source, sdk, provider, id, tools));
        otherModelsPreserved &&= JSON.stringify(other.request.tools) === JSON.stringify(tools);
      }
      const empty = await bounded(capture(file.source, sdk, "antigravity-ocx", "google-antigravity/gemini-4-hydrogen", []));
      results.push({ path: file.rel, selectedToolsAbsent: !("tools" in selected.request),
        otherModelsPreserved, emptyToolsAbsent: !("tools" in empty.request), nativeReplayPreserved: true });
    } catch (error) {
      results.push({ path: file.rel, error: error.name });
    }
  }
  const passed = results.every(r => r.selectedToolsAbsent && r.otherModelsPreserved && r.emptyToolsAbsent && r.nativeReplayPreserved);
  return { passed, state: passed ? files.some(f => f.source.includes(MARKER)) ? "managed-fixed" : "upstream-fixed" : "defect-present-or-needs-review", results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--senpi-root");
  if (index < 0 || !process.argv[index + 1]) throw new Error("--senpi-root required");
  let files = await discover(resolve(process.argv[index + 1]));
  if (process.argv.includes("--from-backups")) {
    files = await Promise.all(files.map(async f => ({
      ...f, source: await readFile(f.path + ".bak-hydrogen-summary-tools", "utf8")
    })));
  }
  const report = await probeFiles(files);
  console.log("PROBE " + JSON.stringify({
    ...report, verdict: report.passed ? "defect-absent" : "defect-present-or-needs-review"
  }));
  process.exitCode = process.argv.includes("--strict") && !report.passed ? 1 : 0;
}
