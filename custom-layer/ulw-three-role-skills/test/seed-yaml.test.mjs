import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { parseYaml, renderYaml } from "../deltas/ulw-plan/scripts/seed-yaml.mjs"

const oracle = "C:/Users/USER/.omo-stable-500/home/.omo/agent/oracle-advisor/integration/generation-000007/src/seed.mjs"
const { parseSeed, registerSeedTool } = await import(pathToFileURL(oracle).href)
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex")
const seed = {
  goal: '목표: "저장" #1',
  acceptance_criteria: ["첫 줄\n다음 줄", { id: "AC2", text: "다시 열기" }],
  flags: [[true, false, null], []],
}
const yaml = `goal: "목표: \\"저장\\" #1"
acceptance_criteria:
  - "첫 줄\\n다음 줄"
  -
    id: "AC2"
    text: "다시 열기"
flags:
  -
    - true
    - false
    - null
  - []
`

test("Korean Seed round-trips as exact LF block YAML with null-prototype maps", () => {
  const decoded = parseYaml(yaml)
  assert.deepEqual(decoded, {
    __proto__: null,
    ...seed,
    acceptance_criteria: [seed.acceptance_criteria[0], { __proto__: null, id: "AC2", text: "다시 열기" }],
  })
  assert.equal(renderYaml(decoded), yaml)
})

test("finite decimals expand without exponents and negative zero becomes zero", () => {
  const text = renderYaml({ values: [-0, 1.23e-7, 1e21, Number.MIN_VALUE, Number.MAX_VALUE] })
  assert.ok(text.startsWith("values:\n  - 0\n  - 0.000000123\n  - 1000000000000000000000\n"))
  assert.doesNotMatch(text, /\de/i)
  assert.deepEqual(parseYaml(text).values, [0, 1.23e-7, 1e21, Number.MIN_VALUE, Number.MAX_VALUE])
})

test("renderer rejects empty maps, invalid keys and unsupported leaves instead of losing data", () => {
  for (const value of [{}, { a: {} }, { a: [{}] }, { Bad: true }, { "bad-key": true }, { a: new Date(0) },
    { a: undefined }, { a: -1 }, { a: Infinity }, { a: NaN }, { a: "\ud800" }]) {
    assert.throws(() => renderYaml(value), { code: "INVALID_YAML" })
  }
})

const rejected = {
  INVALID_YAML: [
    '{"goal":"x"}\n', "{}\n", "", "goal:\n", "a:\n  -\n", "a: []\nb:\n", "a: |\n  x\n", "# comment\n",
    "a: true # comment\n", "a: >\n", "a: {}\n", "a: [1]\n", "a: &x true\n", "a: *x\n", "a: !!str true\n",
    "%YAML 1.2\n", "a: null\n---\nb: false\n", "a: word\n", "a: 'word'\n", 'a: "\\q"\n', "a: -2\n",
    "a: 1e3\n", "a: 01\n", "a: .inf\n", "a: true\n- false\n", "a:\n  - key: true\n", "a:\n    b: true\n",
    "a:\ttrue\n", "a: true\r\n", "\ufeffa: true\n", "a: true\n\n", "a: true \n", "A: true\n",
  ],
  NONCANONICAL_YAML: ['a: "x"', 'a: "\\u0078"\n', "a: 1.00\n", "a: 9007199254740993\n"],
  DUPLICATE_KEY: ["goal: true\ngoal: false\n", "a:\n  b: null\n  b: []\n"],
}
for (const [code, cases] of Object.entries(rejected)) {
  test(`parser rejects malformed or ambiguous bytes with ${code}`, () => {
    for (const text of cases) assert.throws(() => parseYaml(text), { code }, JSON.stringify(text))
  })
}

test("limits count UTF-8 bytes and block levels including the root", () => {
  const bytes = Buffer.byteLength(yaml)
  assert.equal(parseYaml(yaml, { maxBytes: bytes, maxDepth: 3 }).goal, seed.goal)
  for (const options of [{ maxBytes: bytes - 1 }, { maxDepth: 2 }]) {
    assert.throws(() => parseYaml(yaml, options), { code: "INVALID_YAML" })
  }
  assert.throws(() => parseYaml(`a: "${"x".repeat(2097152)}"\n`), { code: "INVALID_YAML" })
  const deep = Array.from({ length: 33 }, (_, i) => `${"  ".repeat(i)}a:`).join("\n")
  assert.throws(() => parseYaml(`${deep} true\n`), { code: "INVALID_YAML" })
})

test("live Oracle parseSeed reads Korean goal, AC1..AC2 and raw SHA-256", () => {
  const parsed = parseSeed(renderYaml(seed))
  assert.equal(parsed.goal, seed.goal)
  assert.deepEqual(parsed.acceptance_criteria, [
    { id: "AC1", text: "첫 줄\n다음 줄" }, { id: "AC2", text: "다시 열기" },
  ])
  assert.equal(parsed.sha256, sha256(yaml))
})

test("live registerSeedTool: stale ouroboros_generate_seed overrides supplied bytes despite seed_bound", async () => {
  const stale = renderYaml({ ...seed, goal: "이전 목표" })
  const branch = [{ type: "message", message: {
    role: "toolResult", toolName: "ouroboros_generate_seed",
    content: [{ type: "text", text: `--- Seed YAML ---\n${stale}` }],
  } }]
  const events = []
  const tools = new Map()
  registerSeedTool({ sendMessage() {} }, {
    registerTool: (tool) => tools.set(tool.name, tool),
    ledger: { state: { job: { status: "active", job_epoch: 1, job_id: "fixture" } }, append: (event) => events.push(event) },
  })
  const ctx = { sessionManager: { getBranch: () => branch } }
  const { details } = await tools.get("oracle_bind_seed").execute("bind", { seed_yaml: yaml }, undefined, undefined, ctx)
  assert.equal(details.status, "seed_bound")
  assert.equal(details.source, "tool_result")
  assert.equal(events[0].seed.hash, sha256(stale))
  assert.equal(details.hash, events[0].seed.hash)
  assert.notEqual(details.hash, sha256(yaml))
})
