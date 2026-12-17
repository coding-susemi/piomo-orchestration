// Seed documents have a mapping root. Only non-empty collections open a block.
const MAX_BYTES = 2097152
const MAX_DEPTH = 32
const KEY = /^[a-z][a-z0-9_]*$/

class YamlError extends Error {
  constructor(message, code = "INVALID_YAML") {
    super(message)
    this.name = "YamlError"
    this.code = code
  }
}

// Keep Number's shortest round-tripping digits, moving only the decimal point.
function decimal(value) {
  if (!Number.isFinite(value) || value < 0) throw new YamlError("Expected a nonnegative finite number")
  const [mantissa, exponent] = String(value).split("e")
  if (exponent === undefined) return mantissa
  const digits = mantissa.replace(".", "")
  const point = 1 + Number(exponent)
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`
  return digits.padEnd(point, "0")
}

function atom(value) {
  if (value === null || typeof value === "boolean") return String(value)
  if (typeof value === "number") return decimal(value)
  if (typeof value === "string") {
    if (!value.isWellFormed()) throw new YamlError("Unpaired surrogate in string")
    // Oracle rejects these code points even inside quotes, but accepts JSON escapes.
    return JSON.stringify(value).replace(/[\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
  }
  if (Array.isArray(value) && !value.length) return "[]"
  if (typeof value === "object") return null
  throw new YamlError("Unsupported YAML value")
}

export function renderYaml(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new YamlError("Expected a Seed mapping")
  }
  const lines = []
  let bytes = 0
  function block(collection, depth) {
    if (depth > MAX_DEPTH) throw new YamlError("Seed exceeds depth limit")
    const indent = "  ".repeat(depth - 1)
    function entry(marker, child) {
      const scalar = atom(child)
      const line = `${indent}${marker}${scalar === null ? "" : ` ${scalar}`}\n`
      bytes += Buffer.byteLength(line)
      if (bytes > MAX_BYTES) throw new YamlError("Seed exceeds byte limit")
      lines.push(line)
      if (scalar === null) block(child, depth + 1)
    }
    if (Array.isArray(collection)) {
      for (const child of collection) entry("-", child)
      return
    }
    const prototype = Object.getPrototypeOf(collection)
    if (prototype !== null && prototype !== Object.prototype) throw new YamlError("Expected a plain mapping")
    const keys = Object.keys(collection)
    if (!keys.length) throw new YamlError("Empty mappings are not supported")
    for (const key of keys) {
      if (!KEY.test(key)) throw new YamlError("Invalid mapping key")
      entry(`${key}:`, collection[key])
    }
  }
  block(value, 1)
  return lines.join("")
}

function parseAtom(input, row) {
  if (input === "[]") return []
  if (input === "true") return true
  if (input === "false") return false
  if (input === "null") return null
  let value
  if (input.startsWith('"')) {
    try {
      value = JSON.parse(input)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new YamlError(`Invalid quoted string at line ${row}`)
    }
  } else if (/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(input)) {
    value = Number(input)
  } else {
    throw new YamlError(`Invalid scalar at line ${row}`)
  }
  if (atom(value) !== input) throw new YamlError(`Noncanonical scalar at line ${row}`, "NONCANONICAL_YAML")
  return value
}

export function parseYaml(text, { maxBytes = MAX_BYTES, maxDepth = MAX_DEPTH } = {}) {
  if (typeof text !== "string" || Buffer.byteLength(text) > maxBytes) throw new YamlError("Invalid Seed text or size")
  if (!text || /[\t\r\ufeff]|^\n|\n\n| $/m.test(text)) {
    throw new YamlError("Invalid Seed whitespace or BOM")
  }
  const lines = text.split("\n")
  if (text.endsWith("\n")) lines.pop()
  let index = 0
  function block(depth) {
    if (depth > maxDepth) throw new YamlError("Seed exceeds depth limit")
    const indent = "  ".repeat(depth - 1)
    if (!lines[index]?.startsWith(indent)) throw new YamlError(`Missing block at line ${index + 1}`)
    const sequence = depth > 1 && lines[index].startsWith(`${indent}-`)
    const result = sequence ? [] : Object.create(null)
    while (lines[index]?.startsWith(indent)) {
      const line = lines[index++].slice(indent.length)
      const colon = line.indexOf(":")
      const key = sequence ? result.length : line.slice(0, colon)
      if (sequence ? line[0] !== "-" : colon < 1 || !KEY.test(key)) {
        throw new YamlError(`Invalid block entry at line ${index}`)
      }
      if (Object.hasOwn(result, key)) throw new YamlError(`Duplicate key at line ${index}`, "DUPLICATE_KEY")
      const rest = line.slice(sequence ? 1 : colon + 1)
      if (rest && rest[0] !== " ") throw new YamlError(`Missing separator at line ${index}`)
      result[key] = rest ? parseAtom(rest.slice(1), index) : block(depth + 1)
    }
    return result
  }
  const result = block(1)
  if (!text.endsWith("\n")) throw new YamlError("Missing final LF", "NONCANONICAL_YAML")
  return result
}
