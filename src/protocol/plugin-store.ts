// Changing the native plugins of a project on a remote host (protocol 1.53.0, engine #614: PluginStoreStart, GetPluginStore).
// The host runs its own n2build and decides where a plugin comes from; a client names a plugin and a version.
import { OpenBuildGate } from "./remote-build"
import type { PluginStoreInfo } from "./protocol.generated"

/** The Hello capability of a host that has the two commands (whether it changes plugins is the gate) */
export const PluginStoreCapability = "pluginStore"

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export function validatePluginStoreInfo(value: unknown): PluginStoreInfo {
  if (!isObject(value)) throw new Error("The host's answer about plugins must be an object")
  const check = (object: Record<string, unknown>, type: string, keys: string[], optional = false): void => {
    for (const key of keys) {
      if (!(optional && object[key] === undefined) && typeof object[key] !== type) throw new Error(`The host's answer about plugins: ${key} must be a ${type}`)
    }
  }
  check(value, "boolean", ["allowed", "ok", "loads", "builds"])
  check(value, "string", ["gate", "reason"])
  check(value, "string", ["detail", "owner", "error"], true)
  if (value.state !== undefined) {
    if (!isObject(value.state)) throw new Error("The host's answer about plugins: state must be an object")
    check(value.state, "number", ["id"])
    check(value.state, "string", ["status", "action", "name", "version"])
    check(value.state, "string", ["error"], true)
  }
  return value as unknown as PluginStoreInfo
}

/** Why the host does not do what was asked, in its own words, or null when it does */
export function pluginStoreRefusal(info: PluginStoreInfo): string | null {
  if (info.gate !== OpenBuildGate) return [info.reason || "The host does not change plugins", info.detail].filter(Boolean).join(": ")
  return info.ok ? null : info.error ?? "The host refused"
}
