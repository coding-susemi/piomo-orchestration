import { hash, PolicyError } from "./capsule.mjs";
import { sameProcess } from "./identity.mjs";

const NS = 1000000000n;
const kinds = Object.freeze({
  registration: "native-tool", initial_complete: "native-rpc", create: "owned-controller",
  injection: "native-rpc", watcher_ended: "native-rpc", agent_start: "native-rpc",
  read_result: "native-tool", state_inspection: "native-tool", settlement: "native-tool",
  cleanup: "owned-controller", cancel: "native-tool",
});

export function judgeRun(input) {
  try {
    return inspectRun(input);
  } catch (error) {
    return { verdict: "FAIL", reason: error instanceof Error ? error.message : "Unknown malformed evidence", selfSettlement: false };
  }
}

function inspectRun(input) {
  const { events, binding, challenge } = input;
  if (!Array.isArray(events) || !binding || !challenge) throw new PolicyError("input", "Missing raw evidence");
  sameProcess(input.ownership, input.observedProcess);
  if (binding.status !== "bound-identity-only" || input.sdkCalls !== 0 || input.parentRelayCount !== 0) {
    throw new PolicyError("scope", "Unbound identity, SDK or parent relay");
  }
  const sequence = new Map();
  const byKind = new Map();
  for (const event of events) {
    if (!Object.hasOwn(kinds, event.kind) || event.source !== kinds[event.kind] ||
        !/^\d+$/.test(event.ns) || !Number.isSafeInteger(event.seq) ||
        !event.raw || typeof event.raw !== "object") {
      throw new PolicyError("raw", "Unknown, self-reported or malformed event");
    }
    if (event.clockId !== input.clockId || !input.clockId) throw new PolicyError("clock", "Multiple clocks cannot be subtracted");
    const key = `${event.source}:${event.sessionId ?? "controller"}`;
    if (event.seq <= (sequence.get(key) ?? -1)) throw new PolicyError("sequence", "Raw source sequence regressed");
    sequence.set(key, event.seq);
    if (event.source.startsWith("native") &&
        (event.taskId !== binding.taskId || event.sessionId !== binding.sessionId || event.trialId !== binding.trialId)) {
      throw new PolicyError("identity", "Native event belongs to another task/session/trial");
    }
    if (byKind.has(event.kind)) throw new PolicyError("duplicate", `Duplicate ${event.kind}`);
    byKind.set(event.kind, event);
  }
  const requireEvent = (kind) => {
    const event = byKind.get(kind);
    if (!event) throw new PolicyError("missing", `Missing ${kind}`);
    return event;
  };
  const registered = requireEvent("registration");
  const initial = requireEvent("initial_complete");
  const create = requireEvent("create");
  const inject = requireEvent("injection");
  const ended = requireEvent("watcher_ended");
  const resumed = requireEvent("agent_start");
  const read = requireEvent("read_result");
  const inspection = requireEvent("state_inspection");
  const settlement = requireEvent("settlement");
  const cleanup = requireEvent("cleanup");
  const t0 = BigInt(create.ns);
  const time = (event) => BigInt(event.ns);
  const monitorId = registered.raw.details?.monitor_id;
  const runtimeId = registered.raw.details?.bash_id;
  if (!monitorId?.startsWith("mon_") || !runtimeId || registered.raw.isError ||
      registered.raw.toolName !== "monitor" || registered.raw.input?.path !== challenge.path ||
      registered.raw.input.event !== "create" || registered.raw.input.persistent !== false ||
      registered.raw.input.timeout_ms !== 120000) {
    throw new PolicyError("registration", "No exact own native registration result");
  }
  if (!(time(registered) <= time(initial) && time(initial) < t0 &&
      t0 <= time(inject) && time(inject) <= time(ended) &&
      time(initial) < time(resumed) && time(inject) <= time(resumed) &&
      time(resumed) <= time(read) && time(read) <= time(inspection) &&
      time(ended) <= time(inspection) && time(inspection) <= time(settlement) &&
      time(settlement) <= time(cleanup))) {
    throw new PolicyError("order", "Native causal partial order is incomplete");
  }
  for (const [event, seconds] of [[inject, 10], [resumed, 30], [read, 45], [settlement, 60], [cleanup, 120]]) {
    if (time(event) - t0 > BigInt(seconds) * NS) throw new PolicyError("deadline", `${event.kind} exceeds ${seconds}s`);
  }
  if (create.raw.operation !== "wx" || create.raw.payloadCreatedAfterInitial !== true ||
      create.raw.sha256 !== hash(challenge.content) || create.raw.path !== challenge.path) {
    throw new PolicyError("writer", "Challenge was relayed, stale or not exclusively written");
  }
  if (inject.raw.monitorId !== monitorId || inject.raw.path !== challenge.path ||
      ended.raw.name !== "terminal_monitor_ended" ||
      ![runtimeId, monitorId].includes(ended.raw.data?.id) ||
      ended.raw.data?.reason !== "completed") {
    throw new PolicyError("ended", "No own native automatic termination");
  }
  if (read.raw.toolName !== "read" || read.raw.isError || read.raw.input?.path !== challenge.path ||
      hash(read.raw.content) !== hash(challenge.content)) {
    throw new PolicyError("read", "No exact direct native read content");
  }
  const checks = inspection.raw.results;
  if (!Array.isArray(checks) || checks.some((result) => result.isError) ||
      !checks.some((result) => result.toolName === "ls" && result.path === binding.paths.terminalBase)) {
    throw new PolicyError("inspection", "Same observer native state listing is missing");
  }
  const state = inspection.raw.state;
  if (!state || state.liveRegistration || state.ownManifestEntry || state.ownStateFile ||
      state.foreignEntries !== 0 || !state.allowedResidueOnly ||
      (state.lease && (state.lease.sessionId !== binding.sessionId || state.lease.pid !== binding.pid))) {
    throw new PolicyError("residue", "Live, foreign, unknown or disallowed residue");
  }
  if (state.manifestExists && !checks.some((result) => result.toolName === "read" && result.path === binding.paths.manifest)) {
    throw new PolicyError("manifest", "Existing manifest lacks a native read");
  }
  if (state.stateDirectoryExists && !checks.some((result) => result.toolName === "ls" &&
      result.path === `${binding.paths.terminalBase}/state`)) {
    throw new PolicyError("state", "Existing state directory lacks a native listing");
  }
  if (settlement.raw.toolName !== "write" || settlement.raw.isError ||
      settlement.raw.input?.path !== input.settlementPath ||
      settlement.raw.content?.endedSeq !== ended.seq || settlement.raw.content?.inspectionSeq !== inspection.seq) {
    throw new PolicyError("settlement", "Same observer has not recorded its native evidence references");
  }
  if (byKind.has("cancel")) throw new PolicyError("ended-kill", "Normal auto-ended path requires no kill");
  if (!cleanup.raw.pidGone || !cleanup.raw.leaseReleased || cleanup.raw.ownedResidueCount !== 0 ||
      cleanup.raw.parentEmergencyRecovery) {
    throw new PolicyError("cleanup", "Parent emergency recovery or remaining owned resources is not self settlement");
  }
  return { verdict: "PASS", selfSettlement: true, automaticTermination: true,
    sameObserverConfirmed: true, endedWatchKillRequired: false,
    source: input.fixtureOnly ? "fixture-only" : "supplied-native-capture", liveTrialExecutedByOracle: false };
}

export function judgeCancellation(input) {
  try {
    sameProcess(input.ownership, input.observedProcess);
    if (input.phase !== "LIVE" || input.request.all === true ||
        ![input.monitorId, input.runtimeId].includes(input.request.bash_id) ||
        !input.nativeResult || input.nativeResult.isError ||
        input.nativeEndedId !== input.runtimeId || input.ownedResidueCount !== 0) {
      throw new PolicyError("cancel", "Live own-watch cancellation evidence is incomplete");
    }
    return { verdict: "PASS", kind: "failure-cancellation-only", directWakePassed: false };
  } catch (error) {
    return { verdict: "FAIL", reason: error instanceof Error ? error.message : "Unknown cancellation evidence" };
  }
}
