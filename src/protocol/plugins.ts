// Native plugins (protocol 1.37.0: GetPlugins). A project lists native libraries in project.n2proj's build.plugins; a
// host loads them only when it was started with --allow-plugins, only on a host that runs scripts (a play host), and
// never on a --read-only one. GetPlugins says what the host did and why. No command changes it. This holds the
// capability name and the shape check for the answer (the generated decoder only parses the JSON).
import type { PluginStatus, PluginsInfo } from "./protocol.generated"

/** The Hello capability of a host that answers GetPlugins (and loads plugins at all) */
export const PluginsCapability = "plugins"

const isString = (v: unknown): v is string => typeof v === "string"
const isBool = (v: unknown): v is boolean => typeof v === "boolean"

function isStatus(v: unknown): v is PluginStatus {
  if (typeof v !== "object" || v === null) return false
  const p = v as Record<string, unknown>
  return (
    isString(p.name) &&
    isBool(p.loaded) &&
    (p.version === undefined || isString(p.version)) &&
    (p.reason === undefined || isString(p.reason))
  )
}

/** Returns the answer when it has the documented shape; throws an Error naming the problem otherwise */
export function validatePluginsInfo(value: unknown): PluginsInfo {
  if (typeof value !== "object" || value === null) throw new Error("The plugins answer must be an object")
  const v = value as Record<string, unknown>
  if (!isBool(v.allowed)) throw new Error("The plugins answer's allowed must be a boolean")
  if (!isString(v.gate) || !isString(v.reason) || (v.listError !== undefined && !isString(v.listError))) {
    throw new Error("The plugins answer's gate, reason and listError must be strings")
  }
  if (!Array.isArray(v.plugins) || !v.plugins.every(isStatus)) {
    throw new Error("The plugins answer's plugins must be a list of plugin statuses")
  }
  return value as PluginsInfo
}
