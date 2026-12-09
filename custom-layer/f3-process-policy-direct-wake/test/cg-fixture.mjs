import vm from "node:vm";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import observerPolicy from "../observer-policy.mjs";
import * as policyRuntime from "../policy.mjs";
import { qualification } from "./support.mjs";

export async function bindPolicy(capsule, change = {}) {
  const { SessionManager } = await import(pathToFileURL(join(qualification.paths.S, "dist/core/session-manager.js")).href);
  await mkdir(capsule.policy.owned.sessionDir, { recursive: true });
  const sessionManager = SessionManager.create(capsule.policy.owned.runRoot, capsule.policy.owned.sessionDir);
  const handlers = new Map();
  const requests = new Map();
  const events = new Map();
  const ctx = {
    model: { provider: "local", id: "g1-fake" }, sessionManager,
    getSystemPrompt: () => `Native context fixture\n${capsule.roleText}`,
    ...change.context,
  };
  const api = {
    on(name, handler) { handlers.set(name, handler); },
    rpc: { handle(name, handler) { requests.set(name, handler); } },
    events: {
      on(name, handler) { events.set(name, handler); return () => events.delete(name); },
    },
    getAllTools: () => capsule.policy.allow.map((name) => ({ name })),
    getActiveTools: () => [...capsule.policy.allow],
    ...change.api,
  };
  process.env.F3_TASK_POLICY_PATH = capsule.policyPath;
  await observerPolicy(api);
  await handlers.get("session_start")({ type: "session_start" }, ctx);
  return { handlers, requests, events, ctx, api };
}

export function extractCG(source) {
  const start = source.indexOf("class CG{");
  const end = source.indexOf("var NG=", start);
  if (start < 0 || end < 0) throw new Error("Qualified CG boundary is missing");
  return source.slice(start, end);
}

export function cgFixture(source, options = {}) {
  const delivered = [];
  let binding;
  let childClosed = false;
  class TestRunnerError extends Error {
    constructor(failure) { super(failure.message); this.failure = failure; }
  }
  class RpcClient {
    constructor({ child }) {
      this.child = child;
    }
    async send(request) {
      binding ??= await bindPolicy(this.child.spec.f3Policy, options.binding);
      if (request.type === "get_state") {
        return { success: true, data: { sessionId: binding.ctx.sessionManager.getSessionId() } };
      }
      if (options.absent) return { success: false, error: "Unknown extension_request" };
      if (options.timeout) return new Promise(() => {});
      const result = await binding.requests.get("omo.task_policy")(request.data);
      return { success: true, data: options.receipt ? options.receipt(result) : result };
    }
  }
  const CG = vm.runInNewContext(`(${extractCG(source)})`, {
    __f3Prepare: policyRuntime.preparePolicy,
    __f3Verify: policyRuntime.verifyPolicy,
    IH: RpcClient, PG: () => async () => {}, rH: () => undefined,
    cG: ({ client }) => ({
      async startInitialPrompt(text) { delivered.push({ command: "prompt", text, receiver: client.child.spec.task_id }); },
      exitOutcome: () => undefined,
    }),
    RG: async () => { childClosed = true; },
    ZH: class extends Error {}, yE: TestRunnerError,
    Av() {}, JI: () => undefined, DG: /never-match/,
    Symbol, Set, Promise, Date, Error, Object,
  }, { timeout: 1000 });
  const runner = new CG({
    modelAdmission: async () => {}, onWarning() {},
    buildSpawn: (spec) => ({ spec, env: policyRuntime.policyEnvironment(spec, {}) }),
    spawnChild: (descriptor) => descriptor,
  });
  return {
    runner, delivered,
    get binding() { return binding; },
    get childClosed() { return childClosed; },
  };
}
