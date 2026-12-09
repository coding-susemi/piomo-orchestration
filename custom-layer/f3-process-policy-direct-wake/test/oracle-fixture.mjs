import { hash } from "../capsule.mjs";

export function oracleFixture() {
  const binding = { status: "bound-identity-only", taskId: "fixture-task", sessionId: "fixture-session",
    trialId: "fixture-trial", pid: 123,
    paths: { terminalBase: "D:/owned/terminal", manifest: "D:/owned/terminal/fixture-session.json" } };
  const challenge = { path: "D:/owned/input/CREATE.json", content: "independent payload" };
  const ownership = { pid: 123, birthTimeOriginMs: 100, ownerNonce: "nonce" };
  const event = (kind, source, second, seq, raw) => ({
    kind, source, ns: String(BigInt(second) * 1000000000n), seq, raw,
    clockId: "controller-monotonic", taskId: binding.taskId, sessionId: binding.sessionId, trialId: binding.trialId,
  });
  return {
    fixtureOnly: true, binding, challenge, ownership, observedProcess: { ...ownership },
    sdkCalls: 0, parentRelayCount: 0, clockId: "controller-monotonic", settlementPath: "D:/owned/observer/settlement.json",
    events: [
      event("registration", "native-tool", 0, 1, { toolName: "monitor", isError: false,
        input: { path: challenge.path, event: "create", persistent: false, timeout_ms: 120000 },
        details: { monitor_id: "mon_own", bash_id: "runtime-own" } }),
      event("initial_complete", "native-rpc", 1, 1, { type: "agent_idle" }),
      event("create", "owned-controller", 2, 1, { operation: "wx", path: challenge.path,
        sha256: hash(challenge.content), payloadCreatedAfterInitial: true }),
      event("injection", "native-rpc", 3, 2, { monitorId: "mon_own", path: challenge.path }),
      event("watcher_ended", "native-rpc", 4, 3, { name: "terminal_monitor_ended", data: { id: "runtime-own", reason: "completed" } }),
      event("agent_start", "native-rpc", 5, 4, { type: "agent_start" }),
      event("read_result", "native-tool", 6, 2, { toolName: "read", input: { path: challenge.path }, content: challenge.content }),
      event("state_inspection", "native-tool", 7, 3, {
        results: [{ toolName: "ls", path: binding.paths.terminalBase, content: "own lease only" }],
        state: { liveRegistration: false, ownManifestEntry: false, ownStateFile: false,
          foreignEntries: 0, allowedResidueOnly: true, manifestExists: false, stateDirectoryExists: false,
          lease: { sessionId: binding.sessionId, pid: binding.pid } },
      }),
      event("settlement", "native-tool", 8, 4, { toolName: "write", input: { path: "D:/owned/observer/settlement.json" },
        content: { endedSeq: 3, inspectionSeq: 3 } }),
      event("cleanup", "owned-controller", 9, 2, { pidGone: true, leaseReleased: true, ownedResidueCount: 0, parentEmergencyRecovery: false }),
    ],
  };
}
