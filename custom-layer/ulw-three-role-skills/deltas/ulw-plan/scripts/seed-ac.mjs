// seed-ac.mjs - acceptance criterion normalization, portable artifact path validation,
// and deterministic semantic_ac_key derivation matching Ouroboros core/seed.py.
//
// Pure Node ESM: imports only ./seed-json.mjs. Verify commands are strictly inert data
// and are never executed, expanded, or rewritten.

import { SeedError, assertValidString, canonicalJson, sha256 } from "./seed-json.mjs"

export const MAX_AC_ARTIFACTS = 253
export const MAX_AC_ARTIFACT_BYTES = 255
export const MAX_AC_ARTIFACT_CHARS = 2038
export const MAX_AC_CONTRACT_CODE_POINTS = 64_000

const OUTPUT_ASSERTION_PROSE_RE =
  /^(?:exit\s*(?:code|status)?\s*0|returns?\s*0|success|succeeds|passed|passes|ok exit|no errors?)$/i
const EXPECTED_ARTIFACT_DELIMITER_RE = /,\s+/
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"|?*]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

const WINDOWS_RESERVED_STEMS = new Set([
  "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  "COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³",
])

const fail = (code, msg) => {
  throw new SeedError(code, msg)
}

function isNoneSentinel(value) {
  return value.replace(/^ +| +$/g, "").toUpperCase() === "NONE"
}

function codePointLength(str) {
  let count = 0
  for (let i = 0; i < str.length; i++) {
    const cu = str.charCodeAt(i)
    if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    count++
  }
  return count
}

function normalizeOptionalText(value, fieldName) {
  if (value === undefined || value === null) return null
  assertValidString(value, "INVALID_CRITERION", fieldName)
  const trimmed = value.trim()
  return !trimmed || isNoneSentinel(trimmed) ? null : trimmed
}

function checkWindowsComponent(component) {
  if (component.endsWith(" ") || component.endsWith(".")) {
    fail("ARTIFACT_INVALID", `Artifact component ends with space or dot: ${JSON.stringify(component)}`)
  }
  if (WINDOWS_FORBIDDEN_CHAR_RE.test(component)) {
    fail("ARTIFACT_INVALID", `Artifact component has Windows-forbidden char: ${JSON.stringify(component)}`)
  }
  const dotIdx = component.indexOf(".")
  const stem = (dotIdx === -1 ? component : component.slice(0, dotIdx)).replace(/ +$/, "").toUpperCase()
  if (WINDOWS_RESERVED_STEMS.has(stem)) {
    fail("ARTIFACT_RESERVED", `Artifact component uses Windows-reserved stem: ${JSON.stringify(component)}`)
  }
}

export function validateArtifact(artifact) {
  assertValidString(artifact, "ARTIFACT_INVALID", "Artifact path")
  if (!artifact) fail("ARTIFACT_INVALID", "Artifact path cannot be empty")
  if (isNoneSentinel(artifact)) {
    fail("ARTIFACT_INVALID", "Artifact contains NONE mixed with paths; use NONE only as the entire field")
  }
  if (artifact.includes("\\")) fail("ARTIFACT_INVALID", "Artifact path contains backslash; use POSIX '/'")
  if (artifact.includes(",")) fail("ARTIFACT_INVALID", "Artifact path contains a comma")
  if (artifact.startsWith("/") || WINDOWS_DRIVE_RE.test(artifact)) {
    fail("ARTIFACT_INVALID", "Artifact path is absolute or includes a drive prefix")
  }
  if (codePointLength(artifact) > MAX_AC_ARTIFACT_CHARS) {
    fail("ARTIFACT_TOO_LONG", `Artifact path exceeds ${MAX_AC_ARTIFACT_CHARS} code points`)
  }

  const parts = artifact.split("/").filter((seg) => seg !== "" && seg !== ".")
  if (parts.length === 0) fail("ARTIFACT_INVALID", "Artifact path resolves to the workspace root")
  if (parts.includes("..")) fail("ARTIFACT_INVALID", "Artifact path escapes workspace via '..'")

  for (const part of parts) {
    checkWindowsComponent(part)
    const segBytes = Buffer.byteLength(part, "utf8")
    if (segBytes > MAX_AC_ARTIFACT_BYTES) {
      fail("ARTIFACT_TOO_LONG", `Artifact segment exceeds ${MAX_AC_ARTIFACT_BYTES} UTF-8 bytes (${segBytes})`)
    }
  }

  const totalBytes = Buffer.byteLength(parts.join("/"), "utf8")
  if (totalBytes > MAX_AC_ARTIFACT_BYTES) {
    fail("ARTIFACT_TOO_LONG", `Artifact path exceeds ${MAX_AC_ARTIFACT_BYTES} UTF-8 bytes (${totalBytes})`)
  }
  if (/\s/u.test(artifact) && !artifact.includes("/")) {
    fail("ARTIFACT_INVALID", "Top-level artifact path with spaces must be prefixed with ./")
  }
  return artifact
}

function parseExpectedArtifacts(value) {
  if (value === undefined || value === null) return []
  let rawItems
  if (typeof value === "string") {
    assertValidString(value, "ARTIFACT_INVALID", "expected_artifacts")
    const stripped = value.replace(/^ +| +$/g, "")
    if (!stripped || isNoneSentinel(stripped)) return []
    rawItems = value.split(EXPECTED_ARTIFACT_DELIMITER_RE).map((item) => item.replace(/^ +| +$/g, ""))
  } else if (Array.isArray(value)) {
    rawItems = value
  } else {
    fail("ARTIFACT_INVALID", "expected_artifacts must be an array of strings or NONE")
  }
  if (rawItems.length > MAX_AC_ARTIFACTS) {
    fail("AC_CONTRACT_LIMIT", `expected_artifacts exceeds limit of ${MAX_AC_ARTIFACTS} (${rawItems.length})`)
  }
  return rawItems.map((item) => validateArtifact(item))
}

function resolveExemptionReason(criterion) {
  const newVal = Object.hasOwn(criterion, "verification_exempt_reason")
    ? normalizeOptionalText(criterion.verification_exempt_reason, "verification_exempt_reason")
    : null
  const legacyVal = Object.hasOwn(criterion, "verify_exemption_reason")
    ? normalizeOptionalText(criterion.verify_exemption_reason, "verify_exemption_reason")
    : null
  if (newVal !== null && legacyVal !== null && newVal !== legacyVal) {
    fail("INVALID_CRITERION", "Conflicting verification_exempt_reason and verify_exemption_reason values")
  }
  return newVal ?? legacyVal
}

export function normalizeCriterion(criterion) {
  if (typeof criterion === "string") {
    assertValidString(criterion, "INVALID_CRITERION", "description")
    const description = criterion.trim()
    if (!description) fail("INVALID_CRITERION", "Acceptance criterion description cannot be empty")
    return Object.freeze({
      description,
      verify_command: null,
      expected_artifacts: Object.freeze([]),
      output_assertion: null,
      verification_exempt_reason: null,
    })
  }
  if (criterion === null || typeof criterion !== "object" || Array.isArray(criterion)) {
    fail("INVALID_CRITERION", "Acceptance criterion must be an object or string")
  }

  assertValidString(criterion.description, "INVALID_CRITERION", "description")
  const description = criterion.description.trim()
  if (!description) fail("INVALID_CRITERION", "Acceptance criterion description cannot be empty")

  const verifyCommand = normalizeOptionalText(criterion.verify_command, "verify_command")
  const exemptionReason = resolveExemptionReason(criterion)
  if (verifyCommand !== null && exemptionReason !== null) {
    fail("AC_VERIFY_CONFLICT", "verify_command and verification_exempt_reason are mutually exclusive")
  }

  const outputAssertion = normalizeOptionalText(criterion.output_assertion, "output_assertion")
  if (outputAssertion !== null) {
    if (verifyCommand === null) fail("AC_ASSERTION_REQUIRES_COMMAND", "output_assertion requires verify_command")
    if (OUTPUT_ASSERTION_PROSE_RE.test(outputAssertion)) {
      fail("AC_ASSERTION_NOT_LITERAL", "output_assertion must be a literal output substring, not exit prose")
    }
  }

  const expectedArtifacts = parseExpectedArtifacts(criterion.expected_artifacts)
  let contractCodePoints =
    (verifyCommand === null ? 0 : codePointLength(verifyCommand)) +
    (outputAssertion === null ? 0 : codePointLength(outputAssertion))
  for (const artifact of expectedArtifacts) contractCodePoints += codePointLength(artifact)
  if (contractCodePoints > MAX_AC_CONTRACT_CODE_POINTS) {
    fail("AC_CONTRACT_LIMIT", `Success contract exceeds ${MAX_AC_CONTRACT_CODE_POINTS} code points (${contractCodePoints})`)
  }

  return Object.freeze({
    description,
    verify_command: verifyCommand,
    expected_artifacts: Object.freeze(expectedArtifacts),
    output_assertion: outputAssertion,
    verification_exempt_reason: exemptionReason,
  })
}

export function semanticAcKey(criterion) {
  const normalized = normalizeCriterion(criterion)
  const canonical = canonicalJson({
    description: normalized.description,
    expected_artifacts: normalized.expected_artifacts,
    output_assertion: normalized.output_assertion,
    verify_command: normalized.verify_command,
  })
  return `ac_${sha256(canonical).slice(0, 16)}`
}
