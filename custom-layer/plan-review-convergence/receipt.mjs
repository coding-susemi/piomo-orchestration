// allow: SIZE_OK - one verdict binder: classification, findings and snapshot identity share one parse boundary.
import { createHash } from "node:crypto";

export const REVIEW_ROLES = new Set(["plan-reviewer", "plan-consultant"]);
export const CONSULTATION_ROLE = "plan-consultant";

/** A consultation may read the plan, but it never consumes a review round. */
export function isConsultationRole(role) {
  return String(role ?? "").toLowerCase() === CONSULTATION_ROLE;
}

/**
 * `Resolved: [B<n>]` is a display marker.  A markdown item is self-mapping
 * (`md:id:<n>`); a structured key is mapped by the caller's display map.
 */
export function parseResolvedKeys(rawResponse) {
  const text = typeof rawResponse === "string" ? rawResponse : "";
  const keys = [];
  for (const match of text.matchAll(/Resolved\s*:\s*\[B(\d+)\]/giu)) {
    const key = `md:id:${Number(match[1])}`;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

export function sha256Bytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function classifyVerdict(rawResponse) {
  if (typeof rawResponse !== "string" || rawResponse.trim().length === 0) {
    return { verdict: "INCONCLUSIVE", reason: "MISSING_RESPONSE" };
  }
  try {
    const parsed = JSON.parse(rawResponse);
    if (parsed && (parsed.verdict === "OKAY" || parsed.verdict === "REJECT")) {
      return { verdict: parsed.verdict };
    }
  } catch {
    // A markdown verdict is not JSON; fall through to the token form.
  }
  const first = rawResponse.split(/\r?\n/u).find((line) => line.trim().length > 0);
  if (!first) return { verdict: "INCONCLUSIVE", reason: "MISSING_RESPONSE" };
  const cleaned = first.replace(/^[\s*_~`]+/u, "").replace(/[\s*_~`]+$/u, "").trim();
  const tokens = cleaned.match(/\[(OKAY|REJECT)\]/gu) ?? [];
  if (tokens.length === 1 && cleaned === tokens[0]) {
    return { verdict: tokens[0].slice(1, -1) };
  }
  if (tokens.length > 1) return { verdict: "INCONCLUSIVE", reason: "AMBIGUOUS_VERDICT" };
  return { verdict: "INCONCLUSIVE", reason: "NO_SINGLE_TOKEN" };
}

const BLOCKER_HEADING_RE = /(?:차단\s*(?:이슈|사항|사유|항목|문제|원인)|블로커|blocking\s*issues?|blockers?|must\s*fix|critical\s*issues?)/iu;
const NON_BLOCKER_HEADING_RE = /(?:비차단|차단\s*아님|non[-\s]?blocking|권고|참고|제안|개선|minor|major|suggestion|optional|advisory|summary|요약|결론|총평)/iu;
const LIST_ITEM_RE = /^(\s*)(?:(\d+)[.)]|[-*•])\s+(.+)$/u;

function parseSectionHeading(line) {
  const atx = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
  if (atx) return atx[1].trim();
  const bold = /^\*\*([^*\n]{1,60})\*\*\s*[:：]?\s*$/u.exec(line);
  if (bold) {
    const title = bold[1].trim();
    if (!/[.。!?]$/u.test(title) && classifyHeading(title) !== "other") {
      return title;
    }
  }
  return null;
}

function classifyHeading(title) {
  if (!title) return "other";
  if (NON_BLOCKER_HEADING_RE.test(title)) return "non-blocker";
  if (BLOCKER_HEADING_RE.test(title)) return "blocker";
  return "other";
}

/**
 * Extract top-level blocker items from a Markdown REJECT response (numbered
 * `1. ...` or bullet `- ...` / `* ...`).  When an explicit blocker heading
 * (e.g. `**차단 이슈**` or `### Blocking Issues`) exists, only items inside
 * blocker sections are extracted; otherwise top-level list items outside
 * explicit non-blocker headings are extracted.  Prose-only rejections return [].
 */
export function extractMarkdownBlockerItems(rawText) {
  const text = typeof rawText === "string" ? rawText : "";
  if (text.trim().length === 0) return [];
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  let sawBlockerHeading = false;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = parseSectionHeading(line);
    if (heading && classifyHeading(heading) === "blocker") {
      sawBlockerHeading = true;
      break;
    }
  }

  const items = [];
  let current = null;
  let topIndent = null;
  let sawBlankLine = false;
  let section = sawBlockerHeading ? "other" : "general";
  inFence = false;

  const flush = () => {
    if (current && current.trim().length > 0) items.push(current.trim());
    current = null;
  };

  for (const line of lines) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      if (current !== null) current = `${current}\n${line}`;
      sawBlankLine = false;
      continue;
    }
    if (!inFence) {
      const heading = parseSectionHeading(line);
      if (heading) {
        flush();
        topIndent = null;
        sawBlankLine = false;
        const kind = classifyHeading(heading);
        if (sawBlockerHeading) section = kind === "blocker" ? "blocker" : "skip";
        else section = kind === "non-blocker" ? "skip" : "general";
        continue;
      }
    }
    const active = sawBlockerHeading ? section === "blocker" : section === "general";
    if (!active) continue;

    if (line.trim().length === 0) {
      sawBlankLine = true;
      continue;
    }
    if (!inFence) {
      const match = LIST_ITEM_RE.exec(line);
      if (match) {
        const indent = match[1].length;
        if (topIndent === null || indent <= topIndent + 1) {
          flush();
          if (topIndent === null || indent < topIndent) topIndent = indent;
          current = match[3].trim();
          sawBlankLine = false;
          continue;
        }
      }
    }
    if (current !== null && (!sawBlankLine || inFence || /^\s{2,}/u.test(line))) {
      current = `${current}\n${line.trim()}`;
      sawBlankLine = false;
    } else if (sawBlankLine) {
      flush();
    }
  }
  flush();
  return items;
}

function normalizeFindingNote(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * Findings from the bytes a reviewer actually returned.  No finding is invented:
 * a JSON response is read by its `findings` array, a markdown response by its
 * blocker/major/minor bullets or REJECT blocker list items, and any other
 * rejection keeps the raw text (the owner sees the reviewer's own words, not a
 * formatter's guess).
 */
export function parseFindings(rawResponse) {
  const text = typeof rawResponse === "string" ? rawResponse : "";
  if (text.trim().length === 0) return [];
  const resolvedKeys = parseResolvedKeys(text);
  const finish = (list) => {
    list.resolvedKeys = resolvedKeys;
    return list;
  };
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed?.findings)) {
      return finish(parsed.findings.map((finding) => ({
        severity: String(finding.severity ?? "blocker"),
        classification: finding.classification ?? null,
        requirementId: finding.requirementId ?? null,
        predicateId: finding.predicateId ?? null,
        boundaryId: finding.boundaryId ?? null,
        failureClass: finding.failureClass ?? null,
        newKeyReason: finding.newKeyReason ?? null,
        responseSpan: Array.isArray(finding.responseSpan) ? finding.responseSpan : null,
        spanTokens: Array.isArray(finding.spanTokens) ? finding.spanTokens : [],
        evidenceRefs: Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs : [],
        witness: finding.witness ?? null,
        duplicateKey: finding.duplicateKey ?? null,
        file: finding.file ?? null,
        line: Number.isInteger(finding.line) ? finding.line : null,
        note: String(finding.note ?? finding.message ?? "").slice(0, 4000),
      })));
    }
  } catch {
    // A markdown verdict is not JSON; fall through to the bullet form.
  }
  const findings = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*[-*]\s*(?:\[(blocker|major|minor)\]|(blocker|major|minor)\s*[:\-])\s*(.+)$/iu.exec(line);
    if (!match) continue;
    const severity = (match[1] ?? match[2]).toLowerCase();
    const note = match[3].trim();
    if (note.length > 0) {
      findings.push({ severity, file: null, line: null, note: note.slice(0, 4000), markdownItem: true });
    }
  }
  if (findings.length > 0) {
    // A mixed response can carry `- [minor]` bullets and a numbered blocker
    // list.  Do not return at the first bullet: add the numbered blockers from
    // the same response, excluding items already represented as bullets.
    if (classifyVerdict(text).verdict === "REJECT") {
      const seen = new Set(findings.map((finding) => `${finding.severity}|${normalizeFindingNote(finding.note)}`));
      for (const item of extractMarkdownBlockerItems(text)) {
        const labeled = /^\s*(?:\[(blocker|major|minor)\]|(blocker|major|minor)\s*[:\-])\s*([\s\S]+)$/iu.exec(item);
        const severity = labeled ? (labeled[1] ?? labeled[2]).toLowerCase() : "blocker";
        const note = (labeled ? labeled[3] : item).trim();
        if (!note || severity === "minor") continue;
        // A labeled extracted item is the same bullet finding even when the
        // extractor kept its indented continuation.  Compare the first line so
        // one ordinary bullet never becomes two findings.
        const firstLine = note.split(/\r?\n/u)[0].trim();
        const key = `${severity}|${normalizeFindingNote(firstLine)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          severity,
          file: null,
          line: null,
          note: note.slice(0, 4000),
          markdownItem: true,
        });
      }
    }
    return finish(findings);
  }
  if (classifyVerdict(text).verdict === "REJECT") {
    const mdItems = extractMarkdownBlockerItems(text);
    if (mdItems.length > 0) {
      return finish(mdItems.map((item) => ({
        severity: "blocker",
        file: null,
        line: null,
        note: item.slice(0, 4000),
        markdownItem: true,
      })));
    }
    return finish([{
      severity: "blocker",
      file: null,
      line: null,
      note: text.trim().slice(0, 4000),
    }]);
  }
  return finish([]);
}

function inconclusive(base, reason) {
  return { ...base, status: "INCONCLUSIVE", reason, approvalDisplay: false, autoProgress: 0 };
}

function snapshotBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return null;
}

/**
 * Bind one review verdict to the host task record, the child session and the
 * exact plan bytes the reviewer was pointed at.  `reviewedBodySha256` is always
 * computed here from `reviewedSnapshotBytes`; a caller cannot copy a plan digest.
 */
export function bindReceipt(input) {
  const {
    taskRecord,
    expected = {},
    reviewedSnapshotRef = null,
    reviewedSnapshotBytes = null,
    safeRead = false,
    hostTrusted = false,
    stopAfterArrival = false,
    evidenceReadsSnapshot = false,
    childRead = null,
    childReadFailure = null,
  } = input;
  const raw = taskRecord?.final_response;
  const responseBytes = Buffer.from(typeof raw === "string" ? raw : "", "utf8");
  const responseSha256 = sha256Bytes(responseBytes);
  const classified = classifyVerdict(raw);
  const snapshot = snapshotBuffer(reviewedSnapshotBytes);
  const reviewedBodySha256 = snapshot ? sha256Bytes(snapshot) : null;
  const currentSha = expected.currentSha ?? null;
  const base = {
    W: expected.W ?? null,
    roundId: expected.roundId ?? null,
    launchKey: expected.launchKey ?? null,
    taskId: taskRecord?.task_id ?? null,
    childSessionId: taskRecord?.child_session_id ?? null,
    parentSessionId: taskRecord?.parent_session_id ?? null,
    reviewerRole: taskRecord?.agent_type ?? null,
    terminationEvent: taskRecord?.terminal_at ?? null,
    planSha256: expected.reviewedSha ?? null,
    reviewedBodySha256,
    currentSha,
    currentMatchesReviewed: Boolean(reviewedBodySha256 && currentSha && reviewedBodySha256 === currentSha),
    responseSha256,
    rawResponseUtf8: typeof raw === "string" ? raw : "",
    reviewedSnapshotRef,
    resolvedKeys: parseResolvedKeys(raw),
    findings: parseFindings(raw).map((finding) => ({
      ...finding,
      receiptRef: finding.receiptRef ?? taskRecord?.task_id ?? null,
    })),
    childReadEvent: childRead ?? null,
    childReadFailure: childReadFailure ?? null,
    childReadEventId: childRead?.readEventId ?? null,
    childReadResultEventId: childRead?.resultEventId ?? null,
    childReadFile: childRead?.childSessionFile ?? null,
    verdict: classified.verdict,
    status: "INCONCLUSIVE",
    reason: null,
    approvalDisplay: false,
    autoProgress: 0,
  };
  if (!taskRecord) return inconclusive(base, "MISSING_TASK");
  if (taskRecord.task_id !== expected.taskId) return inconclusive(base, "TASK_MISMATCH");
  if (typeof taskRecord.child_session_id !== "string" || taskRecord.child_session_id.length === 0) {
    return inconclusive(base, "CHILD_SESSION_MISSING");
  }
  if (expected.childSessionId && taskRecord.child_session_id !== expected.childSessionId) {
    return inconclusive(base, "CHILD_SESSION_MISMATCH");
  }
  if (taskRecord.child_session_id === taskRecord.parent_session_id) {
    return inconclusive(base, "CHILD_SESSION_IS_PARENT");
  }
  if (expected.parentSessionId && taskRecord.parent_session_id !== expected.parentSessionId) {
    return inconclusive(base, "PARENT_SESSION_MISMATCH");
  }
  if (typeof taskRecord.execution_mode !== "string" || taskRecord.execution_mode.length === 0) {
    return inconclusive(base, "EXECUTION_MODE_MISSING");
  }
  if (!REVIEW_ROLES.has(String(taskRecord.agent_type))) {
    return inconclusive(base, "REVIEWER_ROLE_MISMATCH");
  }
  if (expected.reviewerRole && taskRecord.agent_type !== expected.reviewerRole) {
    return inconclusive(base, "REVIEWER_ROLE_MISMATCH");
  }
  const terminalAt = Date.parse(String(taskRecord.terminal_at ?? ""));
  if (taskRecord.status !== "completed" || !Number.isFinite(terminalAt)) {
    return inconclusive(base, "TASK_NOT_TERMINAL");
  }
  if (taskRecord.started_at && Date.parse(String(taskRecord.started_at)) > terminalAt) {
    return inconclusive(base, "TASK_NOT_TERMINAL");
  }
  if (expected.roundId && taskRecord.roundId && taskRecord.roundId !== expected.roundId) {
    return inconclusive(base, "ROUND_MISMATCH");
  }
  // The prompt path is only a heuristic: the host may render the reviewer prompt
  // from another path.  A verified read of the frozen snapshot bytes outranks it.
  if (!evidenceReadsSnapshot && expected.planPath && taskRecord.spawn_spec?.prompt) {
    const normalize = (value) => String(value).replaceAll("\\", "/").toLowerCase();
    if (!normalize(taskRecord.spawn_spec.prompt).includes(normalize(expected.planPath))) {
      return inconclusive(base, "PLAN_PATH_MISMATCH");
    }
  }
  if (expected.runtimeSha && taskRecord.runtimeSha && taskRecord.runtimeSha !== expected.runtimeSha) {
    return inconclusive(base, "RUNTIME_MISMATCH");
  }
  if (!hostTrusted || !safeRead) return inconclusive(base, "UNSAFE_READ");
  if (!reviewedSnapshotRef || !snapshot) {
    return { ...inconclusive(base, "EVIDENCE_UNAVAILABLE"), verdict: classified.verdict };
  }
  if (reviewedBodySha256 !== expected.reviewedSha) {
    return { ...inconclusive(base, "SNAPSHOT_SHA_MISMATCH"), verdict: classified.verdict };
  }
  if (stopAfterArrival) return { ...inconclusive(base, "STOPPED"), verdict: classified.verdict };
  if (classified.verdict === "REJECT") {
    return {
      ...base,
      status: "CHANGES_REQUESTED",
      reason: null,
      approvalDisplay: false,
      autoProgress: 0,
    };
  }
  if (classified.verdict !== "OKAY") {
    return { ...inconclusive(base, classified.reason ?? "INCONCLUSIVE"), verdict: classified.verdict };
  }
  if (!childRead) {
    return {
      ...inconclusive(base, childReadFailure ?? "CHILD_READ_MISSING"),
      verdict: classified.verdict,
    };
  }
  if (childRead.childSessionId !== taskRecord.child_session_id) {
    return { ...inconclusive(base, "CHILD_READ_SESSION_MISMATCH"), verdict: classified.verdict };
  }
  if (childRead.sha256 !== reviewedBodySha256) {
    return { ...inconclusive(base, "CHILD_READ_SHA_MISMATCH"), verdict: classified.verdict };
  }
  if (childRead.terminalEvent !== taskRecord.terminal_at) {
    return { ...inconclusive(base, "CHILD_READ_TERMINAL_MISMATCH"), verdict: classified.verdict };
  }
  if (!currentSha || reviewedBodySha256 !== currentSha) {
    return { ...inconclusive(base, "PLAN_CHANGED"), verdict: classified.verdict };
  }
  return {
    ...base,
    status: "APPROVED",
    reason: null,
    approvalDisplay: true,
    autoProgress: 0,
  };
}

export class ReceiptLedger {
  constructor() {
    this.seen = new Set();
    this.approvals = new Set();
  }

  apply(receipt) {
    const key = [
      receipt.W,
      receipt.roundId,
      receipt.taskId,
      receipt.childSessionId,
      receipt.responseSha256,
    ].join("|");
    if (this.seen.has(key)) {
      return { receipt, duplicate: true, approvalDisplay: false };
    }
    this.seen.add(key);
    if (receipt.status === "APPROVED") {
      const slot = `${receipt.W}|${receipt.roundId}`;
      if (this.approvals.has(slot)) {
        return { receipt, duplicate: true, approvalDisplay: false };
      }
      this.approvals.add(slot);
      return { receipt, duplicate: false, approvalDisplay: true };
    }
    return { receipt, duplicate: false, approvalDisplay: false };
  }
}
