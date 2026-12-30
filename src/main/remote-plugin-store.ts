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

/** The host ends a run after ten minutes itself; one that never says so is not waited for */
const MaxRun = 11 * 60_000
const MaxStop = 15_000

export interface HostRunOptions {
  signal?: AbortSignal
  /** Throws when the editor is connected elsewhere by now: called before the host is asked, and `lost` after each wait */
  still?: () => void
  lost?: () => boolean
  pause?: () => Promise<void>
  now?: () => number
}

/** The host does one thing at a time, so a second request of this editor waits for the first */
const lines = new WeakMap<RemotePluginClient, Promise<unknown>>()

/**
 * One run on the host, to its end: n2build's result. Throws what the host says when it refuses or fails, and an AbortError when
 * `signal` ended it. When the connection is lost the host goes on; the error says so for a change.
 */
export function runOnHost(client: RemotePluginClient, action: string, plugin: { name?: string; version?: string } = {}, options: HostRunOptions = {}): Promise<RemotePluginAnswer> {
  const run = (lines.get(client) ?? Promise.resolve()).then(() => runNow(client, action, plugin, options))
  lines.set(client, run.catch(() => {}))
  return run
}

async function runNow(
  client: RemotePluginClient,
  action: string,
  { name = "", version = "" }: { name?: string; version?: string },
  { signal, still = () => {}, lost = () => false, pause = () => wait(500), now = Date.now }: HostRunOptions
): Promise<RemotePluginAnswer> {
  const stoppedError = (): Error => Object.assign(new Error("Stopped"), { name: "AbortError" })
  if (signal?.aborted) throw stoppedError()
  still()
  const unknown = action === "add" || action === "remove" ? ". The host may have done it all the same: look at the project's plugins again" : ""
  let info = await client.pluginStoreStart(action, name, version)
  const refusal = pluginStoreRefusal(info)
  if (refusal !== null) throw new Error(refusal)
  const id = info.state?.id
  let deadline = now() + MaxRun
  let stopped = false
  const next = async (ask: () => Promise<PluginStoreInfo>): Promise<PluginStoreInfo> => {
    try {
      if (lost()) throw new Error("The connection to the host was lost")
      return await ask()
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)}${unknown}`)
    }
  }
  for (;;) {
    const state = info.state
    if (state === undefined || state.id !== id || state.action !== action || state.name !== name) throw new Error("The host did not say how it ended: look at the project's plugins again")
    if (state.status === "cancelled") throw stoppedError()
    if (state.status === "succeeded") {
      if (!isObject(state.result)) throw new Error("The host's n2build did not say what it did")
      if (state.result.tooLong === true) throw new Error("The host's answer is too long to be sent")
      return { result: state.result, info }
    }
    if (state.status !== "running") throw new Error(state.error ?? "The host's n2build failed")
    if (now() > deadline) throw new Error(`The host did not say how it ended${unknown}`)
    if (signal?.aborted && !stopped) {
      stopped = true
      deadline = now() + MaxStop
      info = await next(() => client.pluginStoreStart("cancel", "", ""))
      continue
    }
    await pause()
    info = await next(() => client.getPluginStore())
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
