// The native plugins of a project on a remote host (engine #614, protocol 1.53.0). Nothing runs on this machine: the host's own
// n2build does the work, from the plugin repository the host uses. Only a plugin's name and version are sent.
import { pluginStoreRefusal } from "../protocol/plugin-store"
import type { PluginStoreInfo } from "../protocol/protocol.generated"

/** What this needs of the engine connection (EngineClient implements it) */
export interface RemotePluginClient {
  pluginStoreStart(action: string, name: string, version: string): Promise<PluginStoreInfo>
  getPluginStore(): Promise<PluginStoreInfo>
}

export interface RemotePluginAnswer {
  result: Record<string, unknown>
  info: PluginStoreInfo
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One run on the host, to its end: n2build's result. Throws what the host says when it refuses or fails, and an AbortError when
 * `signal` ended it. When the connection is lost the host goes on; the answer is unknown then, and the error says so.
 */
export async function runOnHost(
  client: RemotePluginClient,
  action: string,
  { name = "", version = "" }: { name?: string; version?: string } = {},
  { signal, pause = () => wait(500) }: { signal?: AbortSignal; pause?: () => Promise<void> } = {}
): Promise<RemotePluginAnswer> {
  let info = await client.pluginStoreStart(action, name, version)
  const refusal = pluginStoreRefusal(info)
  if (refusal !== null) throw new Error(refusal)
  const id = info.state?.id
  let stopped = false
  for (;;) {
    const state = info.state
    if (state === undefined || state.id !== id) throw new Error("The host did not say how it ended: look at the project's plugins again")
    if (state.status === "cancelled") throw Object.assign(new Error("Stopped"), { name: "AbortError" })
    if (state.status === "succeeded") {
      if (!isObject(state.result)) throw new Error("The host's n2build did not say what it did")
      return { result: state.result, info }
    }
    if (state.status !== "running") throw new Error(state.error ?? "The host's n2build failed")
    if (signal?.aborted && !stopped) {
      stopped = true
      info = await client.pluginStoreStart("cancel", "", "")
      continue
    }
    await pause()
    info = await client.getPluginStore()
    const closed = pluginStoreRefusal(info)
    if (closed !== null) throw new Error(closed)
  }
}

/** What someone has to do on the host before the change has an effect there */
export function afterOnHost(info: PluginStoreInfo, added: boolean): string {
  if (!added) return info.loads ? "The host keeps it loaded until it is started again." : ""
  return [
    info.loads ? "The host loads it once its library is there and the host is started again." : "The host loads no plugins: whoever runs it starts it with --allow-plugins for that.",
    info.builds && info.loads ? "" : `A build on the host includes it only with ${[info.builds ? "" : "--allow-builds", info.loads ? "" : "--allow-plugins"].filter(Boolean).join(" and ")}.`,
  ].filter(Boolean).join(" ")
}
