// A component of a native plugin the host hasn't loaded (engine #480; the engine's docs/scripting-lua.html, "A missing
// plugin"): the host keeps its saved data and describes no fields, so the inspector lists the values of GetEntity as they
// are, read-only. Pure rules, no DOM.
import type { JsonObject } from "../shared/api"
import { isObject } from "./inspector-fields"

/** "<plugin>.<component>": the type name of a plugin's component. No engine or script component type has a dot */
const PluginType = /^([A-Za-z0-9_-]{1,64})\.([A-Za-z_][A-Za-z0-9_]{0,63})$/

/** The keys of a component's data that every component has: the card's header shows what of them it shows */
const CommonKeys = new Set(["uuid", "isActive"])

/** The most values listed, which is also the most the host describes of a missing component */
export const MaxSavedValues = 256
/** The most characters of a name or a value shown */
export const MaxSavedText = 1000

/** Saved data as one line of text: a control character becomes "?", and a long one is cut */
function line(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]/g, "?")
  return flat.length > MaxSavedText ? flat.slice(0, MaxSavedText) + "..." : flat
}

export function pluginComponentOf(type: string): { plugin: string; component: string } | null {
  const match = PluginType.exec(type)
  return match ? { plugin: match[1], component: match[2] } : null
}

/** A saved value as one line: a vector or colour as "x: 1, y: 2", anything else as JSON, text as it is */
export function savedValueText(value: unknown): string {
  if (typeof value === "string") return line(value)
  if (isObject(value)) {
    const entries = Object.entries(value)
    if (entries.length > 0 && entries.every(([, part]) => typeof part === "number")) {
      return line(entries.map(([name, part]) => `${name}: ${part}`).join(", "))
    }
  }
  return line(JSON.stringify(value) ?? "")
}

/** The component's own saved values in the data's order, and how many were left off the list */
export function savedValues(values: JsonObject): { rows: Array<{ name: string; text: string }>; omitted: number } {
  const names = Object.keys(values).filter((name) => !CommonKeys.has(name))
  return {
    rows: names.slice(0, MaxSavedValues).map((name) => ({ name: line(name), text: savedValueText(values[name]) })),
    omitted: Math.max(0, names.length - MaxSavedValues),
  }
}
