// A script's field comments, `---@field name type [min..max] tooltip`, split into the parts the script editor colours.
// The engine host reads them for the inspector (protocol 1.45.0, LuaFieldAnnotations.cpp) line by line from the text, so
// this reads them the same way: a line it would ignore is left looking like any comment.

export type AnnotationPart = "tag" | "name" | "type" | "range"
export interface AnnotationSpan { from: number; to: number; part: AnnotationPart }

const head = /^([ \t\r]*)(---@field)([ \t\r]+(?:(?:public|private|protected|package)(?![A-Za-z0-9_])[ \t\r]*)?)([A-Za-z0-9_]+)(\??[ \t\r]+)/
const option = `(?:"[^"]*"|'[^']*'|nil)`
const optionList = new RegExp(`^(?=["'])${option}(?:[ \\t\\r]*\\|[ \\t\\r]*${option})*`)
const typeName = /^[A-Za-z0-9_]+\??(?:\|nil)?/
const decimal = /^[ \t]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[ \t]*$/

/** The parts of one line, as offsets into it; empty when it is not a field comment the host reads */
export function annotationSpans(line: string): AnnotationSpan[] {
  const start = head.exec(line)
  if (!start) return []
  const [matched, indent, tag, between, name] = start
  const rest = line.slice(matched.length)
  const type = (/^["']/.test(rest) ? optionList : typeName).exec(rest)?.[0]
  // Something stuck to the type (number[], table<...>) is a type the host doesn't read
  if (!type || !/^(?:[ \t\r]|$)/.test(rest.slice(type.length))) return []

  const tagFrom = indent.length
  const nameFrom = tagFrom + tag.length + between.length
  const spans: AnnotationSpan[] = [
    { from: tagFrom, to: tagFrom + tag.length, part: "tag" },
    { from: nameFrom, to: nameFrom + name.length, part: "name" },
    { from: matched.length, to: matched.length + type.length, part: "type" },
  ]
  const after = rest.slice(type.length)
  const range = /^([ \t\r]*)(\[([^\]]*?)\.\.([^\]]*)\])/.exec(after)
  if (range && decimal.test(range[3]) && decimal.test(range[4]) && Number(range[3]) <= Number(range[4])) {
    const from = matched.length + type.length + range[1].length
    spans.push({ from, to: from + range[2].length, part: "range" })
  }
  return spans
}
