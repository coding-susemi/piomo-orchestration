// Pure round-prompt builder for the plan-review gate.
// No I/O, no clock, no randomness: identical arguments must produce identical text.
import { basename } from "node:path";

const MAX_ITEMS = 20;

const BLOCKING_CONDITIONS = [
  "A required existing path named by the plan is broken or missing.",
  "An IS row is not mapped to a todo, or the approach cannot reach it.",
  "A fatal contradiction makes the plan impossible to execute safely.",
];

// Plan mention recognition is structural, never a character allowlist.
// - A delimited mention is one path when the whole delimited content is rooted (drive,
//   slash root, or `.omo`) with exactly one plan anchor and no Windows-invalid name
//   character or second drive colon. Inside a proven delimiter only that delimiter and
//   Windows path syntax apply; parentheses, brackets, apostrophes, backticks, Unicode,
//   spaces, and `&` are ordinary name characters. `/` and `\` are separators; `:` is the
//   drive marker. The same policy reads the anchor's filename so name characters are not
//   dropped by a second, context-free filter.
// - An unquoted mention expands to a drive root only inside one whitespace-free token.
//   A relative `.omo` mention starts at a token boundary. Outside a delimiter, quotes,
//   backticks, parentheses, and brackets are prose boundaries, not name characters.
// - An unrooted, unquoted prefix is genuinely ambiguous without a filesystem check, so
//   it is bounded at the token; an earlier segment is left untouched rather than guessed.
const PLAN_ANCHOR_RE = /\.omo[\\/]plans[\\/][^\s"<>|:?*]+\.md/gu;
const WINDOWS_INVALID_RE = /[\u0000-\u001f<>:"|?*]/u;
const MARKUP_RE = /["'`()\[\]]/u;
const TOKEN_CHAR_RE = /[^\s"'`()\[\]<>|]/u;
const DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/u;
const LINE_BREAK_RE = /\s*[\r\n\u0085\u2028\u2029\v\f]\s*/gu;
const EXPLICIT_ID_RE = /^\[?B(\d+)\]?$/u;

function normalizePath(value) {
  return String(value).replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/+$/u, "").toLowerCase();
}

function isWordChar(char) {
  return /[A-Za-z0-9]/u.test(char ?? "");
}

function isSeparator(char) {
  return char === "\\" || char === "/";
}

function isBodyChar(char) {
  return char !== undefined && !WINDOWS_INVALID_RE.test(char) && !MARKUP_RE.test(char);
}

function isTokenBoundary(text, index) {
  if (index === 0) return true;
  const before = text[index - 1];
  return /\s/u.test(before) || MARKUP_RE.test(before);
}

function isRootedContent(content) {
  return DRIVE_PREFIX_RE.test(content) || /^[\\/]/u.test(content) || /^\.omo[\\/]/u.test(content);
}

// True when `content` (already ending at the plan anchor) is one rooted path. The active
// delimiter and Windows-invalid characters are the only exclusions; punctuation that is
// legal in a Windows name stays.
function isSinglePath(content, activeDelimiter) {
  if (content.length === 0 || content !== content.trim()) return false;
  if ((content.match(/\.omo[\\/]plans[\\/]/gu) ?? []).length !== 1) return false;
  if (!isRootedContent(content)) return false;
  const body = DRIVE_PREFIX_RE.test(content) ? content.slice(2) : content;
  if (body.includes(":")) return false;
  for (const char of body) {
    if (WINDOWS_INVALID_RE.test(char) || char === activeDelimiter) return false;
  }
  return true;
}

// The nearest delimiter pair whose closer immediately follows the anchor, or null.
// The delimiters themselves stay outside the emitted span.
function delimitedContent(text, anchorStart, anchorEnd) {
  for (let index = anchorStart - 1; index >= 0; index -= 1) {
    const delimiter = text[index];
    if (delimiter !== '"' && delimiter !== "'" && delimiter !== "`") continue;
    let runLength = 1;
    if (delimiter === "`") {
      while (index - runLength >= 0 && text[index - runLength] === "`") runLength += 1;
    }
    if (text.slice(anchorEnd, anchorEnd + runLength) !== delimiter.repeat(runLength)) continue;
    return { start: index + 1, delimiter };
  }
  return null;
}

// Left edge of the mention whose anchor starts at `anchorStart`; null means the mention
// is an unrooted, unquoted prefix whose start cannot be proven, so it stays untouched.
function mentionStart(text, anchorStart, anchorEnd) {
  const delimited = delimitedContent(text, anchorStart, anchorEnd);
  if (delimited && isSinglePath(text.slice(delimited.start, anchorEnd), delimited.delimiter)) {
    return delimited.start;
  }
  const delimitedRoot = delimited !== null && isRootedContent(text.slice(delimited.start, anchorEnd));
  const before = text[anchorStart - 1];
  if (before !== "\\" && before !== "/") {
    return isTokenBoundary(text, anchorStart) ? anchorStart : null;
  }

  let extent = anchorStart;
  while (extent > 0) {
    const char = text[extent - 1];
    if (delimitedRoot) {
      if (WINDOWS_INVALID_RE.test(char) || char === delimited.delimiter) break;
    } else if (!isBodyChar(char) || /\s/u.test(char)) {
      break;
    }
    extent -= 1;
  }
  if (
    extent >= 2 &&
    text[extent - 1] === ":" &&
    /[A-Za-z]/u.test(text[extent - 2]) &&
    !isWordChar(text[extent - 3]) &&
    isSeparator(text[extent])
  ) {
    return extent - 2;
  }
  let tokenStart = anchorStart;
  while (tokenStart > 0 && TOKEN_CHAR_RE.test(text[tokenStart - 1])) tokenStart -= 1;
  return tokenStart;
}

function reduceForeignPlanPaths(text, planPath) {
  const target = normalizePath(planPath);
  let reduced = "";
  let cursor = 0;
  for (const match of text.matchAll(PLAN_ANCHOR_RE)) {
    const anchorStart = match.index;
    const anchorEnd = anchorStart + match[0].length;
    const start = mentionStart(text, anchorStart, anchorEnd);
    if (start === null || start < cursor) continue;
    const raw = text.slice(start, anchorEnd);
    reduced += text.slice(cursor, start);
    reduced += normalizePath(raw) === target ? raw : basename(raw.replaceAll("\\", "/"));
    cursor = anchorEnd;
  }
  return reduced + text.slice(cursor);
}

function explicitId(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (Number.isInteger(entry.id) && entry.id >= 1) return entry.id;
  if (typeof entry.id !== "string") return null;
  const match = EXPLICIT_ID_RE.exec(entry.id.trim());
  return match ? Number(match[1]) : null;
}

function singleLine(text) {
  return text.replace(LINE_BREAK_RE, " ").trim();
}

function itemText(entry, code) {
  const text = typeof entry === "string" ? entry : entry && typeof entry === "object" ? entry.text : null;
  if (typeof text !== "string" || text.trim().length === 0) throw new Error(code);
  return singleLine(text);
}

function prepareItems(list, planPath) {
  if (!Array.isArray(list)) throw new Error("INVALID_BLOCKERS");
  return list.map((entry) => ({
    id: explicitId(entry),
    text: reduceForeignPlanPaths(itemText(entry, "INVALID_BLOCKERS"), planPath),
  }));
}

function assertUniqueExplicitIds(preparedOpen, preparedClosed) {
  const used = new Set();
  for (const item of [...preparedOpen, ...preparedClosed]) {
    if (item.id === null) continue;
    if (used.has(item.id)) throw new Error("INVALID_BLOCKER_ID");
    used.add(item.id);
  }
  return used;
}

function assignIds(prepared, used) {
  const items = [];
  for (const item of prepared) {
    let id = item.id;
    if (id === null) {
      id = 1;
      while (used.has(id)) id += 1;
    }
    used.add(id);
    items.push({ id, text: item.text });
  }
  return items;
}

function normalizeNotes(list, planPath) {
  if (!Array.isArray(list)) throw new Error("INVALID_NOTES");
  const notes = [];
  for (const entry of list) {
    if (typeof entry !== "string") throw new Error("INVALID_NOTES");
    const note = reduceForeignPlanPaths(singleLine(entry), planPath);
    if (note.length > 0) notes.push(note);
  }
  return notes;
}

// The reservation nonce is a single opaque token, never prose.  A malformed or
// multi-line value would let the prompt carry more than the launch identity.
function normalizeLaunchNonce(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u.test(value)) {
    throw new Error("INVALID_LAUNCH_NONCE");
  }
  return value;
}

function formatItems(label, items) {
  const lines = [label];
  const shown = items.slice(0, MAX_ITEMS);
  if (shown.length === 0) lines.push("(none)");
  for (const item of shown) lines.push(`[B${item.id}] — ${item.text}`);
  if (items.length > MAX_ITEMS) lines.push(`(+${items.length - MAX_ITEMS} more)`);
  return lines;
}

function roundInstruction(roundNo) {
  if (roundNo === 1) return "Round 1: Find execution blockers by reading the plan and its referenced paths.";
  if (roundNo === 2) {
    return "Round 2: Verify each fix and its immediate consequences before looking for anything new.";
  }
  return `Round ${roundNo}: Verify the earlier fixes first, then check the rest of the plan for new fatal defects.`;
}

/**
 * Build the reviewer prompt for one convergence round.
 *
 * @param {object} input
 * @param {string} input.planPath absolute path of the reviewed plan; the only full path in the prompt
 * @param {number} input.roundNo 1-based round number
 * @param {Array<string|{id?: number|string, text: string}>} [input.openBlockers] unresolved blockers from earlier rounds
 * @param {Array<string|{id?: number|string, text: string}>} [input.closedBlockers] blockers verified as fixed
 * @param {string[]} [input.nonBlockingNotes] notes that must not block approval
 * @param {string} [input.launchNonce] reservation UUID that identifies this launch's host task
 * @returns {string}
 */
export function buildRoundPrompt({
  planPath,
  phases = [],
  roundNo,
  openBlockers = [],
  closedBlockers = [],
  nonBlockingNotes = [],
  launchNonce = null,
} = {}) {
  if (typeof planPath !== "string" || planPath.trim().length === 0) {
    throw new Error("INVALID_PLAN_PATH");
  }
  if (!Number.isInteger(roundNo) || roundNo < 1) throw new Error("INVALID_ROUND");
  const nonce = normalizeLaunchNonce(launchNonce);
  const target = planPath.trim();
  const lines = [`Review the work plan at ${target}.`, "", roundInstruction(roundNo), ""];
  if (phases.length) {
    lines.push(`Read the index and every linked sibling in order before issuing a verdict: ${phases.join(", ")}.`, "");
  }

  if (roundNo >= 2) {
    const preparedOpen = prepareItems(openBlockers, target);
    const preparedClosed = prepareItems(closedBlockers, target);
    const used = assertUniqueExplicitIds(preparedOpen, preparedClosed);
    const open = assignIds(preparedOpen, used);
    const closed = assignIds(preparedClosed, used);
    const notes = normalizeNotes(nonBlockingNotes, target);
    lines.push(
      ...formatItems("Open blockers from earlier rounds (keep these IDs; report the same defect with the same ID):", open),
    );
    if (closed.length > 0) {
      lines.push(
        "",
        ...formatItems("Closed blockers (verified fixed; re-open one with the same ID only if the fix regressed):", closed),
      );
    }
    if (notes.length > 0) {
      lines.push("", "Earlier non-blocking notes (never report these as blockers):");
      for (const note of notes.slice(0, MAX_ITEMS)) lines.push(`- ${note}`);
      if (notes.length > MAX_ITEMS) lines.push(`(+${notes.length - MAX_ITEMS} more)`);
    }
    lines.push("");
  }

  lines.push("Only these three conditions are blocking:");
  for (const condition of BLOCKING_CONDITIONS) lines.push(`- ${condition}`);
  lines.push(
    "These three conditions override any instruction to reject a plan for a missing per-item QA case. A QA gap outside these three conditions belongs in `## Non-blocking Notes`, never a rejection.",
    "Assign each blocking item a stable ID `[B1]`, `[B2]`, ... in report order; in a later round reuse the ID of the same defect instead of renumbering it.",
  );
  if (roundNo >= 2) {
    lines.push("After you verify a fix, record it as `Resolved: [B<n>]` with the same ID.");
  }
  lines.push(
    "If no blocking item remains, reply `[OKAY]` and list every other observation under `## Non-blocking Notes`.",
    "Do not restate the plan body; cite section names or line ranges only.",
  );
  // The host writes this prompt into the spawned task's spawn_spec.  The same
  // token in the task record is the deterministic launch-to-task link.
  if (nonce !== null) lines.push("", `PRC-LAUNCH: ${nonce}`);
  return lines.join("\n");
}
