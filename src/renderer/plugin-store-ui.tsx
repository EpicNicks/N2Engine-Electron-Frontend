// Project Settings > Native plugins, the plugins themselves: what the project has, the official list, and adding one by its
// git address (a remote project's host takes plugins of its list only). Names and descriptions are other people's text: shown as text only.
import { useEffect, useState } from "preact/hooks"
import type { ProjectPlugin } from "../shared/api"
import { useApp } from "./ui"

const States: Record<ProjectPlugin["state"], string> = {
  "as-added": "",
  changed: "changed since it was added",
  missing: "its folder is missing",
  interrupted: "a change of it was cut off: add it again, or remove it",
  "by-hand": "added by hand",
}

export function PluginStore() {
  const { store, pluginStore: model } = useApp()
  const project = store.projectPath.value
  const remote = store.remote.value
  const [form, setForm] = useState({ source: "", version: "", folder: "", name: "" })
  useEffect(() => {
    model.forget()
    if (project !== null) void model.refresh()
  }, [project])
  const working = model.working.value
  const busy = working !== null || store.busy.value !== null
  const installed = model.installed.value
  const available = model.available.value
  const field = (key: keyof typeof form, label: string, hint: string) => (
    <label class="plugin-store-field">
      <span>{label}</span>
      <input type="text" value={form[key]} placeholder={hint} spellcheck={false} disabled={busy} onInput={(e) => setForm({ ...form, [key]: e.currentTarget.value })} />
    </label>
  )
  return (
    <div class="plugin-store">
      <h4>Plugins of the project</h4>
      {installed.length === 0 ? (
        <p class="ps-note">{model.known.value ? "None." : model.error.value === null ? "Reading..." : "Unknown."}</p>
      ) : (
        <ul class="ext-files" aria-label="Plugins of the project">
          {installed.map((plugin) => {
            const update = model.updateFor(plugin)
            const state = [plugin.version, States[plugin.state], plugin.listed ? "" : "not in the project's list"].filter(Boolean).join(", ")
            return (
              <li key={plugin.name}>
                <span title={plugin.source}>
                  {plugin.name}
                  {state === "" ? "" : `: ${state}`}
                </span>
                {update !== null && (
                  <button type="button" disabled={busy} onClick={() => void model.add({ source: plugin.name, version: update })}>
                    Update to {update}...
                  </button>
                )}
                {plugin.version !== undefined && (
                  <button type="button" class="secondary" aria-label={`Remove ${plugin.name}`} disabled={busy} onClick={() => void model.remove(plugin.name)}>
                    Remove...
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      <h4>Add a plugin</h4>
      <p class="ps-intro">
        A plugin is native code with full access to {remote ? "the host's machine" : "this computer"} once it is built or loaded. Before
        anything is added, a dialog shows where it comes from and the exact commit. Adding builds and runs nothing.
        {remote ? " The host takes only plugins of its own plugin list." : ""}
      </p>
      <div class="ps-buttons">
        <button type="button" disabled={busy} onClick={() => void model.browse()}>
          {available === null ? remote ? "Show the host's plugin list" : "Show the N2Engine plugin list" : "Refresh the list"}
        </button>
      </div>
      {available !== null && (
        <ul class="ext-files" aria-label="Available plugins">
          {available.length === 0 && <li>The list is empty.</li>}
          {available.map((plugin) => (
            <li key={plugin.name}>
              <span>
                {plugin.name} {plugin.latest}
                {plugin.description === undefined ? "" : `: ${plugin.description}`} ({plugin.licence ?? "no licence named"}
                {plugin.platforms === undefined ? "" : `; ${plugin.platforms.join(", ")}`})
              </span>
              {!installed.some(({ name, state, version }) => name === plugin.name && state !== "interrupted" && (state !== "missing" || version !== undefined)) && (
                <button type="button" aria-label={`Add ${plugin.name}`} disabled={busy} onClick={() => void model.add({ source: plugin.name, version: plugin.latest })}>
                  Add...
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!remote && (
        <form
          aria-label="Add by address"
          onSubmit={(e) => {
            e.preventDefault()
            if (busy || form.source.trim() === "") return
            void model.add(form).then((added) => added && setForm({ source: "", version: "", folder: "", name: "" }))
          }}
        >
          {field("source", "Git address", "https://example.com/me/my-plugin.git")}
          {field("version", "Version", "a tag or a full commit; empty: the newest commit")}
          {field("folder", "Folder in the repository", "empty: the whole repository")}
          {field("name", "Name", "empty: as its n2plugin.json says")}
          <div class="ps-buttons">
            <button type="submit" disabled={busy || form.source.trim() === ""}>
              Add...
            </button>
          </div>
        </form>
      )}
      {model.looking.value && (
        <div class="ps-buttons">
          <button type="button" class="secondary" onClick={() => model.cancel()}>
            Cancel
          </button>
        </div>
      )}
      <p class="ps-note" role="status">
        {working ?? model.said.value}
      </p>
      {model.error.value !== null && (
        <p class="ps-field-error" role="alert">
          {model.error.value}
        </p>
      )}
    </div>
  )
}
