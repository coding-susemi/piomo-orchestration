// allow: SIZE_OK - one convergence engine: evaluation, ledger transitions and round-progress decisions must agree on the same key grammar.
import { createHash } from "node:crypto";
import { extractMarkdownBlockerItems } from "./receipt.mjs";

export const REQUIREMENTS = new Set(["IS-1", "IS-2", "IS-3", "IS-4", "IS-5"]);
export const PREDICATES = new Set([
  "gateway-access-order",
  "resume-order",
  "manual-recovery",
  "receipt-binding",
  "budget-bound",
  "auto-progress",
  "handoff-freshness",
]);
export const BOUNDARIES = new Set(["gateway", "manual-recovery", "budget", "receipt", "handoff", "probe"]);
export const FAILURE_CLASSES = new Set(["contradiction", "regression", "missing-evidence"]);

export function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function makeCauseKey({ requirementId, predicateId, boundaryId, failureClass }) {
  if (!REQUIREMENTS.has(requirementId)) throw new Error("OUT_OF_SCOPE_REQUIREMENT");
  if (!PREDICATES.has(predicateId)) throw new Error("UNKNOWN_PREDICATE");
  if (!BOUNDARIES.has(boundaryId)) throw new Error("UNKNOWN_BOUNDARY");
  if (!FAILURE_CLASSES.has(failureClass)) throw new Error("UNKNOWN_FAILURE_CLASS");
  return [requirementId, predicateId, boundaryId, failureClass].join("|");
}

function spanText(rawResponse, span) {
  if (!Array.isArray(span) || span.length !== 2) return null;
  const [start, end] = span;
  const bytes = Buffer.from(rawResponse, "utf8");
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > bytes.length) {
    return null;
  }
  const slice = bytes.subarray(start, end);
  const text = slice.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(slice)) return null;
  return text;
}

function verifyEvidence(snapshot, refs) {
  if (!Array.isArray(refs) || refs.length === 0) return false;
  const lines = snapshot.text.split("\n");
  for (const ref of refs) {
    if (!Number.isInteger(ref.startLine) || !Number.isInteger(ref.endLine)) return false;
    if (ref.startLine < 1 || ref.endLine < ref.startLine || ref.endLine > lines.length) return false;
    const segment = lines.slice(ref.startLine - 1, ref.endLine).join("\n");
    if (sha256Bytes(Buffer.from(segment, "utf8")) !== ref.sha256) return false;
  }
  return true;
}

const DISPLAY = {
  "actual-blocker": "실제 차단",
  duplicate: "중복",
  "out-of-scope": "범위 밖",
  "evidence-unconfirmed": "근거 미확인",
};

function result(finding, classification, reason, extra = {}) {
  return {
    ...finding,
    classification,
    display: DISPLAY[classification],
    reason,
    ...extra,
  };
}

export function normalizeMarkdownBlocker(itemText) {
  const raw = String(itemText ?? "").normalize("NFKC");
  const stripped = raw
    .replace(/^\s*(?:\d+[.)]|[-*•])\s+/u, "")
    .replace(/\*\*/gu, "")
    .replace(/__/gu, "")
    .replace(/`/gu, "")
    .replace(/~~/gu, "")
    .replace(/[\u2013\u2014]/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/[.。]+$/u, "")
    .trim()
    .toLowerCase();
  return stripped;
}

export function markdownBlockerKey(itemText, displayMap = null) {
  const raw = String(itemText ?? "").normalize("NFKC");
  const withoutListMarker = raw.replace(/^\s*(?:\d+[.)]|[-*•])\s+/u, "");
  const id = /^\[B(\d+)\]/iu.exec(withoutListMarker.trim());
  if (id) {
    const index = Number(id[1]);
    const mapped = displayMap && typeof displayMap === "object" && !Array.isArray(displayMap)
      ? displayMap[`B${index}`]
      : null;
    if (typeof mapped === "string" && mapped.length > 0) return mapped;
    return `md:id:${index}`;
  }
  const normalized = normalizeMarkdownBlocker(raw);
  if (!normalized) return null;
  const head = normalized.split(/\s+-\s+|\s*[:：]\s*/u, 1)[0] ?? normalized;
  const slug = head
    .replace(/[^a-z0-9가-힣._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32) || "item";
  const digest = sha256Bytes(Buffer.from(normalized, "utf8")).slice(0, 24);
  return `md:${slug}/${digest}`;
}

function normalizeSpaces(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim();
}

function isLeadFinding(finding) {
  return finding?.submittedBy === "lead" || finding?.source === "lead-submission";
}

function stripSeverityLabel(item) {
  return String(item ?? "")
    .replace(/^\[(?:blocker|major|minor)\]\s*/iu, "")
    .replace(/^(?:blocker|major|minor)\s*[:\-]\s*/iu, "")
    .trim();
}

function markdownItemsFromResponse(rawResponse) {
  const raw = typeof rawResponse === "string" ? rawResponse : "";
  if (!raw.trim()) return [];
  const items = [];
  for (const item of extractMarkdownBlockerItems(raw)) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    // A labeled non-blocker note is never a blocker, even when the early-return
    // bullet parser would otherwise stop scanning the numbered blocker list.
    if (/^\[(?:minor|major)\]/iu.test(trimmed) || /^(?:minor|major)\s*[:\-]/iu.test(trimmed)) continue;
    items.push(trimmed);
  }
  return items;
}

/**
 * The reviewer owns the blocker key.  This module never parses the plan text or
 * compares words; it first reads the structured finding fields the
 * reviewer/writer submitted.  When no structured keys exist, it derives
 * deterministic item signature keys (`md:<target/sha>`) from parsed Markdown
 * blocker items in the reviewer response (or legacy raw-note ledger entries).
 */
export function findingKeys(findings, displayMap = null) {
  const list = Array.isArray(findings) ? findings : [];
  const keys = [];
  const add = (key) => {
    if (key && !keys.includes(key)) keys.push(key);
  };
  for (const finding of list) {
    if (!finding || typeof finding !== "object" || isLeadFinding(finding)) continue;
    if (finding.severity && String(finding.severity).toLowerCase() !== "blocker") continue;
    let key = typeof finding.causeKey === "string" ? finding.causeKey : null;
    if (!key) {
      try {
        key = makeCauseKey(finding);
      } catch {
        key = null;
      }
    }
    add(key);
  }
  for (const finding of list) {
    if (!finding || typeof finding !== "object" || isLeadFinding(finding)) continue;
    if (finding.severity && String(finding.severity).toLowerCase() !== "blocker") continue;
    const note = typeof finding.note === "string" ? finding.note : "";
    if (!note.trim()) continue;
    if (finding.markdownItem === true) {
      add(markdownBlockerKey(note, displayMap));
      continue;
    }
    for (const item of extractMarkdownBlockerItems(note)) add(markdownBlockerKey(item, displayMap));
  }
  return keys;
}

function verifiedFindings(findings) {
  return (Array.isArray(findings) ? findings : []).filter((finding) => !finding?.classification
    || finding.classification === "actual-blocker"
    || finding.classification === "duplicate");
}

/**
 * Blocker keys verified in a bound reviewer receipt.  Structured findings are
 * read by their fields; markdown items are read from the raw response as well,
 * so a `- [minor]` bullet cannot hide the numbered blocker list behind
 * parseFindings' early return.
 */
export function responseBlockerKeys(receipt) {
  const displayMap = receipt?.resolvedDisplayMap && typeof receipt.resolvedDisplayMap === "object"
    ? receipt.resolvedDisplayMap
    : null;
  const keys = findingKeys(verifiedFindings(receipt?.findings), displayMap);
  const raw = typeof receipt?.rawResponseUtf8 === "string" ? receipt.rawResponseUtf8 : "";
  const rejected = receipt?.verdict === "REJECT" || receipt?.status === "CHANGES_REQUESTED";
  if (!raw || !rejected) return keys;
  for (const item of markdownItemsFromResponse(raw)) {
    const key = markdownBlockerKey(stripSeverityLabel(item), displayMap);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Explicit resolution evidence (`Resolved: [B<n>]` or caller-mapped keys). */
export function resolvedKeysOf(receipt) {
  const resolved = [];
  const add = (value) => {
    if (typeof value === "string" && value && !resolved.includes(value)) resolved.push(value);
  };
  const displayMap = receipt?.resolvedDisplayMap && typeof receipt.resolvedDisplayMap === "object"
    ? receipt.resolvedDisplayMap
    : receipt?.displayKeys && typeof receipt.displayKeys === "object"
      ? receipt.displayKeys
      : null;
  if (Array.isArray(receipt?.resolvedKeys)) receipt.resolvedKeys.forEach(add);
  for (const finding of Array.isArray(receipt?.findings) ? receipt.findings : []) {
    if (Array.isArray(finding?.resolvedKeys)) finding.resolvedKeys.forEach(add);
    if (typeof finding?.resolvedKey === "string") add(finding.resolvedKey);
    if (finding?.resolved === true) {
      if (typeof finding.causeKey === "string") add(finding.causeKey);
      if (finding.markdownItem === true) add(markdownBlockerKey(finding.note, displayMap));
    }
  }
  const raw = typeof receipt?.rawResponseUtf8 === "string" ? receipt.rawResponseUtf8 : "";
  for (const match of raw.matchAll(/Resolved\s*:\s*\[B(\d+)\]/giu)) {
    const id = Number(match[1]);
    // A stable markdown id is self-mapping.  A structured key is only resolved
    // through an explicit legacy display map, never by its position in an
    // unrelated open-key list (`Resolved: [B1]` can never close B7).
    add(`md:id:${id}`);
    if (displayMap) {
      const mapped = displayMap[`B${id}`] ?? displayMap[String(id)];
      if (typeof mapped === "string") add(mapped);
    }
  }
  return resolved;
}

function reviewerFindings(receipt, findings) {
  const merged = [];
  const addAll = (list) => {
    for (const finding of Array.isArray(list) ? list : []) {
      if (finding && typeof finding === "object" && !isLeadFinding(finding)) merged.push(finding);
    }
  };
  addAll(findings);
  addAll(receipt?.findings);
  for (const item of markdownItemsFromResponse(receipt?.rawResponseUtf8)) {
    const note = stripSeverityLabel(item);
    if (!note) continue;
    const present = merged.some((finding) => finding.markdownItem === true
      && normalizeSpaces(finding.note) === normalizeSpaces(note));
    if (!present) {
      merged.push({
        severity: "blocker",
        markdownItem: true,
        note,
        receiptRef: receipt?.taskId ?? null,
      });
    }
  }
  return merged;
}

function roundIndexOfReceipt(ledger, receiptOrRound) {
  const direct = ledger.rounds.indexOf(receiptOrRound);
  if (direct >= 0) return direct;
  const taskId = receiptOrRound.taskId ?? receiptOrRound.receipt?.taskId ?? null;
  const responseSha256 = receiptOrRound.responseSha256 ?? receiptOrRound.receipt?.responseSha256 ?? null;
  for (let index = ledger.rounds.length - 1; index >= 0; index -= 1) {
    const round = ledger.rounds[index];
    if (taskId && round.taskId === taskId
      && (responseSha256 === null || responseSha256 === undefined || round.responseSha256 === responseSha256)) {
      return index;
    }
  }
  return -1;
}

function boundOpenFinding(round, finding, key) {
  if (!finding || finding.causeKey !== key) return false;
  if (finding.classification !== "actual-blocker" && finding.classification !== "duplicate") return false;
  return typeof finding.receiptRef === "string" && finding.receiptRef === round.taskId;
}

function findBoundOpenFinding(round, key) {
  return (Array.isArray(round.findings) ? round.findings : [])
    .find((finding) => boundOpenFinding(round, finding, key)) ?? null;
}

/**
 * Restore the authoritative open view at a bound round without adding a round or
 * writing.  The persisted `openKeys` are the ledger's own view; a bound duplicate
 * in this round is also open.  Keys carried from earlier rounds are mapped back
 * to their original bound finding, and unbound findings are ignored.
 */
export function recoverOpenFromReceipt(ledger, receiptOrRound) {
  if (!ledger || !receiptOrRound) return [];
  const roundIndex = roundIndexOfReceipt(ledger, receiptOrRound);
  if (roundIndex < 0) return ledger.openKeys();
  // Replaying an older receipt is history, not a licence to rewrite the current
  // open/closed view.  Only the latest cached round may recover the cache.
  if (roundIndex !== ledger.rounds.length - 1) return ledger.openKeys();
  const round = ledger.rounds[roundIndex];
  const keys = [];
  const add = (key) => {
    if (typeof key === "string" && key && !keys.includes(key)) keys.push(key);
  };
  if (Array.isArray(round.openKeys)) {
    for (const key of round.openKeys) add(key);
  } else {
    for (let index = 0; index <= roundIndex; index += 1) {
      for (const key of ledger.rounds[index].openKeys ?? []) add(key);
    }
  }
  for (const finding of Array.isArray(round.findings) ? round.findings : []) {
    if (!finding) continue;
    if (finding.classification !== "actual-blocker" && finding.classification !== "duplicate") continue;
    if (typeof finding.receiptRef !== "string" || finding.receiptRef !== round.taskId) continue;
    add(finding.causeKey);
  }
  const restored = new Map();
  for (const key of keys) {
    let holder = null;
    for (let index = roundIndex; index >= 0 && !holder; index -= 1) {
      holder = findBoundOpenFinding(ledger.rounds[index], key);
    }
    if (!holder) holder = ledger.open.get(key) ?? { causeKey: key };
    restored.set(key, holder);
  }
  ledger.open = restored;
  return ledger.openKeys();
}

/**
 * Progress is the next round's review result, not a text judgment.
 *   reserved: the bound REJECT receipt for the round that stopped the loop.
 *   next:     the following reviewer receipt.
 * Same blocker key -> SAME_BLOCKER.  A different key set -> allow.  APPROVED ->
 * allow.  No next receipt/result -> NO_REVIEW_RESULT.
 */
export function nextRoundProgress({ reserved, next, W = null, history } = {}) {
  // Without a history argument the legacy contract (and probe.mjs) is byte-for-
  // byte behaviour: a disjoint key set is a new blocker key.
  if (history === undefined) return legacyNextRoundProgress({ reserved, next, W });
  return historicalNextRoundProgress({ reserved, next, W, history });
}

function legacyNextRoundProgress({ reserved, next, W }) {
  if (!reserved) return { allow: false, reason: "NO_BOUND_RECEIPT" };
  if (reserved.status !== "CHANGES_REQUESTED" || reserved.verdict !== "REJECT") {
    return { allow: false, reason: "NO_REJECTION" };
  }
  if (W && reserved.W && reserved.W !== W) return { allow: false, reason: "WORKSPACE_MISMATCH" };
  if (!next) return { allow: false, reason: "NO_REVIEW_RESULT" };
  if (W && next.W && next.W !== W) return { allow: false, reason: "WORKSPACE_MISMATCH" };
  if (next.status === "APPROVED") {
    return { allow: true, reason: "APPROVED", reservedKeys: findingKeys(reserved.findings), nextKeys: findingKeys(next.findings) };
  }
  if (next.status !== "CHANGES_REQUESTED" || next.verdict !== "REJECT") {
    return { allow: false, reason: "NO_REVIEW_RESULT" };
  }
  const keysOf = (value) => {
    const display = findingKeys(value?.findings, value?.resolvedDisplayMap);
    return display.length > 0 ? display : findingKeys(value?.responseFindings, value?.resolvedDisplayMap);
  };
  const reservedKeys = keysOf(reserved);
  const nextKeys = keysOf(next);
  if (reservedKeys.length === 0 || nextKeys.length === 0) {
    return { allow: false, reason: "NO_STRUCTURED_FINDINGS", reservedKeys, nextKeys };
  }
  const sameKeys = nextKeys.filter((key) => reservedKeys.includes(key));
  if (sameKeys.length > 0) {
    return { allow: false, reason: "SAME_BLOCKER", sameKeys, reservedKeys, nextKeys };
  }
  return { allow: true, reason: "NEW_BLOCKER_KEYS", reservedKeys, nextKeys };
}

function historicalNextRoundProgress({ reserved, next, W, history }) {
  if (!reserved) return { allow: false, reason: "NO_BOUND_RECEIPT" };
  if (reserved.status !== "CHANGES_REQUESTED" || reserved.verdict !== "REJECT") {
    return { allow: false, reason: "NO_REJECTION" };
  }
  if (W && reserved.W && reserved.W !== W) return { allow: false, reason: "WORKSPACE_MISMATCH" };
  if (!next) return { allow: false, reason: "NO_REVIEW_RESULT" };
  if (W && next.W && next.W !== W) return { allow: false, reason: "WORKSPACE_MISMATCH" };
  const reservedKeys = findingKeys(verifiedFindings(reserved.findings), reserved.resolvedDisplayMap);
  if (next.status === "APPROVED") {
    return { allow: true, reason: "APPROVED", reservedKeys, nextKeys: responseBlockerKeys(next) };
  }
  if (next.status !== "CHANGES_REQUESTED" || next.verdict !== "REJECT") {
    return { allow: false, reason: "NO_REVIEW_RESULT" };
  }
  const nextKeys = responseBlockerKeys(next);
  const rounds = Array.isArray(history) ? history : [];
  const priorOpen = new Set();
  const priorClosed = new Set();
  for (const round of rounds) {
    for (const key of round?.openKeys ?? []) priorOpen.add(key);
    for (const key of round?.closedKeys ?? []) priorClosed.add(key);
    for (const finding of round?.findings ?? []) {
      if (finding?.classification === "actual-blocker" && typeof finding.causeKey === "string") {
        priorOpen.add(finding.causeKey);
      }
    }
  }
  const reservedSet = new Set(reservedKeys);
  const nextSet = new Set(nextKeys);
  const sameKeys = nextKeys.filter((key) => reservedSet.has(key));
  const reappeared = nextKeys.filter((key) => !reservedSet.has(key)
    && (priorOpen.has(key) || priorClosed.has(key)));
  const reopened = reappeared.filter((key) => priorClosed.has(key));
  const fresh = nextKeys.filter((key) => !reservedSet.has(key)
    && !priorOpen.has(key) && !priorClosed.has(key));
  const resolvedKeys = resolvedKeysOf(next);
  const reservedRound = rounds.find((round) => reserved.taskId && round.taskId === reserved.taskId)
    ?? rounds.find((round) => reserved.responseSha256 && round.responseSha256 === reserved.responseSha256)
    ?? null;
  const reservedSha = reserved.snapshotSha256 ?? reserved.reviewedBodySha256
    ?? reservedRound?.snapshotSha256
    ?? rounds[rounds.length - 1]?.snapshotSha256 ?? null;
  const nextSha = next.reviewedBodySha256 ?? next.snapshotSha256 ?? null;
  const bodyChanged = Boolean(reservedSha && nextSha && reservedSha !== nextSha);
  const missingKeys = reservedKeys.filter((key) => !nextSet.has(key));
  const closedKeys = bodyChanged ? missingKeys.filter((key) => resolvedKeys.includes(key)) : [];
  const unresolvedMissing = missingKeys.filter((key) => !closedKeys.includes(key));
  const extra = {
    reservedKeys,
    nextKeys,
    sameKeys,
    reappeared,
    reopened,
    fresh,
    closedKeys,
    unresolvedMissing,
    resolvedKeys,
    bodyChanged,
  };
  if (reservedKeys.length === 0) return { allow: false, reason: "NO_STRUCTURED_FINDINGS", ...extra };
  if (nextKeys.length === 0 && closedKeys.length === 0) {
    return { allow: false, reason: "NO_STRUCTURED_FINDINGS", ...extra };
  }
  // A blocker that was closed earlier and comes back is oscillation before it
  // can be counted as a fresh finding.
  if (fresh.length > 0) return { allow: true, reason: "NEW_FATAL_BLOCKER", ...extra };
  if (reappeared.length > 0) return { allow: false, reason: "OSCILLATION", ...extra };
  if (closedKeys.length > 0) return { allow: true, reason: "CLOSURE_VERIFIED", ...extra };
  if (unresolvedMissing.length > 0) return { allow: false, reason: "CLOSURE_OMITTED", ...extra };
  return { allow: false, reason: "SAME_BLOCKER", ...extra };
}

export class ConvergenceLedger {
  constructor({ W, planSha256, requirements = REQUIREMENTS, predicates = PREDICATES, boundaries = BOUNDARIES, failureClasses = FAILURE_CLASSES }) {
    this.W = W;
    this.planSha256 = planSha256;
    this.requirements = requirements;
    this.predicates = predicates;
    this.boundaries = boundaries;
    this.failureClasses = failureClasses;
    this.open = new Map();
    this.closed = new Set();
    this.baselineBuilt = false;
    this.rounds = [];
  }

  evaluate(finding, receipt, snapshot) {
    if (!receipt || receipt.W !== this.W) return result(finding, "out-of-scope", "PLAN_MISMATCH");
    if (!snapshot || receipt.planSha256 !== snapshot.sha256) {
      return result(finding, "evidence-unconfirmed", "SNAPSHOT_SHA_MISMATCH");
    }
    const raw = receipt.rawResponseUtf8 ?? "";
    if (receipt.responseSha256 !== sha256Bytes(Buffer.from(raw, "utf8"))) {
      return result(finding, "evidence-unconfirmed", "RESPONSE_SHA_MISMATCH");
    }
    if (finding.receiptRef !== receipt.taskId) {
      return result(finding, "evidence-unconfirmed", "RECEIPT_MISMATCH");
    }
    if (isLeadFinding(finding)) {
      return result(finding, "out-of-scope", "LEAD_SUBMISSION_NOT_EVIDENCE");
    }
    if (finding.severity && String(finding.severity).toLowerCase() !== "blocker") {
      return result(finding, "evidence-unconfirmed", "SEVERITY_NOT_BLOCKER");
    }
    if (finding.markdownItem === true) {
      const note = typeof finding.note === "string" ? finding.note : "";
      const raw = typeof receipt.rawResponseUtf8 === "string" ? receipt.rawResponseUtf8 : "";
      if (receipt.verdict !== "REJECT") {
        return result(finding, "evidence-unconfirmed", "NOT_A_REJECTION");
      }
      if (!note.trim() || !normalizeSpaces(raw).includes(normalizeSpaces(note))) {
        return result(finding, "evidence-unconfirmed", "RESPONSE_SPAN_MISMATCH");
      }
      const key = markdownBlockerKey(note, receipt.resolvedDisplayMap);
      if (!key) return result(finding, "evidence-unconfirmed", "MARKDOWN_ITEM_MISSING");
      if (this.open.has(key)) {
        return result(finding, "duplicate", "CAUSE_KEY_ALREADY_KNOWN", { causeKey: key, duplicateOf: key });
      }
      // Markdown items carry no structured witness; the bound receipt bytes are
      // the evidence, so the structured-only span/witness gates do not apply.
      return result(finding, "actual-blocker", "NEW_MARKDOWN_KEY", { causeKey: key });
    }
    if (!this.requirements.has(finding.requirementId)) {
      return result(finding, "out-of-scope", "REQUIREMENT_OUT_OF_SCOPE");
    }
    if (!this.predicates.has(finding.predicateId)
      || !this.boundaries.has(finding.boundaryId)
      || !this.failureClasses.has(finding.failureClass)) {
      return result(finding, "evidence-unconfirmed", "KEY_NOT_REGISTERED");
    }
    const text = spanText(raw, finding.responseSpan);
    if (text === null || !(finding.spanTokens ?? []).every((token) => text.includes(token))) {
      return result(finding, "evidence-unconfirmed", "RESPONSE_SPAN_MISMATCH");
    }
    if (!verifyEvidence(snapshot, finding.evidenceRefs)) {
      return result(finding, "evidence-unconfirmed", "EVIDENCE_REF_MISMATCH");
    }
    // The reviewer's structured finding is the only source of a blocker key.
    // Contradiction findings still need a structured witness object, but this
    // module does not compare the plan's words or polarity.
    if (finding.failureClass === "contradiction"
      && (!finding.witness || typeof finding.witness !== "object")) {
      return result(finding, "evidence-unconfirmed", "WITNESS_MISSING");
    }
    const causeKey = makeCauseKey(finding);
    if (this.open.has(causeKey)) {
      return result(finding, "duplicate", "CAUSE_KEY_ALREADY_KNOWN", { causeKey, duplicateOf: causeKey });
    }
    if (this.baselineBuilt && !finding.newKeyReason) {
      return result(finding, "out-of-scope", "NEW_KEY_AFTER_BASELINE", { causeKey });
    }
    return result(finding, "actual-blocker", "NEW_CAUSE_KEY", { causeKey });
  }

  startRound({ receipt, snapshot, findings }) {
    this.baselineBuilt = false;
    const evaluated = [];
    for (const finding of reviewerFindings(receipt, findings)) {
      const item = this.evaluate(finding, receipt, snapshot);
      if (item.classification === "actual-blocker") this.open.set(item.causeKey, item);
      evaluated.push(item);
    }
    this.baselineBuilt = true;
    this.rounds.push({
      receipt,
      snapshotSha256: snapshot.sha256,
      taskId: receipt?.taskId ?? null,
      roundId: receipt?.roundId ?? null,
      responseSha256: receipt?.responseSha256 ?? null,
      findings: evaluated,
      openKeys: [...this.open.keys()],
      closedKeys: [],
      resolvedKeys: resolvedKeysOf(receipt),
    });
    return {
      status: this.open.size === 0 ? "STOP_NO_PROGRESS" : "changes_requested",
      findings: evaluated,
      openKeys: [...this.open.keys()],
      autoProgress: 0,
    };
  }

  addRound({ receipt, snapshot, findings }) {
    if (!this.baselineBuilt) return this.startRound({ receipt, snapshot, findings });
    const openBefore = [...this.open.keys()];
    const resolved = resolvedKeysOf(receipt);
    const evaluated = [];
    for (const finding of reviewerFindings(receipt, findings)) {
      const item = this.evaluate(finding, receipt, snapshot);
      if (item.classification === "actual-blocker") this.open.set(item.causeKey, item);
      evaluated.push(item);
    }
    const evaluatedKeys = new Set(findingKeys(evaluated));
    const previousSha = this.rounds[this.rounds.length - 1]?.snapshotSha256 ?? null;
    const nextSha = snapshot?.sha256 ?? receipt?.reviewedBodySha256 ?? null;
    const bodyChanged = Boolean(previousSha && nextSha && previousSha !== nextSha);
    // A key is closed only with changed body bytes AND an explicit resolution
    // marker.  Same-sha omission leaves it open; an unreported key without a
    // marker also leaves it open.
    const closedNow = [];
    for (const key of openBefore) {
      if (evaluatedKeys.has(key)) continue;
      if (!bodyChanged || !resolved.includes(key)) continue;
      this.open.delete(key);
      this.closed.add(key);
      closedNow.push(key);
    }
    this.rounds.push({
      receipt,
      snapshotSha256: snapshot.sha256,
      taskId: receipt?.taskId ?? null,
      roundId: receipt?.roundId ?? null,
      responseSha256: receipt?.responseSha256 ?? null,
      findings: evaluated,
      openKeys: [...this.open.keys()],
      closedKeys: closedNow,
      resolvedKeys: resolved,
    });
    return {
      status: this.open.size === 0 ? "STOP_NO_PROGRESS" : "changes_requested",
      findings: evaluated,
      openKeys: [...this.open.keys()],
      autoProgress: 0,
    };
  }

  /**
   * The single production entry point for a receipt.  The first round builds the
   * baseline; every later round is added to the same ledger so a persisted key
   * keeps its identity across rounds instead of being re-created per call.
   */
  recordRound({ receipt, snapshot, findings }) {
    return this.baselineBuilt
      ? this.addRound({ receipt, snapshot, findings })
      : this.startRound({ receipt, snapshot, findings });
  }

  roundForReceipt(taskId, responseSha256) {
    if (!taskId) return null;
    const round = [...this.rounds].reverse().find((entry) => entry.taskId === taskId
      && (responseSha256 === undefined || entry.responseSha256 === responseSha256));
    if (!round) return null;
    // recordRound() will skip this round, so restore its bound open blockers
    // from the original receipt findings rather than trusting a stale ledger.
    recoverOpenFromReceipt(this, round);
    return {
      status: this.open.size === 0 ? "STOP_NO_PROGRESS" : "changes_requested",
      findings: round.findings,
      openKeys: this.openKeys(),
      autoProgress: 0,
    };
  }

  openKeys() {
    return [...this.open.keys()];
  }

  toJSON() {
    return {
      schema: "plan-review-convergence/convergence-ledger/v2",
      W: this.W,
      planSha256: this.planSha256,
      baselineBuilt: this.baselineBuilt,
      open: [...this.open.entries()].map(([causeKey, item]) => ({ causeKey, item })),
      closed: [...this.closed],
      rounds: this.rounds.map((round) => ({
        taskId: round.taskId ?? round.receipt?.taskId ?? null,
        roundId: round.roundId ?? round.receipt?.roundId ?? null,
        responseSha256: round.responseSha256 ?? round.receipt?.responseSha256 ?? null,
        snapshotSha256: round.snapshotSha256 ?? round.snapshot?.sha256 ?? null,
        openKeys: Array.isArray(round.openKeys) ? round.openKeys : [],
        closedKeys: Array.isArray(round.closedKeys) ? round.closedKeys : [],
        resolvedKeys: Array.isArray(round.resolvedKeys) ? round.resolvedKeys : [],
        findings: Array.isArray(round.findings) ? round.findings : [],
      })),
    };
  }

  static fromJSON(json) {
    if (!json || json.schema !== "plan-review-convergence/convergence-ledger/v2") return null;
    const ledger = new ConvergenceLedger({ W: json.W, planSha256: json.planSha256 });
    ledger.baselineBuilt = json.baselineBuilt === true;
    for (const entry of json.open ?? []) ledger.open.set(entry.causeKey, entry.item);
    ledger.closed = new Set(Array.isArray(json.closed) ? json.closed : []);
    ledger.rounds = (json.rounds ?? []).map((round) => ({
      taskId: round.taskId ?? null,
      roundId: round.roundId ?? null,
      responseSha256: round.responseSha256 ?? null,
      snapshotSha256: round.snapshotSha256 ?? null,
      openKeys: Array.isArray(round.openKeys) ? round.openKeys : [],
      closedKeys: Array.isArray(round.closedKeys) ? round.closedKeys : [],
      resolvedKeys: Array.isArray(round.resolvedKeys) ? round.resolvedKeys : [],
      findings: Array.isArray(round.findings) ? round.findings : [],
    }));
    return ledger;
  }
}
