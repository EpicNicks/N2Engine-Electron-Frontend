// Native plugins in the page: the strip under the toolbar when a project's plugins are off or a game left some out, and
// the Native plugins section of Project Settings, with the way to change the answer (the main process asks, in its own
// dialog; the page passes no answer). The words are plugins-state.ts's. Names and reasons are the project's and the
// host's text: shown as text only.
import { useState } from "preact/hooks"
import type { PluginsInfo } from "../protocol/protocol.generated"
import type { BuildDiagnostic } from "../shared/api"
import { type PluginBuildModel, RemotePluginsNote, placeOf } from "./plugin-build-state"
import { PluginStore } from "./plugin-store-ui"
import { leftOut, pluginNotice } from "./plugins-state"
import type { SectionProps } from "./project-settings-sections"
import { useApp } from "./ui"

/** Under the toolbar; dismissal belongs to one notice of one host launch of one project */
export function PluginsBanner() {
  const { store, play } = useApp()
  const [dismissedFor, setDismissedFor] = useState<string | null>(null)
  const host = store.host.value
  const connected = store.connected.value
  const notice = pluginNotice({
    mode: host.mode,
    trust: store.pluginTrust.value,
    supported: connected ? store.pluginsSupported.value : null,
    hostReport: store.hostPlugins.value,
    play: play.state.value,
  })
  if (notice === null) return null
  const key = `${host.launch}|${host.projectPath ?? ""}|${notice.key}`
  if (dismissedFor === key) return null
  return (
    <div class="extension-banner plugins-banner" role="status">
      <span>{notice.text}</span>
      {notice.canRestart && (
        <button type="button" onClick={() => void store.restartHost()} disabled={store.busy.value !== null}>
          Restart host
        </button>
      )}
      {notice.canReview && (
        <button type="button" onClick={() => void store.reviewPluginTrust()} disabled={store.busy.value !== null}>
          Plugin permission...
        </button>
      )}
      <button type="button" class="secondary" aria-label="Dismiss" onClick={() => setDismissedFor(key)}>
        ×
      </button>
    </div>
  )
}

function Report({ title, report }: { title: string; report: PluginsInfo }) {
  return (
    <>
      <div class="ps-facts">
        <span>{title}</span>
        {report.listError ?? (report.gate === "open" ? "Loads plugins" : report.reason)}
      </div>
      {report.gate === "open" && (
        <ul class="ext-files" aria-label={`${title}: plugins`}>
          {report.plugins
            .filter((p) => p.loaded)
            .map((p) => (
              <li key={p.name}>
                {p.name} {p.version}: loaded
              </li>
            ))}
          {leftOut(report).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </>
  )
}

function Message({ found, model }: { found: BuildDiagnostic; model: PluginBuildModel }) {
  const place = placeOf(found)
  return (
    <li class={`plugin-message ${found.severity}`}>
      {place === "" ? (
        <span>{found.plugin}</span>
      ) : (
        <button type="button" class="plugin-place" title="Open the file" onClick={() => model.open(found)}>
          {place}
        </button>
      )}
      : {found.severity}
      {found.code === undefined ? "" : ` ${found.code}`}: {found.message}
    </li>
  )
}

/** Building the plugins, what the compilers said, and the restart that loads the new version */
function PluginBuild() {
  const { store, pluginBuild: model } = useApp()
  const running = model.state.value.status === "running"
  const working = running || model.working.value
  const messages = model.diagnostics.value
  const log = model.log.value
  return (
    <div class="plugin-build">
      <h4>Build</h4>
      <p class="ps-intro">
        Builds every plugin that has a CMakeLists.txt (C#, C or C++) into its bin folder, then starts the editor's host
        again, which loads it. The open scene comes back with its unsaved changes, the selection and the camera; the
        undo history does not.
      </p>
      <div class="ps-buttons">
        <button type="button" onClick={() => void model.buildAndReload()} disabled={working || store.busy.value !== null}>
          Build and reload
        </button>
        {running && (
          <button type="button" class="secondary" onClick={() => model.cancel()}>
            Cancel
          </button>
        )}
        {model.pendingRestart.value && !working && (
          <button type="button" onClick={() => void model.reload()} disabled={store.busy.value !== null}>
            Restart host
          </button>
        )}
      </div>
      <p class="ps-note" role="status">
        {model.summary.value}
      </p>
      {messages.length > 0 && (
        <ul class="plugin-messages" aria-label="Compiler messages">
          {messages.map((found, i) => (
            <Message key={i} found={found} model={model} />
          ))}
        </ul>
      )}
      {log.length > 0 && (
        <details>
          <summary>Build log</summary>
          <pre class="plugin-log">{log.join("\n")}</pre>
        </details>
      )}
    </div>
  )
}

/** The Native plugins section of Project Settings */
export function PluginsSection(_props: SectionProps) {
  const { store, play } = useApp()
  const local = store.host.value.mode === "local"
  const trust = store.pluginTrust.value
  const hostReport = store.hostPlugins.value
  const gameReport = play.state.value.plugins ?? null
  const supported = store.pluginsSupported.value
  const busy = store.busy.value !== null

  if (!local) {
    return (
      <div class="ext-trust">
        <p class="ps-intro">
          Whether a remote host loads native plugins is its operator's choice, made on its command line
          (--allow-plugins). The editor shows what the host reports and never turns it on.
        </p>
        <p class="ps-intro">{RemotePluginsNote}</p>
        {!store.connected.value ? (
          <p class="ps-intro">Not connected.</p>
        ) : !supported ? (
          <p class="ps-intro">This host is older than protocol 1.37.0, which added native plugins.</p>
        ) : hostReport === null ? (
          <p class="ps-intro">The host reported nothing (it may have no project).</p>
        ) : (
          <>
            <div class="ps-facts">
              <span>Started with --allow-plugins</span>
              {hostReport.allowed ? "Yes" : "No"}
            </div>
            <Report title="Remote host" report={hostReport} />
            {hostReport.gate !== "open" && hostReport.plugins.length > 0 && (
              <ul class="ext-files" aria-label="Listed plugins">
                {hostReport.plugins.map((p) => (
                  <li key={p.name}>{p.name}: not loaded</li>
                ))}
              </ul>
            )}
          </>
        )}
        {store.connected.value &&
          (store.pluginStoreSupported.value ? (
            store.hostRole.value === "admin" ? <PluginStore /> : <p class="ps-intro">Only an admin of the host can add or remove its plugins.</p>
          ) : (
            <p class="ps-intro">This host is older than protocol 1.53.0, which lets an editor add and remove its plugins.</p>
          ))}
      </div>
    )
  }

  if (trust === null) {
    return (
      <div class="ext-trust">
        <p class="ps-intro">
          This project lists no native plugins (build.plugins in project.n2proj, as the editor read it when it last started
          a host).
        </p>
        <PluginStore />
      </div>
    )
  }

  return (
    <div class="ext-trust">
      <p class="ps-intro">
        Native plugins are program code that runs inside the host with your account's full rights. The editor starts
        hosts with --allow-plugins only after you allowed them for this project in this folder. The answer is kept in
        this editor's user data, not in the project. It is asked again when the plugin list changes, not when the
        library files do.
        The editor's host loads them too, so that what they add exists in the editor, but calls none of
        their functions; a game runs them. Changing the answer restarts the editor's host.
      </p>
      {trust.listError !== undefined ? (
        <p class="ps-field-error" role="alert">
          {trust.listError}
        </p>
      ) : (
        <>
          <div class="ps-facts">
            <span>Your answer</span>
            {trust.answer === "allowed"
              ? "Allowed"
              : trust.answer === "declined"
                ? "Not allowed"
                : trust.listChanged === true
                  ? "None for this list (it changed since your answer)"
                  : "None yet"}
          </div>
          <ul class="ext-files" aria-label="Listed plugins">
            {trust.plugins.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          {store.connected.value && !supported && (
            <p class="ps-note">This N2EditorHost is older than protocol 1.37.0: it loads no native plugins.</p>
          )}
          <div class="ps-facts">
            <span>The editor's host</span>
            {trust.hostAllowed ? "Started with them allowed" : "Started without them"}
          </div>
          {hostReport !== null && hostReport.gate === "open" && <Report title="The editor's host" report={hostReport} />}
          {gameReport !== null && <Report title="Current or last game" report={gameReport} />}
          <div class="ps-buttons">
            <button type="button" onClick={() => void store.reviewPluginTrust()} disabled={busy}>
              Plugin permission...
            </button>
          </div>
          <PluginBuild />
        </>
      )}
      <PluginStore />
    </div>
  )
}
