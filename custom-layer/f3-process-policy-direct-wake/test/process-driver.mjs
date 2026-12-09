import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import vm from "node:vm";
import { extractAdapter, extractArgv } from "../probe.mjs";
import { extractCG } from "./cg-fixture.mjs";
import { qualification } from "./support.mjs";

export async function processDriver(source, options) {
  const runtime = options.runtime;
  const events = [];
  const packets = [];
  const uiEvents = [];
  const malformed = [];
  const rawStdout = [];
  const rawStderr = [];
  let child;
  let client;
  let captureWait;
  let idleWait;
  let forceCloseTimer;
  const captures = [];
  const uiStart = source.indexOf("function bE(");
  const uiEnd = source.indexOf("function SE(", uiStart);
  const nativeUiReply = vm.runInNewContext(`(${source.slice(uiStart, uiEnd)})`, {}, { timeout: 1000 });
  const globals = {
    console, process, Buffer, setTimeout, clearTimeout, JSON, Promise, Map, Set, Date, Error,
    _H: (text, limit = 4096) => text.slice(-limit),
    Ss: () => ({ ingest: () => false, clear() {} }),
    aH: class extends Error {}, sH: class extends Error {},
    Av() {}, xH: (error) => ["EPIPE", "ERR_STREAM_DESTROYED"].includes(error.code),
    bE: (event) => { uiEvents.push(event); return nativeUiReply(event); },
  };
  const ihStart = source.indexOf("class IH{");
  const ihEnd = source.indexOf("function xH(", ihStart);
  const IH = vm.runInNewContext(`(${source.slice(ihStart, ihEnd)})`, globals, { timeout: 1000 });
  const argv = vm.runInNewContext(`(${extractArgv(source)})`, {
    Zx: basename, Vx: dirname, Kx: readFileSync, Yx: join, wx: (value) => value,
    __f3Args: runtime.policyArgs,
  }, { timeout: 1000 });
  const CG = vm.runInNewContext(`(${extractCG(source)})`, {
    ...globals,
    __f3Prepare: runtime.preparePolicy, __f3Verify: runtime.verifyPolicy, IH,
    PG: () => async () => {}, rH: () => undefined, JI: () => undefined,
    cG: ({ client: connected }) => {
      client = connected;
      connected.onEvent((event) => {
        events.push(event);
        if (event.type === "extension_event" && event.name === "g1.provider_capture") {
          captures.push(event.data);
          captureWait?.accept(event.data);
        }
        if (event.type === "agent_end" && captures.length === 0) {
          captureWait?.reject(new Error(`Agent ended before fake-provider capture: ${JSON.stringify(event)}`));
        }
        if (event.type === "agent_idle") idleWait?.accept();
      });
      return {
        async startInitialPrompt(message) {
          const pending = new Promise((accept, reject) => { captureWait = { accept, reject }; });
          const idle = new Promise((accept, reject) => { idleWait = { accept, reject }; });
          await Promise.all([
            connected.send({ type: "prompt", message }).then((response) => {
              if (!response.success) throw new Error(response.error);
            }),
            pending,
            idle,
          ]);
        },
        exitOutcome: () => undefined,
      };
    },
    RG: async () => { if (child) child.stdin.end(); },
    ZH: class extends Error {},
    yE: class extends Error { constructor(failure) { super(failure.message); this.failure = failure; } },
    DG: /never-match/,
  }, { timeout: 1000 });
  const runner = new CG({
    modelAdmission: async () => {}, onWarning() {},
    onMalformedLine: (line, error) => malformed.push({ line, error: String(error) }),
    buildSpawn: (spec) => ({
      command: process.execPath,
      args: [join(qualification.paths.S, "dist/rpc-entry.js"), ...argv(spec)],
      cwd: options.root,
      env: runtime.policyEnvironment(spec, {
        ...process.env, ...spec.memberEnv,
        G1_RPC_TEST_CASE: options.scenario ?? "happy",
        G1_BLOCK_NETWORK: "1",
        SENPI_CODING_AGENT_DIR: join(options.root, "private-agent"),
        SENPI_CODING_AGENT_SESSION_DIR: join(spec.state_dir, "sessions", spec.task_id),
        SENPI_RPC_CLIENT_CAPABILITIES: "extension_events",
      }),
    }),
    spawnChild: (spec) => {
      packets.push({ command: spec.command, args: spec.args, cwd: spec.cwd });
      child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      child.stdout.on("data", (data) => rawStdout.push(String(data)));
      child.stderr.on("data", (data) => rawStderr.push(String(data)));
      forceCloseTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, 60000);
      child.once("close", (code, signal) => {
        clearTimeout(forceCloseTimer);
        captureWait?.reject(new Error(`Owned RPC child closed: ${code}/${signal}`));
        idleWait?.reject(new Error(`Owned RPC child closed: ${code}/${signal}`));
      });
      return child;
    },
  });
  const adapter = vm.runInNewContext(`({${extractAdapter(source)}}).start`, {
    e: { start: (spec) => runner.start(spec) }, nX: dirname,
    JW: (model) => `${model.provider}/${model.model_id}`, rV: (value) => value,
  }, { timeout: 1000 });
  return {
    async start(spec) { return adapter(spec); },
    get client() { return client; }, captures, events, packets, uiEvents, malformed,
    get rawStdout() { return rawStdout.join(""); },
    get rawStderr() { return rawStderr.join(""); },
    get child() { return child; },
    async close() {
      if (!child) return { closed: true, spawned: false };
      if (child.exitCode === null && child.signalCode === null) child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((accept) => child.once("close", accept));
      }
      client?.detach();
      clearTimeout(forceCloseTimer);
      return { pid: child.pid, exitCode: child.exitCode, signal: child.signalCode, closed: true };
    },
  };
}
