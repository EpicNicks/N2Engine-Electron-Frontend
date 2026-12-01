// What the editor says about a project's native plugins, without a DOM (protocol 1.37.0). The decision is the main
// process's (main/plugin-trust.ts) for a local project and the operator's for a remote engine; this only words what
// HostState.pluginTrust, the editor host's GetPlugins and the game's say, so it is unit tested in Node.
import type { PluginsInfo } from "../protocol/protocol.generated"
import type { HostMode, PlayState, PluginTrustState } from "../shared/api"

export interface PluginNoticeInput {
  mode: HostMode
  /** HostState.pluginTrust (local projects that list plugins) */
  trust: PluginTrustState | null
  /** Whether the connected editor host lists the plugins capability; null while not connected */
  supported: boolean | null
  /** The editor host's GetPlugins answer; null until read, and without the capability */
  hostReport: PluginsInfo | null
  play: Pick<PlayState, "status" | "plugins">
}

export interface PluginNotice {
  /** Tells one notice from another, so dismissing one doesn't hide the next */
  key: string
  text: string
  /** The user can change the answer here (a local project with plugins to ask about) */
  canReview: boolean
  /** The editor's host was started with another answer than the one recorded: a restart applies it */
  canRestart: boolean
}

/** "a, b and 3 more" */
export function pluginNames(names: readonly string[], shown: number = 5): string {
  const more = names.length - shown
  return more > 0 ? `${names.slice(0, shown).join(", ")} and ${more} more` : names.join(", ")
}

/** The plugins a report left out, each with the host's reason */
export function leftOut(report: PluginsInfo): string[] {
  return report.plugins.filter((p) => !p.loaded).map((p) => `${p.name}: ${p.reason ?? report.reason}`)
}

/** The report of the current or last game; null while there is none to speak of */
function gameReport(play: PluginNoticeInput["play"]): PluginsInfo | null {
  const shown = play.status === "playing" || play.status === "paused" || play.status === "exited"
  return shown ? (play.plugins ?? null) : null
}

const notice = (text: string, canReview: boolean, canRestart = false): PluginNotice => ({ key: text, text, canReview, canRestart })

function localNotice({ trust, supported, hostReport, play }: PluginNoticeInput): PluginNotice | null {
  if (trust === null) return null
  if (trust.listError !== undefined) {
    return notice(`Native plugins are off: this project's plugin list can't be used (${trust.listError}).`, false)
  }
  const report = gameReport(play)
  if (trust.answer !== "allowed") {
    const count = trust.plugins.length
    const subject = `This project lists ${count} native plugin${count === 1 ? "" : "s"} (${pluginNames(trust.plugins)})`
    // The answer was changed while a game that loaded them was running
    if (report?.plugins.some((p) => p.loaded)) {
      return notice(`${subject}, no longer allowed. The running game keeps what it loaded until it is stopped.`, true)
    }
    // Declined at Play (the list changed) while the editor's host had them: it keeps what it loaded until it restarts
    if (trust.hostAllowed) {
      return notice(
        `${subject}, no longer allowed. The editor's host loaded them when it started and keeps them until it is restarted.`,
        true,
        true
      )
    }
    const why =
      trust.answer === "declined"
        ? "you didn't allow them"
        : trust.listChanged === true
          ? "the plugin list changed since your answer, so it no longer holds"
          : "the editor has no recorded answer to allow them"
    return notice(`${subject}, which ${count === 1 ? "is" : "are"} off: ${why}.`, true)
  }
  if (supported === false) {
    return notice(
      "This project's native plugins don't load: this N2EditorHost is older than protocol 1.37.0 (it has no plugins).",
      false
    )
  }
  // Allowed at Play, after the editor's host started without the flag
  if (!trust.hostAllowed) {
    return notice(
      "This project's native plugins are allowed, but the editor's host was started before that and has none of them. Restart the host to load them in the editor.",
      false,
      true
    )
  }
  // The editor's own host loads them too: what it left out
  if (hostReport !== null && hostReport.listError === undefined && hostReport.gate === "open") {
    const failed = leftOut(hostReport)
    if (failed.length > 0) return notice(`The editor's host left out native plugins. ${failed.join("; ")}`, false)
  }
  if (report === null) return null
  if (report.listError !== undefined) return notice(`The game loaded no native plugin: ${report.listError}.`, false)
  if (report.gate !== "open") {
    // Allowed since the game was started: it was started without the flag
    const again = report.gate === "notAllowed" ? " Stop the game and play again to apply your answer." : ""
    return notice(`The game loaded no native plugin: ${report.reason}.${again}`, true)
  }
  const failed = leftOut(report)
  return failed.length === 0 ? null : notice(`The game left out native plugins. ${failed.join("; ")}`, false)
}

function remoteNotice({ hostReport }: PluginNoticeInput): PluginNotice | null {
  if (hostReport === null) return null
  if (hostReport.listError !== undefined) {
    return notice(`The remote host loads no native plugin: ${hostReport.listError}.`, false)
  }
  if (hostReport.plugins.length === 0) return null
  const names = pluginNames(hostReport.plugins.map((p) => p.name))
  if (hostReport.gate === "open") {
    const failed = leftOut(hostReport)
    return failed.length === 0 ? null : notice(`The remote host left out native plugins. ${failed.join("; ")}`, false)
  }
  // notAllowed, readOnly, and any gate a later host may add: closed
  return notice(
    `The remote host loads none of this project's native plugins (${names}): ${hostReport.reason}. ` +
      "Only the host's operator can change that, on its command line (--allow-plugins).",
    false
  )
}

/** What the strip under the toolbar says about native plugins; null when there is nothing to say */
export function pluginNotice(input: PluginNoticeInput): PluginNotice | null {
  return input.mode === "remote" ? remoteNotice(input) : localNotice(input)
}
