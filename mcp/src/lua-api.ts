// The script API for n2_search_lua_api: a search over the declarations the editor's Lua completion uses
// (src/renderer/lua/lua-api.generated.json, made from the engine's engine-api.lua at the commit in engine-ref.txt). It is
// the engine's own text, bundled with the bridge: nothing here asks the host or reads the project.
import generated from "../../src/renderer/lua/lua-api.generated.json"

interface ApiField {
  name: string
  type: string
  description: string
}
interface ApiClass {
  name: string
  base?: string
  description: string
  fields: Record<string, ApiField>
}
interface ApiFunction {
  name: string
  owner?: string
  signature: string
  description: string
  params: ApiField[]
  returns: Array<{ type: string; description: string }>
  overloads: string[]
}
export interface LuaApiIndex {
  classes: Record<string, ApiClass>
  functions: Record<string, ApiFunction>
}

export const RuntimeApi = generated.runtime as unknown as LuaApiIndex
/** The engine commit the declarations are from */
export const LuaApiEngineRef: string = generated.engineRef

export interface ApiHit {
  kind: "class" | "function" | "field"
  name: string
  /** A function as it is called: a ":" for a method, a "." otherwise, with the types of its arguments and results */
  signature: string
  description: string
  overloads?: string[]
  /** A class's own fields and functions (only for a class the query names) */
  members?: string[]
  base?: string
}

/** "Rigidbody:AddForce(force: Vector3): boolean" */
export function signatureOf(f: ApiFunction): string {
  const open = f.signature.indexOf("(")
  const names = f.signature
    .slice(open + 1, -1)
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "")
  const args = names.map((n) => {
    const p = f.params.find((q) => q.name.replace(/\?$/, "") === n)
    return p ? `${p.name}: ${p.type}` : n
  })
  const returns = f.returns.map((r) => r.type).join(", ")
  return `${f.signature.slice(0, open)}(${args.join(", ")})${returns ? `: ${returns}` : ""}`
}

/** A function's comment, then what is said of its arguments and results */
function describe(f: ApiFunction): string {
  const lines = [f.description]
  for (const p of f.params) if (p.description) lines.push(`${p.name}: ${p.description}`)
  for (const r of f.returns) if (r.description) lines.push(`returns ${r.type}: ${r.description}`)
  return lines.filter((l) => l !== "").join("\n")
}

function membersOf(api: LuaApiIndex, name: string): string[] {
  const fields = Object.values(api.classes[name]?.fields ?? {}).map((f) => `${f.name}: ${f.type}`)
  return [...fields, ...Object.values(api.functions).filter((f) => f.owner === name).map(signatureOf)]
}

/**
 * What the query names, best first: every word of it must be in an entry's name or its text (case is ignored, and "." and
 * ":" are the same). A whole name comes first, then the last part of one, then the start of it, then names that hold the
 * words, then descriptions.
 */
export function searchLuaApi(api: LuaApiIndex, query: string): ApiHit[] {
  const plain = (text: string): string => text.toLowerCase().replace(/:/g, ".")
  const wanted = plain(query).replace(/\(.*$/, "").trim()
  const words = wanted.split(/\s+/).filter((w) => w !== "")
  if (words.length === 0) return []
  const hits: Array<{ rank: number; hit: ApiHit }> = []
  const consider = (name: string, text: string, make: (named: boolean) => ApiHit): void => {
    const n = plain(name)
    const last = n.slice(n.lastIndexOf(".") + 1)
    let rank: number
    if (n === wanted) rank = 0
    else if (last === wanted) rank = 1
    else if (last.startsWith(wanted)) rank = 2
    else if (words.every((w) => n.includes(w))) rank = 3
    else {
      const all = `${n}\n${plain(text)}`
      if (!words.every((w) => all.includes(w))) return
      rank = words.some((w) => n.includes(w)) ? 4 : 5
    }
    hits.push({ rank, hit: make(rank === 0) })
  }
  for (const c of Object.values(api.classes)) {
    consider(c.name, c.description, (named) => ({
      kind: "class",
      name: c.name,
      signature: c.base ? `${c.name} : ${c.base}` : c.name,
      description: c.description,
      ...(c.base ? { base: c.base } : {}),
      ...(named ? { members: membersOf(api, c.name) } : {}),
    }))
    for (const [key, f] of Object.entries(c.fields)) {
      consider(`${c.name}.${key}`, f.description, () => ({ kind: "field", name: `${c.name}.${key}`, signature: `${c.name}.${f.name}: ${f.type}`, description: f.description }))
    }
  }
  for (const f of Object.values(api.functions)) {
    consider(f.name, describe(f), () => ({
      kind: "function",
      name: f.name,
      signature: signatureOf(f),
      description: describe(f),
      ...(f.overloads.length > 0 ? { overloads: f.overloads } : {}),
    }))
  }
  return hits.sort((a, b) => a.rank - b.rank || a.hit.name.length - b.hit.name.length || (a.hit.name < b.hit.name ? -1 : 1)).map((h) => h.hit)
}
