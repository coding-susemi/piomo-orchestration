// Seed storage. Resolve without creating directories; only writers create parents.
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

class StorageError extends Error {
  constructor(code, cause) {
    super(code, { cause })
    this.name = "StorageError"
    this.code = code
  }
}

function io(operation) {
  try {
    return operation()
  } catch (error) {
    if (error instanceof StorageError) throw error
    throw new StorageError("IO_ERROR", error)
  }
}

export function validateSlug(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$|-phase[0-9]+$/.test(slug)) {
    throw new StorageError("INVALID_SLUG")
  }
  return slug
}

function lookup(path) {
  try {
    return fs.lstatSync(path, { bigint: true })
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

const normalized = path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path)

function checkParent(target, create = false) {
  const dir = dirname(target)
  const omo = dirname(dir)
  const root = dirname(omo)
  const rel = relative(normalized(root), normalized(dir))
  if (!isAbsolute(target) || resolve(target) !== target || isAbsolute(rel)
    || (rel !== `.omo${sep}drafts` && rel !== `.omo${sep}plans`)) {
    throw new StorageError("UNSAFE_PATH")
  }
  for (const path of [omo, dir]) {
    let stat = lookup(path)
    if (!stat && create) {
      try {
        fs.mkdirSync(path, { mode: 0o700 })
      } catch (error) {
        if (error.code !== "EEXIST") throw error
      }
      stat = lookup(path)
    }
    if (!stat && !create) return
    if (!stat?.isDirectory() || stat.isSymbolicLink() || normalized(fs.realpathSync(path)) !== normalized(path)) {
      throw new StorageError("UNSAFE_PATH")
    }
  }
}

export function paths(cwd, slug) {
  validateSlug(slug)
  return io(() => {
    const omo = join(fs.realpathSync(cwd), ".omo")
    const dir = join(omo, "drafts")
    const draft = join(dir, `${slug}.md`)
    const plan = join(omo, "plans", `${slug}.md`)
    checkParent(draft)
    checkParent(plan)
    return { draft, plan, seed: join(dir, `${slug}.seed.yaml`), lock: join(dir, `.${slug}.seed.lock`) }
  })
}

function regular(stat) {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) throw new StorageError("NOT_REGULAR")
  return stat
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

const limit = target => target.endsWith(".seed.yaml") ? 2 * 1024 ** 2 : 4 * 1024 ** 2

// A missing name is absent. Disappearance after lstat is a failed read.
export function readRegular(target, maxBytes = limit(target)) {
  return io(() => {
    checkParent(target)
    const before = lookup(target)
    if (!before) return null
    regular(before)
    if (before.size > BigInt(maxBytes)) throw new StorageError("TOO_LARGE")
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const opened = regular(fs.fstatSync(fd, { bigint: true }))
      if (!sameFile(before, opened) || before.size !== opened.size) throw new StorageError("NOT_REGULAR")
      const bytes = fs.readFileSync(fd)
      if (BigInt(bytes.length) !== opened.size) throw new StorageError("IO_ERROR")
      return bytes
    } finally {
      fs.closeSync(fd)
    }
  })
}

function removeOwned(path, identity) {
  checkParent(path)
  const current = lookup(path)
  if (current && sameFile(identity, current)) fs.unlinkSync(path)
}

// A promise-returning operation keeps its lock until settlement, too.
export function withLock(lock, operation) {
  const identity = io(() => {
    checkParent(lock, true)
    const match = /^\.(.+)\.seed\.lock$/.exec(basename(lock))
    if (!match || basename(dirname(lock)) !== "drafts") throw new StorageError("UNSAFE_PATH")
    validateSlug(match[1])
    let fd
    try {
      fd = fs.openSync(lock, "wx", 0o600)
    } catch (error) {
      if (error.code === "EEXIST") throw new StorageError("LOCKED", error)
      throw error
    }
    try {
      return fs.fstatSync(fd, { bigint: true })
    } finally {
      fs.closeSync(fd)
    }
  })
  const release = () => io(() => removeOwned(lock, identity))
  let pending = false
  try {
    const result = operation()
    if (result instanceof Promise) {
      pending = true
      return result.finally(release)
    }
    return result
  } finally {
    if (!pending) release()
  }
}

export function atomicReplace(target, bytes, { expectRawSha256, fsOps = {} } = {}) {
  return io(() => {
    const name = /^(.+)\.(md|seed\.yaml)$/.exec(basename(target))
    if (!name || basename(dirname(target)) !== "drafts") throw new StorageError("UNSAFE_PATH")
    validateSlug(name[1])
    const data = Buffer.from(bytes)
    if (data.length > limit(target)) throw new StorageError("TOO_LARGE")
    checkParent(target, true)
    const temp = `${target}.${randomUUID()}.tmp`
    const fd = fs.openSync(temp, "wx", 0o600)
    let identity
    let committed = false
    try {
      try {
        identity = fs.fstatSync(fd, { bigint: true })
        const write = fsOps.writeFileSync ?? fs.writeFileSync
        const sync = fsOps.fsyncSync ?? fs.fsyncSync
        write(fd, data)
        sync(fd)
      } finally {
        fs.closeSync(fd)
      }
      checkParent(target)
      const staged = regular(fs.lstatSync(temp, { bigint: true }))
      if (!sameFile(identity, staged) || staged.size !== BigInt(data.length)) throw new StorageError("IO_ERROR")
      const old = readRegular(target)
      if (expectRawSha256 !== undefined) {
        const hash = old === null ? null : createHash("sha256").update(old).digest("hex")
        if (hash !== expectRawSha256) throw new StorageError(name[2] === "md" ? "DRAFT_CONFLICT" : "SEED_CONFLICT")
      }
      const rename = fsOps.renameSync ?? fs.renameSync
      rename(temp, target)
      committed = true
      const stored = readRegular(target)
      if (!stored?.equals(data)) throw new StorageError("IO_ERROR")
      return stored
    } finally {
      if (!committed && identity) removeOwned(temp, identity)
    }
  })
}
