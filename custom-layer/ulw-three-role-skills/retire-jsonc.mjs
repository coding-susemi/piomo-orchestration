// Keep trivia in the original buffer. Offsets refer only to significant tokens.
import { isDeepStrictEqual } from "node:util"
import { OverlayError } from "./overlay-core.mjs"

function requireConfig(condition, message) {
  if (!condition) throw new OverlayError("INVALID_CONFIG", message)
}

function target(path, jsonc) {
  if (!jsonc) return path.length === 1 && path[0] === "mcpServers"
  if (path.at(-1) !== "agents") return false
  if (path.length === 2) return path[0] === "[native]"
  return path[0] === "profiles" && typeof path[1] === "string" &&
    (path.length === 3 || (path.length === 4 && path[2] === "[native]"))
}

function scan(text, jsonc) {
  const token = /[ \t\r\n]+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|[{}[\],:]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y
  const parents = new Map()
  const found = []
  let cursor = jsonc && text.startsWith("\uFEFF") ? 1 : 0
  let end = cursor
  function next() {
    while (cursor < text.length) {
      const start = cursor
      token.lastIndex = start
      const match = token.exec(text)
      requireConfig(match, `Invalid config token at ${start}`)
      cursor = token.lastIndex
      const raw = match[0]
      if (/^\s/.test(raw) || (jsonc && raw.startsWith("/"))) continue
      return { raw, start, end: cursor }
    }
    return { raw: "", start: cursor }
  }
  let current = next()
  function take() {
    const old = current
    requireConfig(old.raw, "Unexpected end of config")
    end = old.end
    current = next()
    return old
  }
  function value(path) {
    requireConfig(path.length <= 128, "Config too deep")
    const first = take()
    const array = first.raw === "["
    if (!array && first.raw !== "{") return JSON.parse(first.raw)
    const close = array ? "]" : "}"
    const data = array ? [] : Object.create(null)
    let comma
    while (current.raw !== close) {
      const start = current.start
      let key = data.length
      if (!array) {
        requireConfig(current.raw.startsWith('"'), `Expected property at ${start}`)
        key = JSON.parse(take().raw)
        requireConfig(!Object.hasOwn(data, key) && take().raw === ":", `Duplicate or invalid property at ${start}`)
      }
      data[key] = value([...path, key])
      const stop = end
      const previous = comma
      comma = current.raw === "," ? take() : undefined
      if (key === "ouroboros") {
        requireConfig(target(path, jsonc), `Unexpected ouroboros key in ${JSON.stringify(path)}`)
        found.push({ path, start, stop, comma: comma ?? previous, data })
      }
      if (!comma) break
      requireConfig(jsonc || current.raw !== close, `Trailing comma at ${comma.start}`)
    }
    requireConfig(current.raw === close, `Expected ${close} at ${current.start}`)
    if (!array) parents.set(JSON.stringify(path), { at: current.start, data, comma })
    take()
    return data
  }
  requireConfig(current.raw === "{", "Expected object config")
  const data = value([])
  requireConfig(!current.raw, `Unexpected config suffix at ${current.start}`)
  return { data, parents, found }
}

function edit(text, changes) {
  return changes.sort((a, b) => b.start - a.start).reduce(
    (result, { start, stop, insert = "" }) => result.slice(0, start) + insert + result.slice(stop), text,
  )
}

export function retireConfig(text, jsonc) {
  const { data, found } = scan(text, jsonc)
  requireConfig(found.length, "Missing ouroboros registration")
  const changes = []
  const removed = found.map(({ path, start, stop, comma, data: parent }) => {
    delete parent.ouroboros
    changes.push({ start, stop })
    if (comma) changes.push({ start: comma.start, stop: comma.end })
    return { path, raw: text.slice(start, stop) }
  })
  const post = edit(text, changes)
  const after = scan(post, jsonc)
  requireConfig(!after.found.length && isDeepStrictEqual(after.data, data), "Unexpected config drift")
  return { post, removed }
}

export function restoreConfig(text, jsonc, removed) {
  const { data, found, parents } = scan(text, jsonc)
  requireConfig(!found.length, "Conflicting ouroboros registration")
  if (!removed.length) return text
  const changes = removed.map(({ path, raw }) => {
    const parent = parents.get(JSON.stringify(path))
    requireConfig(parent && target(path, jsonc), `Missing parent ${JSON.stringify(path)}`)
    const separator = Object.keys(parent.data).length && !parent.comma ? "," : ""
    return { start: parent.at, stop: parent.at, insert: separator + raw }
  })
  const restored = edit(text, changes)
  const result = scan(restored, jsonc)
  for (const entry of result.found) delete entry.data.ouroboros
  requireConfig(result.found.length === removed.length && isDeepStrictEqual(result.data, data), "Rollback drift")
  return restored
}
