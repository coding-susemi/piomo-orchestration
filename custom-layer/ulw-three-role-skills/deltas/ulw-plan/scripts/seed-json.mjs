// seed-json.mjs - strict UTF-8, RFC 8259 JSON parser, canonical serializer, and SHA-256.
//
// Pure Node ESM: imports only node:crypto. Rejects BOM, lone surrogates,
// control/noncharacter code points in strings, duplicate decoded object keys,
// excessive byte size (>1 MiB), and nesting depth (>32). Preserves exact code
// points without NFC/NFD normalization and returns null-prototype objects.

import { createHash } from "node:crypto"

export const MAX_JSON_BYTES = 1_048_576
export const MAX_JSON_DEPTH = 32

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const HEX_4_RE = /^[0-9a-fA-F]{4}$/
const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y
const SIMPLE_ESCAPES = Object.freeze({ 0x22: '"', 0x5c: "\\", 0x2f: "/" })
const CTRL_ESCAPES = new Set([0x62, 0x66, 0x6e, 0x72, 0x74])

export class SeedError extends Error {
  constructor(code, message, detail) {
    super(message)
    this.name = "SeedError"
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

const fail = (code, msg) => {
  throw new SeedError(code, msg)
}

export function isForbiddenStringCodeUnit(cu) {
  return (
    cu <= 0x1f || (cu >= 0x7f && cu <= 0x9f) ||
    cu === 0x2028 || cu === 0x2029 || cu === 0xfeff || cu === 0xfffe || cu === 0xffff
  )
}

function checkStringUnits(value, { rejectControls, code, label }) {
  if (typeof value !== "string") fail(code, `${label} must be a string`)
  for (let i = 0; i < value.length; i++) {
    const cu = value.charCodeAt(i)
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1
      if (next < 0xdc00 || next > 0xdfff) fail(code, `${label} contains a lone high surrogate`)
      i++
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      fail(code, `${label} contains a lone low surrogate`)
    } else if (rejectControls && isForbiddenStringCodeUnit(cu)) {
      fail(code, `${label} contains forbidden character U+${cu.toString(16).toUpperCase().padStart(4, "0")}`)
    }
  }
  return value
}

export function assertValidString(value, code = "INVALID_JSON", label = "String") {
  return checkStringUnits(value, { rejectControls: true, code, label })
}

export function decodeUtf8(bytes, options = {}) {
  if (!(bytes instanceof Uint8Array)) fail("INVALID_UTF8", "Input must be a Uint8Array or Buffer")
  const maxBytes = options.maxBytes
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
    fail("TOO_LARGE", `Input exceeds ${maxBytes} bytes (${bytes.byteLength} bytes)`)
  }
  try {
    return UTF8_DECODER.decode(bytes)
  } catch (err) {
    if (err instanceof TypeError) fail("INVALID_UTF8", "Input is not valid UTF-8")
    throw err
  }
}

function compareCodePoints(a, b) {
  let ia = 0
  let ib = 0
  while (ia < a.length && ib < b.length) {
    const ca = a.codePointAt(ia)
    const cb = b.codePointAt(ib)
    if (ca !== cb) return ca < cb ? -1 : 1
    ia += ca > 0xffff ? 2 : 1
    ib += cb > 0xffff ? 2 : 1
  }
  return a.length - b.length
}

function parseJsonText(text, maxDepth) {
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) fail("INVALID_JSON", "UTF-8 BOM is not allowed")
  let pos = 0

  function skipWs() {
    while (pos < text.length) {
      const cu = text.charCodeAt(pos)
      if (cu === 0x20 || cu === 0x09 || cu === 0x0a || cu === 0x0d) pos++
      else break
    }
  }

  function readHex4() {
    const hex = text.slice(pos, pos + 4)
    if (!HEX_4_RE.test(hex)) fail("INVALID_JSON", `Invalid unicode escape at offset ${pos}`)
    pos += 4
    return Number.parseInt(hex, 16)
  }

  function readEscape() {
    if (pos >= text.length) fail("INVALID_JSON", "Unterminated escape sequence")
    const esc = text.charCodeAt(pos++)
    if (Object.hasOwn(SIMPLE_ESCAPES, esc)) return SIMPLE_ESCAPES[esc]
    if (CTRL_ESCAPES.has(esc)) fail("INVALID_JSON", "Control character escape is not allowed in JSON strings")
    if (esc !== 0x75) fail("INVALID_JSON", `Invalid escape sequence at offset ${pos - 1}`)
    const code = readHex4()
    if (code >= 0xd800 && code <= 0xdbff) {
      if (text.charCodeAt(pos) !== 0x5c || text.charCodeAt(pos + 1) !== 0x75) {
        fail("INVALID_JSON", "Lone high surrogate escape is not allowed")
      }
      pos += 2
      const low = readHex4()
      if (low < 0xdc00 || low > 0xdfff) fail("INVALID_JSON", "Invalid surrogate pair escape")
      return String.fromCharCode(code, low)
    }
    if (code >= 0xdc00 && code <= 0xdfff) fail("INVALID_JSON", "Lone low surrogate escape is not allowed")
    if (isForbiddenStringCodeUnit(code)) {
      fail("INVALID_JSON", `Forbidden escaped character U+${code.toString(16).toUpperCase().padStart(4, "0")}`)
    }
    return String.fromCharCode(code)
  }

  function parseString() {
    pos++
    let out = ""
    while (pos < text.length) {
      const cu = text.charCodeAt(pos)
      if (cu === 0x22) return (pos++, out)
      if (cu === 0x5c) {
        pos++
        out += readEscape()
      } else if (cu >= 0xd800 && cu <= 0xdbff) {
        const next = pos + 1 < text.length ? text.charCodeAt(pos + 1) : -1
        if (next < 0xdc00 || next > 0xdfff) fail("INVALID_JSON", "Lone high surrogate is not allowed")
        out += text.slice(pos, pos + 2)
        pos += 2
      } else if (cu >= 0xdc00 && cu <= 0xdfff) {
        fail("INVALID_JSON", "Lone low surrogate is not allowed")
      } else if (isForbiddenStringCodeUnit(cu)) {
        fail("INVALID_JSON", `Forbidden character U+${cu.toString(16).toUpperCase().padStart(4, "0")} in string`)
      } else {
        out += text[pos++]
      }
    }
    fail("INVALID_JSON", "Unterminated string literal")
  }

  function parseNumber() {
    NUMBER_RE.lastIndex = pos
    const match = NUMBER_RE.exec(text)
    if (!match) fail("INVALID_JSON", `Invalid number at offset ${pos}`)
    pos += match[0].length
    const num = Number(match[0])
    if (!Number.isFinite(num)) fail("INVALID_JSON", `Non-finite number: ${match[0]}`)
    return num === 0 ? 0 : num
  }

  function parseObject(depth) {
    if (depth > maxDepth) fail("INVALID_JSON", `JSON nesting depth exceeds ${maxDepth}`)
    pos++
    const obj = Object.create(null)
    skipWs()
    if (pos < text.length && text.charCodeAt(pos) === 0x7d) return (pos++, obj)
    for (;;) {
      skipWs()
      if (pos >= text.length || text.charCodeAt(pos) !== 0x22) fail("INVALID_JSON", `Expected key at offset ${pos}`)
      const key = parseString()
      if (Object.hasOwn(obj, key)) fail("DUPLICATE_KEY", `Duplicate JSON key: ${JSON.stringify(key)}`)
      skipWs()
      if (pos >= text.length || text.charCodeAt(pos) !== 0x3a) fail("INVALID_JSON", `Expected ':' at offset ${pos}`)
      pos++
      obj[key] = parseValue(depth)
      skipWs()
      if (pos >= text.length) fail("INVALID_JSON", "Unterminated object")
      const sep = text.charCodeAt(pos++)
      if (sep === 0x7d) return obj
      if (sep !== 0x2c) fail("INVALID_JSON", `Expected ',' or '}' at offset ${pos - 1}`)
    }
  }

  function parseArray(depth) {
    if (depth > maxDepth) fail("INVALID_JSON", `JSON nesting depth exceeds ${maxDepth}`)
    pos++
    const arr = []
    skipWs()
    if (pos < text.length && text.charCodeAt(pos) === 0x5d) return (pos++, arr)
    for (;;) {
      arr.push(parseValue(depth))
      skipWs()
      if (pos >= text.length) fail("INVALID_JSON", "Unterminated array")
      const sep = text.charCodeAt(pos++)
      if (sep === 0x5d) return arr
      if (sep !== 0x2c) fail("INVALID_JSON", `Expected ',' or ']' at offset ${pos - 1}`)
    }
  }

  function parseValue(depth) {
    skipWs()
    if (pos >= text.length) fail("INVALID_JSON", "Unexpected end of JSON input")
    const cu = text.charCodeAt(pos)
    if (cu === 0x7b) return parseObject(depth + 1)
    if (cu === 0x5b) return parseArray(depth + 1)
    if (cu === 0x22) return parseString()
    if (cu === 0x74 && text.startsWith("true", pos)) return (pos += 4, true)
    if (cu === 0x66 && text.startsWith("false", pos)) return (pos += 5, false)
    if (cu === 0x6e && text.startsWith("null", pos)) return (pos += 4, null)
    if (cu === 0x2d || (cu >= 0x30 && cu <= 0x39)) return parseNumber()
    fail("INVALID_JSON", `Unexpected token at offset ${pos}`)
  }

  const root = parseValue(0)
  skipWs()
  if (pos !== text.length) fail("INVALID_JSON", `Unexpected trailing content at offset ${pos}`)
  return root
}

export function parseStrictJson(input, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_JSON_BYTES
  const maxDepth = options.maxDepth ?? MAX_JSON_DEPTH
  let text
  if (input instanceof Uint8Array) {
    text = decodeUtf8(input, { maxBytes })
  } else if (typeof input === "string") {
    const byteLength = Buffer.byteLength(input, "utf8")
    if (byteLength > maxBytes) fail("TOO_LARGE", `JSON exceeds ${maxBytes} bytes (${byteLength} bytes)`)
    text = input
  } else {
    fail("INVALID_JSON", "JSON input must be a string or Uint8Array")
  }
  return parseJsonText(text, maxDepth)
}

function serializeCanonical(value, seen, depth) {
  if (value === null) return "null"
  const type = typeof value
  if (type === "boolean") return value ? "true" : "false"
  if (type === "number") {
    if (!Number.isFinite(value)) fail("INVALID_JSON", "Non-finite number in canonicalJson")
    return Object.is(value, -0) ? "0" : JSON.stringify(value)
  }
  if (type === "string") return JSON.stringify(checkStringUnits(value, { rejectControls: false, code: "INVALID_JSON", label: "String" }))
  if (type !== "object") fail("INVALID_JSON", `Unsupported value type in canonicalJson: ${type}`)
  if (depth >= MAX_JSON_DEPTH) fail("INVALID_JSON", `Serialization depth exceeds ${MAX_JSON_DEPTH}`)
  if (seen.has(value)) fail("INVALID_JSON", "Circular reference in canonicalJson")
  seen.add(value)
  try {
    if (Array.isArray(value)) return `[${value.map((x) => serializeCanonical(x, seen, depth + 1)).join(",")}]`
    const keys = Object.keys(value).sort(compareCodePoints)
    return `{${keys.map((k) => `${serializeCanonical(k, seen, depth)}:${serializeCanonical(value[k], seen, depth + 1)}`).join(",")}}`
  } finally {
    seen.delete(value)
  }
}

export function canonicalJson(value) {
  return serializeCanonical(value, new Set(), 0)
}

export function sha256(input) {
  if (typeof input === "string") return createHash("sha256").update(input, "utf8").digest("hex")
  if (input instanceof Uint8Array) return createHash("sha256").update(input).digest("hex")
  fail("INVALID_INPUT", "sha256 input must be a string or Uint8Array")
}
