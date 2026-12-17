import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  MAX_JSON_BYTES,
  MAX_JSON_DEPTH,
  SeedError,
  canonicalJson,
  decodeUtf8,
  parseStrictJson,
  sha256,
} from "../deltas/ulw-plan/scripts/seed-json.mjs"
import {
  MAX_AC_ARTIFACTS,
  MAX_AC_CONTRACT_CODE_POINTS,
  normalizeCriterion,
  semanticAcKey,
  validateArtifact,
} from "../deltas/ulw-plan/scripts/seed-ac.mjs"

function assertSeedError(fn, expectedCode, label) {
  assert.throws(
    fn,
    (err) => err instanceof SeedError && err instanceof Error && err.code === expectedCode,
    label ?? `expected SeedError with code ${expectedCode}`,
  )
}

test("decodeUtf8 decodes valid UTF-8 and rejects invalid byte sequences and oversize input", () => {
  assert.equal(decodeUtf8(Buffer.from("hello 가나다 😀", "utf8")), "hello 가나다 😀")
  assert.equal(decodeUtf8(Buffer.from("abcd", "utf8"), { maxBytes: 4 }), "abcd")

  const badInputs = [
    ["lone 0xFF", Uint8Array.from([0xff])],
    ["truncated 3-byte Korean", Uint8Array.from([0xea, 0xb0])],
    ["overlong slash", Uint8Array.from([0xc0, 0xaf])],
    ["CESU-8 surrogate U+D800", Uint8Array.from([0xed, 0xa0, 0x80])],
  ]
  for (const [label, bytes] of badInputs) {
    assertSeedError(() => decodeUtf8(bytes), "INVALID_UTF8", label)
  }
  assertSeedError(() => decodeUtf8("not-bytes"), "INVALID_UTF8", "string rejected")
  assertSeedError(() => decodeUtf8(Buffer.alloc(5, 0x61), { maxBytes: 4 }), "TOO_LARGE", "oversize")
})

test("parseStrictJson accepts valid JSON, surrogate pairs, null-proto objects, exact limits, and preserves NFC/NFD", () => {
  const parsed = parseStrictJson('{\n  "emoji": "\\uD83D\\uDE00",\n  "raw": "😀",\n  "nested": {"ok": true, "n": -0}\n}')
  assert.equal(parsed.emoji, "😀")
  assert.equal(parsed.raw, "😀")
  assert.equal(parsed.nested.ok, true)
  assert.equal(Object.is(parsed.nested.n, 0), true)
  assert.equal(Object.getPrototypeOf(parsed), null)
  assert.equal(Object.getPrototypeOf(parsed.nested), null)
  assert.equal("toString" in parsed, false)
  assert.equal(parsed.constructor, undefined)

  // NFC vs NFD remain distinct keys without normalization
  const norm = parseStrictJson('{"\\u00e9":1,"e\\u0301":2}')
  assert.equal(norm["\u00e9"], 1)
  assert.equal(norm["e\u0301"], 2)
  assert.deepEqual(Object.keys(norm), ["\u00e9", "e\u0301"])

  // Exact depth 32 and exact 1 MiB byte ceiling succeed
  const depth32 = "[".repeat(MAX_JSON_DEPTH) + "1" + "]".repeat(MAX_JSON_DEPTH)
  assert.ok(Array.isArray(parseStrictJson(depth32)))
  const exact1MiB = `"${"a".repeat(MAX_JSON_BYTES - 2)}"`
  assert.equal(Buffer.byteLength(exact1MiB, "utf8"), MAX_JSON_BYTES)
  assert.equal(parseStrictJson(exact1MiB).length, MAX_JSON_BYTES - 2)
})

test("parseStrictJson rejects duplicate decoded keys including unicode escapes and __proto__", () => {
  const cases = [
    ['{"a":1,"\\u0061":2}', "escaped duplicate a"],
    ['{"goal":"x","\\u0067oal":"y"}', "escaped duplicate goal"],
    ['{"outer":{"k":1,"\\u006b":2}}', "nested duplicate"],
    ['{"__proto__":1,"__proto__":2}', "duplicate __proto__"],
  ]
  for (const [raw, label] of cases) {
    assertSeedError(() => parseStrictJson(raw), "DUPLICATE_KEY", label)
  }
})

test("parseStrictJson rejects lone surrogates, BOM, forbidden controls, depth>32, oversize, and bad UTF-8", () => {
  const invalidJsonCases = [
    ['"\\uD800"', "escaped lone high surrogate"],
    ['"\\uDC00"', "escaped lone low surrogate"],
    ['"\\uD800\\u0041"', "high surrogate + non-surrogate"],
    ['"\\uDE00\\uD83D"', "reversed surrogate pair"],
    [`"\uD800"`, "raw lone high surrogate"],
    [`"\uDC00"`, "raw lone low surrogate"],
    ['\uFEFF{"a":1}', "leading string BOM"],
    [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]), "leading UTF-8 BOM bytes"],
    ['"\\u0000"', "escaped NUL"],
    ['"\\u001F"', "escaped US control"],
    ['"a\\nb"', "escaped LF"],
    ['"a\\rb"', "escaped CR"],
    ['"a\\tb"', "escaped TAB"],
    ['"a\\bb"', "escaped BS"],
    ['"a\\fb"', "escaped FF"],
    ['"\\u007F"', "escaped DEL"],
    ['"\\u0080"', "escaped C1 start"],
    ['"\\u009F"', "escaped C1 end"],
    ['"\\u2028"', "escaped LS"],
    ['"\\u2029"', "escaped PS"],
    ['"\\uFEFF"', "escaped FEFF inside string"],
    ['"\\uFFFE"', "escaped FFFE noncharacter"],
    ['"\\uFFFF"', "escaped FFFF noncharacter"],
    ["[".repeat(MAX_JSON_DEPTH + 1) + "1" + "]".repeat(MAX_JSON_DEPTH + 1), "depth 33"],
    ["01", "leading zero number"],
    ["+1", "leading plus number"],
    ["1e999", "non-finite overflow number"],
    ['{"a":1} trailing', "trailing garbage"],
    ["", "empty input"],
  ]
  for (const [input, label] of invalidJsonCases) {
    assertSeedError(() => parseStrictJson(input), "INVALID_JSON", label)
  }

  assertSeedError(
    () => parseStrictJson(Buffer.from([0x22, 0xff, 0x22])),
    "INVALID_UTF8",
    "bad UTF-8 bytes",
  )
  const over1MiB = `"${"a".repeat(MAX_JSON_BYTES - 1)}"`
  assert.equal(Buffer.byteLength(over1MiB, "utf8"), MAX_JSON_BYTES + 1)
  assertSeedError(() => parseStrictJson(over1MiB), "TOO_LARGE", "string > 1MiB")
  assertSeedError(() => parseStrictJson(Buffer.from(over1MiB, "utf8")), "TOO_LARGE", "bytes > 1MiB")
})

test("canonicalJson and sha256 produce deterministic UTF-8 output and reject invalid values", () => {
  assert.equal(
    canonicalJson({ z: 1, a: { b: -0, "가": "😀" } }),
    '{"a":{"b":0,"가":"😀"},"z":1}',
  )
  // Astral U+1F600 sorts after BMP U+FF00 in Unicode code point order (matching Python sort_keys=True)
  assert.equal(canonicalJson({ "\u{1F600}": 1, "\uFF00": 2 }), '{"\uFF00":2,"😀":1}')
  assert.equal(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
  assert.equal(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  assert.equal(sha256(Buffer.from("abc", "utf8")), sha256("abc"))

  const cyclic = {}
  cyclic.self = cyclic
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined, "\uD800", cyclic]) {
    assertSeedError(() => canonicalJson(bad), "INVALID_JSON")
  }
})

test("validateArtifact accepts portable relative paths including 85x가 and ./ spaced root names", () => {
  const valid = [
    "dist/app.mjs",
    "docs/User Guide.md",
    "./my report.txt",
    "가".repeat(85), // 85 * 3 = 255 UTF-8 bytes
    `./${"가".repeat(85)}`,
    `a/${"b".repeat(253)}`, // 2 + 253 = 255 UTF-8 bytes
  ]
  for (const path of valid) {
    assert.equal(validateArtifact(path), path)
  }
})

test("validateArtifact rejects Windows reserved stems, >255 UTF-8 bytes, and unsafe relative paths", () => {
  const reserved = [
    "CON", "prn.txt", "AUX.log", "dir/nul.json", "CONIN$", "conout$.txt",
    "COM1", "com9.bin", "LPT1.txt", "lpt9",
    "COM¹.txt", "com².log", "COM³", "LPT¹.md", "lpt² .txt", "LPT³.json",
  ]
  for (const path of reserved) {
    assertSeedError(() => validateArtifact(path), "ARTIFACT_RESERVED", path)
  }

  const tooLong = [
    "가".repeat(86), // 86 * 3 = 258 UTF-8 bytes
    `a/${"가".repeat(85)}`, // 2 + 255 = 257 UTF-8 bytes total
    "a".repeat(256),
    `${"./".repeat(1020)}a`, // >2038 chars
  ]
  for (const path of tooLong) {
    assertSeedError(() => validateArtifact(path), "ARTIFACT_TOO_LONG", path)
  }

  const invalid = [
    "", "NONE", " none ", "a\\b.txt", "a, b.txt", "/abs/path", "C:/win/path", "C:rel",
    ".", "./", "../escape", "a/../b", "trailing.", "trailing ", "bad:name", "bad?name",
    "my report.txt", "bad\u0000name", "bad\u007fname",
  ]
  for (const path of invalid) {
    assertSeedError(() => validateArtifact(path), "ARTIFACT_INVALID", path)
  }
})

test("normalizeCriterion enforces NONE normalization, conflicts, assertions, limits, and inert commands", () => {
  const normalized = normalizeCriterion({
    description: "  Ship CLI  ",
    verify_command: "  NONE  ",
    expected_artifacts: "NONE",
    output_assertion: "none",
    verification_exempt_reason: "  Manual visual check  ",
  })
  assert.deepEqual(normalized, {
    description: "Ship CLI",
    verify_command: null,
    expected_artifacts: [],
    output_assertion: null,
    verification_exempt_reason: "Manual visual check",
  })

  // Comma+whitespace string artifacts and literal output_assertion accepted
  const withContract = normalizeCriterion({
    description: "Build outputs exist",
    verify_command: "node --test",
    expected_artifacts: "dist/app, docs/User Guide.md",
    output_assertion: "5 passed",
    verification_exempt_reason: "NONE",
  })
  assert.deepEqual(withContract.expected_artifacts, ["dist/app", "docs/User Guide.md"])
  assert.equal(withContract.output_assertion, "5 passed")

  // Inert command: shell-like payload is stored verbatim and never executed
  const sandbox = mkdtempSync(join(tmpdir(), "ulw-seed-ac-inert-"))
  try {
    const marker = join(sandbox, "should-not-exist")
    const cmd = `$(node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'x')") && echo ok`
    const inert = normalizeCriterion({ description: "Inert command check", verify_command: cmd })
    assert.equal(inert.verify_command, cmd)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }

  // Exact artifact count (253) and code-point budget (64000 with astral emoji = 1 cp each)
  const arts253 = Array.from({ length: MAX_AC_ARTIFACTS }, (_, i) => `f${i}`)
  assert.equal(normalizeCriterion({ description: "253 files", expected_artifacts: arts253 }).expected_artifacts.length, 253)
  assertSeedError(
    () => normalizeCriterion({ description: "254 files", expected_artifacts: [...arts253, "f253"] }),
    "AC_CONTRACT_LIMIT",
  )

  const cmd64k = "😀".repeat(MAX_AC_CONTRACT_CODE_POINTS)
  assert.equal(normalizeCriterion({ description: "64k cp", verify_command: cmd64k }).verify_command, cmd64k)
  assertSeedError(
    () => normalizeCriterion({ description: "64001 cp", verify_command: `${cmd64k}a` }),
    "AC_CONTRACT_LIMIT",
  )

  // Conflict, missing verify_command, and exit-prose assertions
  assertSeedError(
    () => normalizeCriterion({ description: "Conflict", verify_command: "node --test", verification_exempt_reason: "Manual" }),
    "AC_VERIFY_CONFLICT",
  )
  assertSeedError(
    () => normalizeCriterion({ description: "Legacy conflict", verify_command: "node --test", verify_exemption_reason: "Manual" }),
    "AC_VERIFY_CONFLICT",
  )
  assertSeedError(
    () => normalizeCriterion({ description: "Missing cmd", verify_command: "NONE", output_assertion: "OK" }),
    "AC_ASSERTION_REQUIRES_COMMAND",
  )
  for (const prose of ["exit 0", "exit code 0", "exit status 0", "returns 0", "return 0", "success", "succeeds", "passed", "passes", "ok exit", "no error", "no errors"]) {
    assertSeedError(
      () => normalizeCriterion({ description: "Prose", verify_command: "node --test", output_assertion: prose }),
      "AC_ASSERTION_NOT_LITERAL",
      prose,
    )
  }
  assertSeedError(() => normalizeCriterion({ description: "   " }), "INVALID_CRITERION")
})

test("semanticAcKey matches Ouroboros core/seed.py derive_semantic_ac_key across ASCII, structured, and Unicode cases", () => {
  // Expected digests cross-verified against <O>/core/seed.py:derive_semantic_ac_key
  assert.equal(
    semanticAcKey({ description: "Tasks can be created" }),
    "ac_051d1d09e0a583a2",
  )
  assert.equal(
    semanticAcKey({
      description: "Tasks can be created",
      verify_command: "python -m pytest tests/test_tasks.py -q",
      expected_artifacts: "NONE",
      output_assertion: "NONE",
    }),
    "ac_8f7b11f5ad4738e6",
  )
  assert.equal(
    semanticAcKey({
      description: "Build outputs exist",
      verify_command: "NONE",
      expected_artifacts: ["dist/app", "docs/User Guide.md"],
      output_assertion: null,
      verification_exempt_reason: "Exemption does not change semantic_ac_key",
    }),
    "ac_5b962ccb684f9b70",
  )
  // Exemption reason and key order do not change key
  assert.equal(
    semanticAcKey({ description: "Build outputs exist", expected_artifacts: ["dist/app", "docs/User Guide.md"] }),
    "ac_5b962ccb684f9b70",
  )
  // Raw UTF-8 Korean and Emoji digests verified 1:1 against Python ouroboros.core.seed.derive_semantic_ac_key
  assert.equal(
    semanticAcKey({
      description: "한국어 기준 통과",
      verify_command: "node --test",
      expected_artifacts: ["./결과 파일.txt", "가".repeat(85)],
      output_assertion: "통과",
    }),
    "ac_f339115de3177bae",
  )
  assert.equal(
    semanticAcKey({
      description: "Emoji 😀 criterion",
      verify_command: 'node -e "console.log(1)"',
      expected_artifacts: [],
      output_assertion: "1",
    }),
    "ac_6909a7115fd6f0cf",
  )
  // Distinct NFC vs NFD keys (no normalization)
  assert.notEqual(
    semanticAcKey({ description: "caf\u00e9" }),
    semanticAcKey({ description: "cafe\u0301" }),
  )
})
