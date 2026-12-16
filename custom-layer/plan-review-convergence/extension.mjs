// allow: SIZE_OK - one plan-review gate: host admission, budget, convergence and the forced round prompt must share one state view.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join, relative, resolve } from "node:path";
import { effectiveBudget, initialize, logicalKey, readState, reconcileOrphan, reserve, resolveBudget, reviewUsage } from "./state.mjs";
import {
  bindOwnerAnswer,
  ensureResumeQuestion,
  publishQuestion,
  readOwnerAnswers,
  readQuestion,
  reserveManual,
} from "./owner-resume.mjs";
import {
  captureReviewedSnapshot,
  handoffNotice,
  loadConvergenceLedger,
  persistedReceipt,
  resolveConsultationReservation,
  resolveHandoff,
  resolveReviewRound,
  snapshotPathConflict,
} from "./handoff.mjs";
import { buildRoundPrompt } from "./round-prompt.mjs";
import { MAP_BEGIN, PLAN_MAX_BYTES, PlanBundleError, readPlanBundle } from "./plan-bundle.mjs";
import { nextRoundProgress } from "./convergence.mjs";
import { renderReviewNotice } from "./display.mjs";
import { leadSubmissionPath } from "./lead-submission.mjs";
import { isConsultationRole, REVIEW_ROLES } from "./receipt.mjs";

const EXECUTOR_PROMPT = /(?:ulw-execute|execute\s+plan|start\s+work)/iu;

function agentDir() {
  return process.env.OMO_CODING_AGENT_DIR
    ?? process.env.PI_CODING_AGENT_DIR
    ?? process.env.SENPI_CODING_AGENT_DIR
    ?? "";
}

function normalizePath(value) {
  return String(value).replaceAll("\\", "/").toLowerCase();
}

function resolveStateRoot() {
  const explicit = process.env.PRC_STATE_ROOT;
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit.trim();
  const dir = agentDir();
  return dir ? resolve(dir, "plan-review-convergence", "state") : "";
}

function parentSessionId(event, explicitSessionId = null) {
  const fromEvent = event && typeof event === "object" ? event.sessionId ?? event.session_id : null;
  return process.env.PI_SESSION_ID
    ?? (typeof fromEvent === "string" && fromEvent.length > 0 ? fromEvent : null)
    ?? (typeof explicitSessionId === "string" && explicitSessionId.length > 0 ? explicitSessionId : null)
    ?? process.env.PRC_SESSION_ID
    ?? null;
}

function ownerTranscript() {
  // A read-only locator for the host-written transcript.  The identity of the
  // answer still comes from the ask/settlement/answer chain inside the file.
  return process.env.PRC_OWNER_TRANSCRIPT
    ?? process.env.PI_SESSION_FILE
    ?? "";
}

function planPathFromPrompt(prompt) {
  if (typeof prompt !== "string") return null;
  const matches = [
    ...prompt.matchAll(/(?:[A-Za-z]:[\\/][^:\r\n"'`()\[\]]*?|[^\s"'`()\[\]=]*?)\.omo[\\/]plans[\\/][^\s"'`()\[\]/\\]+\.md/gu),
  ].map((match) => match[0]);
  const unique = [...new Set(matches.map((match) => normalizePath(match)))];
  return unique.length === 1 ? matches[0] : null;
}

/**
 * The budget may only be lowered by the owner's own request text.  A draft, a
 * parent-session field or a process environment value is not an owner request;
 * when the same body names two different limits the gate refuses instead of
 * guessing.  No token means unlimited.
 */
export function parseOwnerLimit(text) {
  if (typeof text !== "string") return { explicit: undefined, source: "default", values: [] };
  // The host wraps the owner's message in <skill-instruction> ... </skill-instruction>
  // <user-request> ... </user-request>.  The skill text contains an example
  // limit; only the user-request section is the owner's own instruction.
  const requestMatch = /<user-request>([\s\S]*?)(?:<\/user-request>|$)/u.exec(text);
  const scope = requestMatch ? requestMatch[1] : text;
  const values = [];
  const patterns = [
    /\breview_round_limit\s*[:=]\s*([1-5])\b/giu,
    /\breview[-_ ]limit\s*[:=]\s*([1-5])\b/giu,
    /\b검토\s*한도\s*[:=]?\s*([1-5])\s*(?:회|번)?/gu,
  ];
  for (const pattern of patterns) {
    for (const match of scope.matchAll(pattern)) values.push({ value: Number(match[1]), token: match[0] });
  }
  const unique = [...new Set(values.map((entry) => entry.value))];
  if (unique.length > 1) {
    return { explicit: undefined, source: "ambiguous", values, ambiguous: true };
  }
  if (unique.length === 1) {
    return { explicit: unique[0], source: "owner-request", values };
  }
  return { explicit: undefined, source: "default", values };
}

function findSessionFile(agentDir, sessionId) {
  if (!agentDir || !sessionId) return null;
  const root = resolve(agentDir, "sessions");
  let found = null;
  // Host session shards may be nested under several directories; an arbitrary
  // depth cap loses the real owner transcript, so walk iteratively.
  const stack = [root];
  while (stack.length > 0 && !found) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) { stack.push(path); continue; }
      if (!entry.name.endsWith(".jsonl")) continue;
      if (entry.name.includes(sessionId)) { found = path; break; }
      try {
        const first = readFileSync(path, "utf8").split(/\r?\n/u, 1)[0];
        const parsed = JSON.parse(first);
        if (parsed?.type === "session" && parsed?.id === sessionId) { found = path; break; }
      } catch {
        // A session being written is not the owner request yet.
      }
    }
  }
  return found;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function textMatchesPlan(text, planPath, workspaceRoot = null) {
  if (typeof text !== "string" || text.length === 0) return false;
  if (text.includes("/skill:ulw-plan review")) return true;
  const normalizedText = normalizePath(text);
  const normalizedPlan = normalizePath(planPath);
  if (new RegExp(`${escapeRegExp(normalizedPlan)}(?=$|[^/\\\\a-z0-9_.-])`, "u").test(normalizedText)) {
    return true;
  }
  if (workspaceRoot) {
    const rel = normalizePath(relative(workspaceRoot, planPath));
    if (rel && !rel.startsWith("..") && !/^[a-z]:/u.test(rel)) {
      const pattern = new RegExp(
        `(?:^|[\\s"'\`(\\[])(?:\\./)?${escapeRegExp(rel)}(?=$|[^/\\\\a-z0-9_.-])`,
        "u",
      );
      if (pattern.test(normalizedText)) return true;
    }
  }
  return false;
}

function ownerRequestEvidence({ agentDir, sessionId, planPath, workspaceRoot = null, sessionFile = null }) {
  const file = sessionFile ?? findSessionFile(agentDir, sessionId);
  if (!file) return null;
  let lines;
  try { lines = readFileSync(file, "utf8").split(/\r?\n/u); } catch { return null; }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap((part) => (part?.type === "text" ? [part.text] : [])).join("\n")
        : "";
    if (!textMatchesPlan(text, planPath, workspaceRoot)) continue;
    const limit = parseOwnerLimit(text);
    return {
      source: "owner-session",
      sessionFile: file,
      eventId: createHash("sha256").update(Buffer.from(line, "utf8")).digest("hex"),
      promptSha256: createHash("sha256").update(text, "utf8").digest("hex"),
      lineIndex: index,
      limit,
    };
  }
  return null;
}

function deny(message) {
  logGate({ event: "deny", reason: message });
  return { kind: "deny", message };
}

function denyWithNotice(message, notice) {
  const text = notice ? `${message}\n${notice}` : message;
  logGate({ event: "deny", reason: message, notice: notice ?? null });
  return { kind: "deny", message: text };
}

const BACKUP_SUFFIX_RE = /(\.bak[a-z0-9._-]*|\.orig[a-z0-9._-]*|~)$/iu;

function backupSuffixAfterPlan(prompt, planPath) {
  if (typeof prompt !== "string" || typeof planPath !== "string" || planPath.length === 0) return false;
  const normalizedPrompt = prompt.replaceAll("\\", "/");
  const normalizedPlan = planPath.replaceAll("\\", "/");
  const escaped = escapeRegExp(normalizedPlan);
  return new RegExp(`${escaped}(?:\\.bak[a-z0-9._-]*|\\.orig[a-z0-9._-]*|~)`, "iu").test(normalizedPrompt);
}

// The plan-path extractor stops at `.md`; the raw token is the only place a
// `.bak-<stamp>` / `.orig` / `~` suffix survives.  Check both the raw prompt and
// the resolved basename before any snapshot or reservation is written.
function isBackupPlanPath(prompt, absolute, planPath) {
  if (BACKUP_SUFFIX_RE.test(basename(absolute))) return true;
  return backupSuffixAfterPlan(prompt, planPath);
}

function anchorRequestConflict({ anchorRoot, eventId, key }) {
  if (!anchorRoot || !eventId) return null;
  let entries;
  try {
    entries = readdirSync(anchorRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const anchor = JSON.parse(readFileSync(join(anchorRoot, entry.name), "utf8"));
      if (anchor?.schema === "plan-review-convergence/ledger-anchor/v1"
        && anchor.firstRequestEventId === eventId
        && anchor.W !== key) {
        return anchor.W;
      }
    } catch {
      // An unreadable anchor is not proof of a different request.
    }
  }
  return null;
}

function displayMapFor(ledger) {
  const map = {};
  if (!ledger) return map;
  const all = [...(ledger.openKeys?.() ?? []), ...(ledger.closed ?? [])];
  const nativeIds = all
    .map((key) => /^md:id:(\d+)$/u.exec(String(key)))
    .filter(Boolean)
    .map((match) => Number(match[1]));
  // Three supported key classes:
  //   md:id:<n>          native numbered markdown: keep its own [B<n>], no map entry
  //   structured key     no native number: assign B<n> above every native id
  //   md:<slug>/<digest> ID-less markdown: also assign B<n> above every native id,
  //                      so the prompt display and the persisted reservation map agree
  let next = (nativeIds.length > 0 ? Math.max(...nativeIds) : 0) + 1;
  const seen = new Set();
  for (const key of all) {
    if (typeof key !== "string" || seen.has(key)) continue;
    if (/^md:id:\d+$/u.test(key)) continue;
    seen.add(key);
    map[`B${next}`] = key;
    next += 1;
  }
  return map;
}

function blockerEntries(keys, ledger) {
  const map = displayMapFor(ledger);
  const reverse = new Map(Object.entries(map).map(([display, key]) => [key, Number(display.slice(1))]));
  const items = [];
  for (const key of Array.isArray(keys) ? keys : []) {
    const md = /^md:id:(\d+)$/u.exec(String(key));
    const id = md ? Number(md[1]) : reverse.get(key) ?? null;
    const held = ledger?.open?.get?.(key)
      ?? (ledger?.rounds ?? []).flatMap((round) => round.findings ?? []).find((finding) => finding?.causeKey === key);
    const text = typeof held?.note === "string" && held.note.trim() ? held.note : String(key);
    items.push(id ? { id, text } : { text });
  }
  return items;
}

function reviewRoundNo(ledger) {
  return (Array.isArray(ledger?.rounds) ? ledger.rounds.length : 0) + 1;
}

function minorNotes(ledger) {
  const rounds = Array.isArray(ledger?.rounds) ? ledger.rounds : [];
  const notes = [];
  for (const finding of rounds.at(-1)?.findings ?? []) {
    if (typeof finding?.note !== "string" || !finding.note.trim()) continue;
    if (String(finding.severity ?? "").toLowerCase() === "blocker") continue;
    notes.push(finding.note);
  }
  return notes;
}

function roundPromptFor({ state, ledger, absolute, phases }) {
  const open = ledger ? ledger.openKeys() : [];
  const closed = ledger ? [...(ledger.closed ?? [])] : [];
  return buildRoundPrompt({
    planPath: absolute,
    phases,
    roundNo: Number.isInteger(state?.roundNo) && state.roundNo >= 1 ? state.roundNo : reviewRoundNo(ledger),
    openBlockers: blockerEntries(open, ledger),
    closedBlockers: blockerEntries(closed, ledger),
    nonBlockingNotes: minorNotes(ledger),
    launchNonce: typeof state?.launchNonce === "string" ? state.launchNonce : null,
  });
}

function logGate(value) {
  const path = process.env.PRC_GATE_LOG;
  if (!path) return;
  try {
    appendFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
  } catch {
    // A gate log is diagnostic only.
  }
}

function noticeFor({ receipt, state, stopReason = null, reviewStatus = null, workspaceRoot = null }) {
  if (!receipt) return null;
  return renderReviewNotice({
    receipt,
    findings: receipt.findings ?? [],
    usage: state ? { U: state.U, B: state.B } : { U: 0, B: null },
    childId: receipt.taskId ?? null,
    stopReason: stopReason ?? state?.stopReason ?? null,
    reviewStatus,
    submissionPath: workspaceRoot ? leadSubmissionPath(workspaceRoot) : null,
  });
}

function questionNotice(question) {
  const lines = [
    `[PRC_QUESTION ${question.questionId}] sha256=${question.bodySha256}`,
    question.body,
  ];
  if (question?.status === "answered" || question?.answerEventId) {
    // The host already recorded the owner's answer; demanding the 64-hex chat
    // frame again would force the owner to repeat a settled decision.
    lines.push("답변: 호스트 기록에 이미 결속되었습니다. 64자리 해시를 다시 붙여넣을 필요가 없습니다.");
  } else {
    lines.push("답변: 호스트 질문 UI에서 답하면 자동으로 결속됩니다. 채팅으로만 답할 때는 아래 한 줄을 보내세요.");
    lines.push(`[PRC_ANSWER ${question.questionId} ${question.bodySha256}] yes`);
  }
  return lines.join("\n");
}

/**
 * A stopped review gets one owner-authorized launch.  The question is created
 * here from the rejected snapshot digest and the live digest; the answer is read
 * only from the host transcript, never from a caller-provided event id.
 */
function tryOwnerResume({ e, sessionId = null, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt, displayMap = null }) {
  const reviewedSha = receipt?.reviewedBodySha256 ?? state.reviewedBodySha256 ?? null;
  const explicitTranscript = ownerTranscript();
  const sessionFile = explicitTranscript || findSessionFile(agentDir(), parentSessionId(e, sessionId));
  const historicalAnswer = (question) => {
    if (!sessionFile) return null;
    const createdAt = Date.parse(question.createdAt ?? "");
    if (!Number.isFinite(createdAt)) return null;
    const answers = readOwnerAnswers(sessionFile);
    const historical = answers.find((answer) =>
      answer.requestId !== question.questionId
      && answer.requestId !== question.hostRequestId
      && Date.parse(answer.timestamp ?? "") < createdAt) ?? null;
    logGate({
      event: "owner-answer-prehash-check",
      questionId: question.questionId,
      sessionFile,
      answers: answers.length,
      answerTimestamps: answers.map((answer) => answer.timestamp),
      answerRequestIds: answers.map((answer) => answer.requestId),
      createdAt: question.createdAt ?? null,
      historical: historical?.eventId ?? null,
    });
    return historical;
  };
  if (!reviewedSha) {
    return { ok: false, reason: "NO_HASH_BOUND_REVIEW", notice: noticeFor({ receipt, state, workspaceRoot }) };
  }
  const ensured = ensureResumeQuestion({
    root: stateRoot,
    W: state.W,
    stoppedRevision: state.revision,
    reviewedSha,
    currentSha: planSha256,
    reviewedSnapshotRef: state.reviewedSnapshotRef,
    remainingReason: receipt?.status === "CHANGES_REQUESTED"
      ? "REJECT"
      : receipt?.status === "INCONCLUSIVE"
        ? "INCONCLUSIVE"
        : (state.stopReason ?? "STOP"),
    planPath: absolute,
  });
  let question = ensured.question;
  const reviewNotice = noticeFor({ receipt, state, workspaceRoot });
  const withQuestion = (value) => `${value}\n${questionNotice(question)}`;
  if (!question.hostRequestId) {
    const published = publishQuestion({
      root: stateRoot,
      questionId: question.questionId,
      sessionFile,
    });
    if (!published.ok) {
      const historical = historicalAnswer(question);
      if (historical) {
        logGate({ event: "owner-answer-prehash", questionId: question.questionId, answerEventId: historical.eventId, answerTimestamp: historical.timestamp, reason: "RESUME_HASH_NOT_BOUND" });
        return {
          ok: false,
          reason: "RESUME_HASH_NOT_BOUND",
          questionId: question.questionId,
          notice: withQuestion(reviewNotice ?? ""),
        };
      }
      logGate({ event: "owner-question-missing", questionId: question.questionId, reason: published.reason });
      return {
        ok: false,
        reason: `OWNER_QUESTION_${published.reason}`,
        questionId: question.questionId,
        notice: withQuestion(reviewNotice ?? ""),
      };
    }
    question = readQuestion(stateRoot, question.questionId);
  }
  if (!question.answerEventId) {
    const bound = bindOwnerAnswer({
      root: stateRoot,
      questionId: question.questionId,
      sessionFile,
    });
    if (!bound.ok) {
      const historical = historicalAnswer(question);
      if (historical) {
        logGate({ event: "owner-answer-prehash", questionId: question.questionId, answerEventId: historical.eventId, answerTimestamp: historical.timestamp, reason: "RESUME_HASH_NOT_BOUND" });
        return {
          ok: false,
          reason: "RESUME_HASH_NOT_BOUND",
          questionId: question.questionId,
          notice: withQuestion(reviewNotice ?? ""),
        };
      }
      logGate({ event: "owner-answer-missing", questionId: question.questionId, reason: bound.reason });
      return {
        ok: false,
        reason: `OWNER_ANSWER_${bound.reason}`,
        questionId: question.questionId,
        notice: withQuestion(reviewNotice ?? ""),
      };
    }
    question = readQuestion(stateRoot, question.questionId);
  }
  const launchKey = `${parentSessionId(e, sessionId) ?? "host"}:${state.revision}:manual:${planSha256}`;
  let manualSnapshot;
  try {
    manualSnapshot = captureReviewedSnapshot({
      stateRoot,
      planPath: absolute,
      planBytes: readPlanBundle(absolute).bytes,
    });
  } catch (error) {
    return {
      ok: false,
      reason: "OWNER_SNAPSHOT_FAILED",
      questionId: question.questionId,
      notice: withQuestion(reviewNotice ?? ""),
    };
  }
  if (manualSnapshot.reviewedBodySha256 !== planSha256) {
    return {
      ok: false,
      reason: "OWNER_SNAPSHOT_DRIFT",
      questionId: question.questionId,
      notice: withQuestion(reviewNotice ?? ""),
    };
  }
  const manual = reserveManual({
    root: stateRoot,
    agentDir: agentDir(),
    parentSessionFile: sessionFile,
    questionId: question.questionId,
    eventId: question.answerEventId,
    workspaceId,
    workspaceRoot,
    planPath: absolute,
    planSha256,
    roundNo: (state.roundNo ?? 0) + 1,
    launchKey,
    expectedRevision: state.revision,
    reviewedBodySha256: manualSnapshot.reviewedBodySha256,
    reviewedSnapshotRef: manualSnapshot.reviewedSnapshotRef,
    displayMap,
  });
  if (!manual.ok) {
    logGate({ event: "manual-denied", reason: manual.reason, questionId: question.questionId });
    return {
      ok: false,
      reason: manual.reason,
      questionId: question.questionId,
      notice: withQuestion(reviewNotice ?? ""),
    };
  }
  logGate({
    event: "allow-manual",
    questionId: question.questionId,
    answerEventId: question.answerEventId,
    launchKey,
    reviewedSha,
    currentSha: planSha256,
  });
  return { ok: true, question, launchKey, state: manual.state };
}

export function gate(e, t, n, r) {
  logGate({ event: "entry", agent: String(t).slice(0, 100), input: String(n).slice(0, 300) });
  logGate({
    event: "context",
    keys: e && typeof e === "object" ? Object.keys(e).slice(0, 40) : [],
    uiNotify: typeof e?.ui?.notify,
    uiQuestion: typeof e?.ui?.question,
    sessionManager: typeof e?.sessionManager,
    sessionFile: process.env.PI_SESSION_FILE ?? null,
    ownerTranscript: process.env.PRC_OWNER_TRANSCRIPT ?? null,
    managerKeys: e?.manager && typeof e.manager === "object" ? Object.keys(e.manager).slice(0, 60) : [],
  });
  if (!REVIEW_ROLES.has(String(t))) return undefined;
  const planSource = typeof n === "string"
    ? n
    : n && typeof n === "object"
      ? (typeof n.prompt === "string" ? n.prompt : typeof n.path === "string" ? n.path : "")
      : "";
  const planPath = planPathFromPrompt(planSource);
  if (!planPath) return deny("PRC_PLAN_PATH_UNRESOLVED");
  const stateRoot = resolveStateRoot();
  logGate({ event: "plan", planPath, stateRoot: stateRoot || null });
  if (!stateRoot) return deny("PRC_STATE_UNCONFIGURED");
  const workspaceRoot = resolve(process.env.PRC_WORKSPACE_ROOT ?? process.cwd());
  const workspaceId = process.env.PRC_WORKSPACE_ID ?? workspaceRoot;
  const absolute = resolve(workspaceRoot, planPath);
  if (isBackupPlanPath(planSource, absolute, planPath)) return deny("PRC_PLAN_BACKUP_PATH");

  let bundle;
  try {
    bundle = readPlanBundle(absolute);
  } catch (error) {
    if (error instanceof PlanBundleError) {
      if (error.code === "TOO_LARGE") {
        return denyWithNotice("PRC_PLAN_TOO_LARGE",
          `currentBytes=${error.currentBytes} PLAN_MAX_BYTES=${PLAN_MAX_BYTES} excessBytes=${error.currentBytes - PLAN_MAX_BYTES}. ` +
          `Trim to at most ${PLAN_MAX_BYTES.toLocaleString("en-US")} UTF-8 bytes or split into a phase bundle ` +
          `(${MAP_BEGIN}, <stem>-phaseN.md, <stem>-phases.json).`);
      }
      if (error.code !== "MISSING" || error.file !== basename(absolute)) return deny(`PRC_PLAN_BUNDLE_INVALID:${error.code}`);
    }
    return deny("PRC_PLAN_UNREADABLE");
  }
  const { bytes: planBytes, sha256: planSha256 } = bundle;
  const promptFor = (state, ledger) => roundPromptFor({ state, ledger, absolute, phases: bundle.files.map(file => file.name) });
  const clone = snapshotPathConflict({ stateRoot, sha256: planSha256, planPath: absolute });
  if (clone) return deny("PRC_PLAN_CLONE_DETECTED");

  const sessionId = parentSessionId(e, r);
  let request = ownerRequestEvidence({
    agentDir: agentDir(),
    sessionId,
    planPath: absolute,
    workspaceRoot,
  });
  if (!request) {
    // A fresh host turn may not carry the original planning request in its own
    // transcript.  The explicit owner transcript is a host-written file; its
    // request row is still the owner's own instruction, never an agent claim.
    const transcript = ownerTranscript();
    if (transcript) {
      request = ownerRequestEvidence({ planPath: absolute, workspaceRoot, sessionFile: transcript });
    }
  }
  if (!request) return deny("PRC_OWNER_REQUEST_MISSING");

  let budget;
  try {
    budget = resolveBudget(request.limit?.explicit);
  } catch (error) {
    logGate({ event: "budget-invalid", limit: request.limit ?? null, error: String(error?.message ?? error) });
    return deny("PRC_BUDGET_INVALID");
  }
  if (request.limit?.ambiguous) return deny("PRC_BUDGET_AMBIGUOUS");
  // A consultation may read the plan, but it must not reserve a review round or
  // touch the automatic budget.  It returns before initialize() so no ledger or
  // snapshot is created for it.
  if (isConsultationRole(t)) {
    logGate({ event: "consultation", planPath: absolute, planSha256 });
    return undefined;
  }

  let key;
  try {
    key = logicalKey({ workspaceId, workspaceRoot, planPath: absolute }).key;
  } catch {
    return deny("PRC_KEY_INVALID");
  }

  const anchorRoot = resolve(workspaceRoot, ".omo", "plan-review-convergence");
  const conflict = anchorRequestConflict({ anchorRoot, eventId: request.eventId, key });
  if (conflict) return deny("PRC_DUPLICATE_REQUEST_PLAN");
  const initialized = initialize({
    root: stateRoot,
    workspaceId,
    workspaceRoot,
    planPath: absolute,
    planSha256,
    explicitLimit: budget,
    firstRequest: request,
    anchorRoot,
  });
  if (!initialized.ok) return deny(`PRC_${initialized.reason}`);

  let state = readState(stateRoot, key);
  if (!state) return deny("PRC_STATE_MISSING");

  // A reservation left by a legacy consultation is closed through the host task
  // record, never promoted into a review receipt.
  if (state.status === "reserved" && !state.childReceiptId && (!state.launchNonce || !state.reviewedSnapshotRef)) {
    const consult = resolveConsultationReservation({
      agentDir: agentDir(),
      stateRoot,
      state,
      planPath: absolute,
      parentSessionFile: ownerTranscript() || null,
      workspaceRoot,
    });
    if (consult.ok) {
      logGate({ event: "consult-closed", taskId: consult.taskId });
      const refreshed = readState(stateRoot, key);
      if (refreshed) state = refreshed;
    }
  }

  // Bind the previous reservation to its host task record before judging a new
  // launch.  This is the real caller of bindReceipt: no harness completes a
  // round on the host's behalf.
  let round = null;
  if (state.launchKey && state.reviewedSnapshotRef
    && !(state.status === "stopped" && state.stopReason === "ORPHANED_LAUNCH")
    && state.status !== "consult-closed" && state.consultation !== true) {
    round = resolveReviewRound({
      agentDir: agentDir(),
      stateRoot,
      state,
      planPath: absolute,
      currentSha: planSha256,
      parentSessionId: sessionId,
      parentSessionFile: ownerTranscript() || null,
      workspaceRoot,
    });
    logGate({
      event: round.ok ? "receipt" : "receipt-missing",
      reason: round.ok ? null : round.reason,
      taskId: round.ok ? round.record.task_id : null,
      receiptStatus: round.ok ? round.receipt.status : null,
      receiptReason: round.ok ? round.receipt.reason : null,
      reviewedBodySha256: round.ok ? round.receipt.reviewedBodySha256 : null,
    });
    const refreshed = readState(stateRoot, key);
    if (refreshed) state = refreshed;
    // A resolver may have finished a launch that a newer launch already replaced;
    // never judge the refreshed state with the previous launch's receipt.
    if (round?.ok && round.receipt?.launchKey && state.launchKey && round.receipt.launchKey !== state.launchKey) {
      round = null;
    }
  }
  if (state.status === "reserved" && state.childReceiptId === null && state.launchNonce) {
    const recovery = reconcileOrphan(state, {
      root: stateRoot, workspaceRoot, planPath: absolute, agentDir: agentDir(), parentSessionFile: ownerTranscript(),
    });
    if (!recovery.ok) {
      const limit = effectiveBudget(state);
      if (recovery.reason === "UNRESOLVED_LAUNCH" && limit !== null && reviewUsage(state).autoUsed >= limit) {
        return deny("PRC_BUDGET_EXHAUSTED_UNRESOLVED_LAUNCH");
      }
      return deny(`PRC_${recovery.reason}`);
    }
    state = recovery.state;
    logGate({ event: "orphan-stopped", launchKey: state.launchKey, revision: state.revision });
  }
  const receipt = state.status === "stopped" && state.stopReason === "ORPHANED_LAUNCH" ? null : round?.ok
    ? round.receipt
    : persistedReceipt({
      stateRoot,
      launchKey: state.launchKey,
      snapshotRef: state.reviewedSnapshotRef,
      snapshotSha256: state.reviewedBodySha256,
      taskId: state.childReceiptId,
    });
  const notice = noticeFor({ receipt, state, workspaceRoot });
  const ledger = round?.ok ? round.ledger : loadConvergenceLedger({ stateRoot, W: state.W });
  const openKeys = ledger ? ledger.openKeys() : [];
  // One shared reviewer-only view for every gate decision below.  A closed
  // consultation is already credited here and in reserve().
  const usage = reviewUsage(state);
  // The exact map used to build this reservation's prompt.  It is captured now
  // and persisted with the reservation state, never recomputed after the round.
  const reservationMap = displayMapFor(ledger);

  if (state.status === "stop-unknown") {
    return denyWithNotice("PRC_STOPPED", notice);
  }
  if (receipt && receipt.status === "INCONCLUSIVE") {
    // An inconclusive round is neither approval nor a usable review result:
    // the reviewer produced no single verdict token.  It must still reach the
    // owner question, otherwise explicit approval can never unlock the plan
    // and the round deadlocks forever.  A manual round that is already terminal
    // for this revision keeps its existing fail-closed denial.
    const terminalManual = state.lastKind === "manual" && state.stopRevision === state.revision;
    if (!terminalManual) {
      const resumed = tryOwnerResume({
        e, sessionId, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt,
        displayMap: reservationMap,
      });
      if (resumed.ok) return { kind: "force", prompt: promptFor(resumed.state, ledger) };
      return denyWithNotice(`PRC_NO_APPROVAL_${receipt.reason ?? "INCONCLUSIVE"}`, resumed.notice ?? notice);
    }
    return denyWithNotice(`PRC_NO_APPROVAL_${receipt.reason ?? "INCONCLUSIVE"}`, notice);
  }
  if (receipt && receipt.status === "APPROVED" && receipt.reviewedBodySha256 === planSha256) {
    // Same bytes are already approved only when the ledger has no open blocker
    // left.  An earlier approval never covers a blocker that remains open.
    if (openKeys.length > 0) return denyWithNotice("PRC_NO_APPROVAL_OPEN_BLOCKERS", notice);
    return denyWithNotice("PRC_ALREADY_APPROVED", notice);
  }

  const stoppedExplicitly = state.status === "stopped";
  const rejected = receipt?.status === "CHANGES_REQUESTED" && receipt.verdict === "REJECT";
  const rounds = Array.isArray(ledger?.rounds) ? ledger.rounds : [];
  const reservedRound = rounds.length >= 2 ? rounds.at(-2) : null;
  const newerReservation = Boolean(
    receipt
    && state.reviewedBodySha256
    && receipt.reviewedBodySha256 !== state.reviewedBodySha256,
  );
  let progress = null;
  if (receipt) {
    const boundTo = {
      W: state.W,
      reservedTaskId: reservedRound?.taskId ?? null,
      nextTaskId: receipt.taskId ?? null,
      reservedSha: reservedRound?.snapshotSha256 ?? null,
      nextSha: receipt.reviewedBodySha256 ?? null,
      rounds: rounds.length,
    };
    if (newerReservation) {
      progress = { allow: false, reason: "NO_REVIEW_RESULT", boundTo };
    } else if (rounds.length >= 2) {
      const reserved = reservedRound
        ? {
          status: "CHANGES_REQUESTED",
          verdict: "REJECT",
          W: state.W,
          findings: Array.isArray(reservedRound.findings) ? reservedRound.findings : [],
        }
        : null;
      // The receipt already carries the reservation's own display map (attached
      // in resolveReviewRound).  A post-receipt ledger view is not that map and
      // must not be used to reconstruct an old round's identity.
      // `round.ledger` already holds the receipt being judged; history is the
      // rounds before it, so a key first seen in this response stays "fresh".
      const outcome = nextRoundProgress({ reserved, next: receipt, W: state.W, history: rounds.slice(0, -1) });
      progress = { ...outcome, boundTo: { ...boundTo, reservedKeys: outcome.reservedKeys ?? null, nextKeys: outcome.nextKeys ?? null, sameKeys: outcome.sameKeys ?? null } };
    } else if (
      rounds.length === 1
      && rejected
      && !stoppedExplicitly
      && state.lastKind !== "manual"
      && (effectiveBudget(state) === null || usage.autoUsed < effectiveBudget(state))
      && receipt.reviewedBodySha256
      && receipt.reviewedBodySha256 !== planSha256
    ) {
      progress = {
        allow: true,
        reason: "PLAN_UPDATED_AFTER_R1_REJECT",
        boundTo: {
          ...boundTo,
          reservedKeys: null,
          nextKeys: null,
          sameKeys: null,
          currentSha: planSha256,
        },
      };
    } else {
      // No next-round review result is bound yet.  A new review must not be
      // launched and the automatic budget must not be charged until that
      // result exists; the owner can authorize the next review manually.
      progress = { allow: false, reason: "NO_REVIEW_RESULT", boundTo: { ...boundTo, reservedKeys: null, nextKeys: null, sameKeys: null } };
    }
  }

  // Explicit stops and a rejection without a verified fix need the owner.
  // A rejected (or inconclusive) manual round is terminal for the automatic
  // budget: the one owner-authorized review was the last attempt.
  const manualRoundRejected = state.lastKind === "manual"
    && receipt
    && receipt.status !== "APPROVED"
    && state.status !== "stopped"
    && !progress?.allow;
  if (manualRoundRejected) {
    logGate({ event: "manual-rejected", status: receipt.status, reason: receipt.reason ?? null });
    const code = `PRC_MANUAL_${receipt.status === "CHANGES_REQUESTED" ? "REJECTED" : "INCONCLUSIVE"}_AUTO_BLOCKED`;
    // Automatic retries stay blocked.  A new stop revision still gets its own
    // approval question; the previous approval cannot be reused because the
    // question id and owner-event ledger are bound to this revision.
    if (state.stopRevision !== state.revision) {
      const resumed = tryOwnerResume({
        e, sessionId, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt,
        displayMap: reservationMap,
      });
      if (resumed.ok) return { kind: "force", prompt: promptFor(resumed.state, ledger) };
      return denyWithNotice(`${code}_${resumed.reason}`, resumed.notice ?? notice);
    }
    return denyWithNotice(code, notice);
  }
  if (stoppedExplicitly) {
    const resumed = tryOwnerResume({
      e, sessionId, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt,
      displayMap: reservationMap,
    });
    if (resumed.ok) return { kind: "force", prompt: promptFor(resumed.state, ledger) };
    return denyWithNotice(`PRC_STOPPED_${resumed.reason}`, resumed.notice ?? notice);
  }
  if (effectiveBudget(state) !== null && usage.autoUsed >= effectiveBudget(state)) {
    const resumed = tryOwnerResume({
      e, sessionId, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt,
      displayMap: reservationMap,
    });
    if (resumed.ok) return { kind: "force", prompt: promptFor(resumed.state, ledger) };
    return denyWithNotice(`PRC_BUDGET_EXHAUSTED_${resumed.reason}`, resumed.notice ?? notice);
  }
  if (rejected && !progress.allow) {
    const resumed = tryOwnerResume({
      e, sessionId, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt,
      displayMap: reservationMap,
    });
    if (resumed.ok) return { kind: "force", prompt: promptFor(resumed.state, ledger) };
    logGate({ event: "no-progress", reason: progress.reason, boundTo: progress.boundTo });
    const code = progress.reason === "NO_REVIEW_RESULT"
      ? "PRC_NO_REVIEW_RESULT"
      : progress.reason === "OSCILLATION"
        ? "PRC_NO_PROGRESS_OSCILLATION"
      : progress.reason === "SAME_BLOCKER"
        ? "PRC_NO_PROGRESS_SAME_BLOCKER"
        : resumed.reason === "RESUME_HASH_NOT_BOUND"
          ? "PRC_NO_PROGRESS_RESUME_HASH_NOT_BOUND"
          : `PRC_NO_PROGRESS_${progress.reason}`;
    return denyWithNotice(code, resumed.notice ?? notice);
  }
  if (rejected && progress.allow) {
    logGate({ event: "progress", reason: progress.reason, boundTo: progress.boundTo });
  }

  if (usage.autoUsed >= 1 && !progress?.allow) {
    const resumed = tryOwnerResume({
      e, sessionId, state, stateRoot, workspaceId, workspaceRoot, absolute, planSha256, receipt,
      displayMap: reservationMap,
    });
    if (resumed.ok) return { kind: "force", prompt: promptFor(resumed.state, ledger) };
    const reason = progress?.reason === "NO_REVIEW_RESULT"
      ? "PRC_NO_REVIEW_RESULT"
      : resumed.reason === "RESUME_HASH_NOT_BOUND"
        ? "PRC_NO_PROGRESS_RESUME_HASH_NOT_BOUND"
        : `PRC_NO_PROGRESS_${progress?.reason ?? "NO_BOUND_RECEIPT"}`;
    return denyWithNotice(reason, resumed.notice ?? notice);
  }

  let snapshot;
  try {
    snapshot = captureReviewedSnapshot({ stateRoot, planPath: absolute, planBytes });
  } catch (error) {
    return deny(`PRC_SNAPSHOT_${error instanceof Error ? error.message : "FAILED"}`);
  }
  const launchKey = `${sessionId ?? "host"}:${state.revision}:${planSha256}`;
  const result = reserve({
    root: stateRoot,
    workspaceId,
    workspaceRoot,
    planPath: absolute,
    planSha256,
    roundNo: reviewRoundNo(ledger),
    launchKey,
    expectedRevision: state.revision,
    reviewedBodySha256: snapshot.reviewedBodySha256,
    reviewedSnapshotRef: snapshot.reviewedSnapshotRef,
    displayMap: reservationMap,
  });
  if (!result.ok) {
    logGate({ event: "reserve-denied", reason: result.reason, launchKey });
    return denyWithNotice(`PRC_${result.reason}`, notice);
  }
  const prompt = promptFor(result.state, ledger);
  logGate({
    event: "allow",
    key,
    launchKey,
    roundNo: result.state.roundNo,
    reviewedBodySha256: snapshot.reviewedBodySha256,
  });
  logGate({
    event: "round-prompt",
    roundNo: result.state.roundNo,
    openBlockers: ledger ? ledger.openKeys().length : 0,
  });
  return { kind: "force", prompt };
}

export function handoff(e, t, n, r) {
  if (REVIEW_ROLES.has(String(t))) return undefined;
  const prompt = typeof n === "string"
    ? n
    : n && typeof n === "object" && typeof n.prompt === "string"
      ? n.prompt
      : "";
  if (!prompt || !EXECUTOR_PROMPT.test(prompt)) return undefined;
  const planPath = planPathFromPrompt(prompt);
  if (!planPath) return undefined;
  const stateRoot = resolveStateRoot();
  if (!stateRoot) return undefined;
  const workspaceRoot = resolve(process.env.PRC_WORKSPACE_ROOT ?? process.cwd());
  const workspaceId = process.env.PRC_WORKSPACE_ID ?? workspaceRoot;
  const absolute = resolve(workspaceRoot, planPath);
  let currentSha;
  try {
    currentSha = readPlanBundle(absolute).sha256;
  } catch {
    currentSha = null;
  }
  let state;
  try {
    const key = logicalKey({ workspaceId, workspaceRoot, planPath: absolute }).key;
    state = readState(stateRoot, key);
  } catch {
    state = null;
  }
  const status = resolveHandoff({
    agentDir: agentDir(),
    stateRoot,
    state,
    planPath: absolute,
    currentSha,
    parentSessionId: parentSessionId(e, r),
    workspaceRoot,
  });
  logGate({
    event: "handoff",
    status: status.reviewStatus,
    reason: status.reason ?? null,
    receipt: status.receiptId ?? null,
    taskId: status.receipt?.taskId ?? null,
    reviewedBodySha256: status.receipt?.reviewedBodySha256 ?? null,
    currentSha,
  });
  const ownerNotice = status.receipt
    ? noticeFor({ receipt: status.receipt, state, reviewStatus: status.reviewStatus, workspaceRoot })
    : null;
  const notice = handoffNotice(status, absolute);
  const body = ownerNotice ? `${ownerNotice}\n${notice}` : notice;
  return typeof n === "string" ? `${body}\n${n}` : { ...n, prompt: `${body}\n${n.prompt}` };
}
