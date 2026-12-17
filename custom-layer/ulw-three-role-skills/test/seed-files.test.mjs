import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { atomicReplace, paths, readRegular, validateSlug, withLock } from "../deltas/ulw-plan/scripts/seed-files.mjs"

async function workspace(run) {
  const root = mkdtempSync(join(tmpdir(), "seed 작업 "))
  try {
    await run(realpathSync(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("INVALID_SLUG rejects reserved stems, -phase1, traversal and malformed names", () => {
  for (const slug of ["con", "prn", "aux", "nul", "com1", "lpt9", "a-phase1", "b-phase00", "../a", "A", "a".repeat(81), null]) {
    assert.throws(() => validateSlug(slug), { code: "INVALID_SLUG" })
  }
  assert.equal(validateSlug("a".repeat(80)), "a".repeat(80))
})

test("space + Korean workspace: CAS replaces bytes; bigint ino and nlink===1n; lock/tmp cleaned", () =>
  workspace(root => {
    const { seed, lock, draft, plan } = paths(root, "abc")
    const dir = join(root, ".omo", "drafts")
    assert.equal(seed, join(dir, "abc.seed.yaml"))
    assert.equal(draft, join(dir, "abc.md"))
    assert.equal(plan, join(root, ".omo", "plans", "abc.md"))
    assert.equal(lock, join(dir, ".abc.seed.lock"))
    assert.equal(readRegular(seed), null)
    const bytes = Buffer.from("목표: 완료\n")
    withLock(lock, () => {
      atomicReplace(seed, "old", { expectRawSha256: null })
      atomicReplace(seed, bytes, { expectRawSha256: createHash("sha256").update("old").digest("hex") })
    })
    const stat = lstatSync(seed, { bigint: true })
    assert.equal(typeof stat.ino, "bigint")
    assert.equal(stat.nlink, 1n)
    assert.deepEqual(readRegular(seed), bytes)
    assert.deepEqual(readdirSync(dir), ["abc.seed.yaml"])
  }))

test("LOCKED never steals another lock; failed operation releases only its own", () =>
  workspace(async root => {
    const { lock } = paths(root, "abc")
    await assert.rejects(withLock(lock, async () => {
      await Promise.resolve()
      assert.throws(() => withLock(lock, () => 1), { code: "LOCKED" })
      assert.deepEqual(readdirSync(dirname(lock)), [".abc.seed.lock"])
      throw new RangeError("operation failed")
    }), RangeError)
    assert.deepEqual(readdirSync(dirname(lock)), [])
  }))

test("rename fault: IO_ERROR preserves original and removes tmp and lock", () =>
  workspace(root => {
    const { draft, lock } = paths(root, "abc")
    atomicReplace(draft, "original")
    const fsOps = { renameSync() { throw new Error("rename fault") } }
    assert.throws(() => withLock(lock, () => atomicReplace(draft, "changed", { fsOps })), { code: "IO_ERROR" })
    assert.equal(readFileSync(draft, "utf8"), "original")
    assert.deepEqual(readdirSync(dirname(draft)), ["abc.md"])
  }))

test("CAS checks after fsync and keeps an intervening draft edit", () =>
  workspace(root => {
    const { draft } = paths(root, "abc")
    const fsOps = { fsyncSync(fd) {
      fsyncSync(fd)
      writeFileSync(draft, "owner")
    } }
    assert.throws(() => atomicReplace(draft, "ours", { expectRawSha256: null, fsOps }), { code: "DRAFT_CONFLICT" })
    assert.equal(readFileSync(draft, "utf8"), "owner")
    assert.deepEqual(readdirSync(dirname(draft)), ["abc.md"])
  }))

test("hardlink nlink=2n: NOT_REGULAR on read and replacement", () =>
  workspace(root => {
    const { draft } = paths(root, "abc")
    atomicReplace(draft, "original")
    linkSync(draft, join(root, "alias"))
    assert.equal(lstatSync(draft, { bigint: true }).nlink, 2n)
    assert.throws(() => readRegular(draft), { code: "NOT_REGULAR" })
    assert.throws(() => atomicReplace(draft, "changed"), { code: "NOT_REGULAR" })
    assert.equal(readFileSync(draft, "utf8"), "original")
  }))

for (const component of [".omo", ".omo/drafts", ".omo/plans"]) {
  test(`UNSAFE_PATH refuses ${component} symlink/junction even after path resolution`, () =>
    workspace(root => {
      const { draft, plan } = paths(root, "abc")
      const target = component === ".omo/plans" ? plan : draft
      const dir = join(root, component)
      const other = join(root, "other")
      mkdirSync(other)
      mkdirSync(dirname(dir), { recursive: true })
      symlinkSync(other, dir, "junction")
      assert.throws(() => paths(root, "abc"), { code: "UNSAFE_PATH" })
      assert.throws(() => readRegular(target), { code: "UNSAFE_PATH" })
      assert.throws(() => atomicReplace(target, "changed"), { code: "UNSAFE_PATH" })
      assert.deepEqual(readdirSync(other), [])
    }))
}

test("directories are NOT_REGULAR, not missing files", () =>
  workspace(root => {
    const { seed } = paths(root, "abc")
    mkdirSync(seed, { recursive: true })
    assert.throws(() => readRegular(seed), { code: "NOT_REGULAR" })
  }))
