// The Build Settings panel (build targets stage 3): the targets on the left (what n2build knows here, and any the
// project has settings for), the selected target's doctor report and settings on the right, and Build (with its options
// in a dropdown beside it), Build and Run and Cancel with the build's progress and log at the bottom. The rules are in
// build-settings-state.ts; n2build runs in the main process (main/n2build-runner.ts).
import type { ComponentChildren } from "preact"
import { useEffect, useMemo, useRef } from "preact/hooks"
import { computed } from "@preact/signals-core"
import { hasCapability } from "../protocol/extensions"
import {
  BuildArtifactsCapability,
  BuildFilesCapability,
  BuildServeCapability,
  PortForwardCapability,
  RemoteBuildCapability,
  type GameReach,
} from "../protocol/remote-build"
import {
  BuildFields,
  BuildIconCapability,
  FontAtlasesCapability,
  OldHostFontAtlasesNote,
  OldHostIconNote,
  BuildSettingsModel,
  BuildTargetsCapability,
  Choices,
  directionsOf,
  directionsText,
  iconCandidates,
  HostBuildNote,
  playerText,
  ReachHelp,
  RemoteBuildNote,
  type BuildField,
  type Direction,
  type TargetRow,
} from "./build-settings-state"
import { appPrefs } from "./prefs"
import { AssetThumb, DetailPreviewSize } from "./asset-thumb"
import type { PreviewAsset } from "./asset-previews"
import { Empty, Panel, showContextMenu, useApp } from "./ui"

/** The owner's say over builds an AI agent asks for on this host: asked each time by default, and stoppable */
function AgentBuildPolicy({ model }: { model: BuildSettingsModel }) {
  const policy = model.agentPolicy.value
  if (!policy) return null
  return (
    <div class="ps-control bs-agent-policy">
      <label>
        <input type="checkbox" checked={policy.adminsMayBuild} onChange={(e) => void model.setAgentsMayBuild((e.target as HTMLInputElement).checked)} />
        Let an AI agent build on this host without asking each time
      </label>
      <div class="ps-note">
        By default you are asked before each build an AI agent requests. Another client with an admin token that talks to the host directly does not pass through this editor and is not asked.
      </div>
      {policy.revoked && (
        <div class="ps-warning" role="status">
          Agent builds are stopped until you restore them, or this editor disconnects from the host.{" "}
          <button onClick={() => void model.restoreAgentBuilds()}>Restore</button>
        </div>
      )}
      {model.policyError.value && (
        <div class="ps-warning" role="alert">
          {model.policyError.value}
        </div>
      )}
    </div>
  )
}

/** The registered panel: the model over the editor's store, window.build and the host's commands */
export function BuildSettingsPanel() {
  const { store } = useApp()
  const model = useMemo(
    () =>
      new BuildSettingsModel({
        build: window.build,
        policy: window.build,
        getProjectInfo: () => window.engine.getProjectInfo(),
        setBuildTargets: (patch) => window.engine.setBuildTargets(patch),
        setBuildSettings: (patch) => window.engine.setBuildSettings(patch),
        connected: store.connected,
        readOnlyReason: store.readOnlyReason,
        role: store.hostRole,
        projectChangeCount: store.projectChangeCount,
        remote: store.remote,
        remoteBuilds: computed(() => hasCapability(store.serverInfo.value?.capabilities, RemoteBuildCapability)),
        remoteArtifacts: computed(() => hasCapability(store.serverInfo.value?.capabilities, BuildArtifactsCapability)),
        remoteFiles: computed(() => hasCapability(store.serverInfo.value?.capabilities, BuildFilesCapability)),
        remoteServe: computed(() => hasCapability(store.serverInfo.value?.capabilities, BuildServeCapability)),
        remoteDirect: computed(() => store.host.value.direct === true),
        remotePortForward: computed(() => hasCapability(store.serverInfo.value?.capabilities, PortForwardCapability)),
        supported: computed(() => hasCapability(store.serverInfo.value?.capabilities, BuildTargetsCapability)),
        iconSupported: computed(() => hasCapability(store.serverInfo.value?.capabilities, BuildIconCapability)),
        fontAtlasesSupported: computed(() => hasCapability(store.serverInfo.value?.capabilities, FontAtlasesCapability)),
        prefs: appPrefs().user,
        listImages: async () => iconCandidates((await window.engine.listAssets("", true)).assets),
      }),
    [store]
  )
  return <BuildSettingsView model={model} iconPreview={(asset) => <AssetThumb asset={asset} size={DetailPreviewSize} name={asset.path} />} />
}

/** Draws the chosen icon under its picker */
export type IconPreview = (asset: PreviewAsset) => ComponentChildren

const Labels: Record<BuildField, string> = {
  enabled: "Offered in this list",
  displayName: "Name on this platform",
  appId: "App id",
  version: "Version",
  buildNumber: "Build number",
  config: "Default configuration",
  pack: "Pack format",
  fontAtlases: "Font atlases in the package",
  orientations: "Orientations",
  renderer: "Renderer",
  icon: "Icon",
  "modules.physics3d": "3D physics",
  "modules.physics2d": "2D physics",
  "modules.particles": "Particles",
  "modules.softbodies": "Soft bodies",
  "modules.navigation": "Navigation",
  "modules.animation": "Animation",
  "modules.textshaping": "Arabic text shaping",
  "modules.audio": "Audio",
  "modules.ui": "UI",
  "modules.network": "Network",
  "modules.scripting": "Scripting (Lua)",
  "modules.vulkan": "Vulkan renderer",
  "modules.webgpu": "WebGPU renderer",
  "signing.profile": "Signing profile",
}

const ProjectIconHelp =
  "The game's icon on every target without its own: a square .png in the assets, 1024 pixels or more suits them all. Saved as soon as it is picked; rebuild to apply."

const Help: Partial<Record<BuildField, string>> = {
  displayName: "The executable and package name; empty: the project's name",
  orientations:
    "The ways a phone or tablet may be held (Android and iOS). Left and right are where the top of the device points. Many iPhones never turn upside down",
  appId: "com.example.game (Android and iOS)",
  version: "major.minor.patch, written into the package",
  buildNumber: "1 to 2100000000 (Android's versionCode)",
  config: "Used when the build below says Default",
  pack: "How the game's files are packaged: zip, stored (no compression; the web's default), 7z (needs 7-Zip) or the folder as it is",
  fontAtlases: "Over the project's Stored font atlases, for this target",
  icon: "This target's own icon, over the application icon: a square .png in the assets. Rebuild to apply.",
  "modules.physics3d": "Over build.modules; empty: the project's list",
  "modules.navigation": "false: navigation meshes are left out of the build; agents stand still",
  "modules.textshaping": "false leaves out joined letters and right-to-left lines (HarfBuzz and SheenBidi), which Arabic and Persian need",
  "modules.audio": "false: the audio module is left out of the build",
  "modules.ui": "false: the UI module is left out of the build",
  "modules.network": "false removes the netcode sessions (server, client, lockstep, rollback, replication) and N2Server",
  "modules.scripting": "false removes Lua: the game needs a startupScene and no .lua files",
  "modules.vulkan": "false turns the Vulkan backend off (Android and Apple build without it); the software renderer is always built",
  "modules.webgpu": "false turns the web build's WebGPU backend off; the software renderer is always built",
  "signing.profile": "The NAME of a profile in your own n2build.json. Keys and passwords never go in the project.",
}

export function BuildSettingsView({ model, iconPreview }: { model: BuildSettingsModel; iconPreview?: IconPreview }) {
  useEffect(() => model.start(), [model])
  const rows = model.visibleRows.value
  const current = model.current.value
  const location = model.location.value

  return (
    <Panel
      title="Build Settings"
      icon="📦"
      class="build-settings-panel"
      actions={
        <button
          onClick={() => {
            void model.refresh()
            void model.refreshTargets()
          }}
        >
          Refresh
        </button>
      }
    >
      {model.isRemote && (
        <div class="ps-note" role="status">
          {model.buildsOnHost ? HostBuildNote : RemoteBuildNote}
        </div>
      )}
      {model.showsAgentPolicy && <AgentBuildPolicy model={model} />}
      {model.offersFiles && <HostBuildFilesView model={model} />}
      {model.showsBuildControls && location?.problem && (
        <div class="ps-warning" role="alert">
          {location.problem}
        </div>
      )}
      {model.listError.value && (
        <div class="ps-warning" role="alert">
          Couldn't list the targets: {model.listError.value}
        </div>
      )}
      <ProjectIconView model={model} iconPreview={iconPreview} />
      <ProjectFontAtlasesView model={model} />
      <div class="ps-layout">
        <nav class="ps-list" aria-label="Build targets">
          {rows.map((row) => (
            <TargetItem key={row.name} model={model} row={row} selected={row.name === current?.name} />
          ))}
          {model.hiddenCount.value > 0 && (
            <label class="bs-show-off">
              <input
                type="checkbox"
                checked={model.showDisabled.value}
                onChange={(e) => (model.showDisabled.value = (e.target as HTMLInputElement).checked)}
              />
              Show turned-off targets ({model.hiddenCount.value})
            </label>
          )}
        </nav>
        <div class="ps-body">
          {current ? <TargetView key={current.name} model={model} row={current} iconPreview={iconPreview} /> : <Empty>No targets yet</Empty>}
        </div>
      </div>
      <BuildBar model={model} target={current} />
    </Panel>
  )
}

function TargetItem({ model, row, selected }: { model: BuildSettingsModel; row: TargetRow; selected: boolean }) {
  const report = model.doctor.value[row.name]
  const mark = !row.known ? "?" : !row.buildableHere ? "–" : report ? (report.ok ? "✓" : "✗") : ""
  return (
    <button
      type="button"
      class={`ps-item${selected ? " selected" : ""}${row.enabled ? "" : " bs-off"}`}
      aria-current={selected ? "page" : undefined}
      onClick={() => model.select(row.name)}
      title={row.known ? row.name : `${row.name}: n2build on this machine has no such target`}
    >
      <span class="ps-item-title">{row.displayName}</span>
      {model.isDirty(row.name) ? (
        <span class="ps-dirty" aria-label="Unsaved changes">
          ●
        </span>
      ) : (
        mark && <span class="bs-mark" aria-label={report ? (report.ok ? "Ready" : "Not ready") : undefined}>{mark}</span>
      )}
    </button>
  )
}

function TargetView({ model, row, iconPreview }: { model: BuildSettingsModel; row: TargetRow; iconPreview?: IconPreview }) {
  const locked = model.settingsLockedReason.value
  const built = model.built(row.name)
  return (
    <section class="ps-section" aria-label={row.displayName}>
      <h3>
        {row.displayName} <span class="ps-unit">{row.name}</span>
      </h3>
      {!row.known && <div class="ps-note">n2build on this machine has no {row.name} target; its settings are kept in the project.</div>}
      {row.known && !row.buildableHere && (
        <div class="ps-note">Builds on {row.hostSystems.join(", ")} only.</div>
      )}
      {row.known && row.buildableHere && !model.isRemote && <DoctorView model={model} name={row.name} />}

      <h4 class="bs-heading">Settings</h4>
      {locked && (
        <div class="ps-note" role="status">
          {locked}
        </div>
      )}
      <div class="ps-control bs-enable">
        <label>
          <input
            type="checkbox"
            checked={row.enabled}
            disabled={locked !== null || model.applying.value}
            onChange={(e) => void model.setEnabled(row.name, (e.target as HTMLInputElement).checked)}
          />
          Offered in the build list
        </label>
      </div>
      {BuildFields.filter((f) => f !== "enabled").map((field) => {
        const props = { model, name: row.name, field, disabled: locked !== null, error: built.errors[field], dirty: built.changed.includes(field) }
        if (field === "orientations") return <OrientationsRow key={field} {...props} />
        return field === "icon" && model.picksImages ? <IconRow key={field} {...props} preview={iconPreview} /> : <FieldRow key={field} {...props} />
      })}
      {model.applyError.value && (
        <div class="ps-host-error" role="alert">
          <b>The host refused it; your edits are kept.</b> <pre>{model.applyError.value}</pre>
        </div>
      )}
      <div class="ps-buttons">
        <button
          type="button"
          onClick={() => void model.apply(row.name)}
          disabled={locked !== null || model.applying.value || built.patch === null || Object.keys(built.errors).length > 0}
        >
          {model.applying.value ? "Applying..." : "Apply"}
        </button>
        <button type="button" class="secondary" onClick={() => model.revert(row.name)} disabled={model.applying.value || built.patch === null}>
          Revert
        </button>
      </div>
    </section>
  )
}

function FieldRow(props: { model: BuildSettingsModel; name: string; field: BuildField; disabled: boolean; error?: string; dirty: boolean }) {
  const { model, name, field, disabled, error, dirty } = props
  const id = `bs-${name}-${field.replace(".", "-")}`
  const text = model.textOf(name, field)
  const choices = Choices[field]
  const set = (value: string): void => model.setEdit(name, field, value)
  return (
    <div class={`ps-row${dirty ? " dirty" : ""}`}>
      <label for={id}>{Labels[field]}</label>
      <div class="ps-control">
        {choices ? (
          <select id={id} value={text} disabled={disabled} onChange={(e) => set((e.target as HTMLSelectElement).value)}>
            <option value="">{field.startsWith("modules.") ? "(the project's list)" : field === "fontAtlases" ? "(the project's setting)" : "(not set)"}</option>
            {choices.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        ) : (
          <input id={id} type="text" value={text} disabled={disabled} spellcheck={false} onInput={(e) => set((e.target as HTMLInputElement).value)} />
        )}
      </div>
      {Help[field] && <div class="ps-help">{Help[field]}</div>}
      {error && <div class="ps-field-error">{error}</div>}
    </div>
  )
}

const OrientationGroups: readonly { label: string; sides: readonly { direction: Direction; label: string }[] }[] = [
  {
    label: "Landscape",
    sides: [
      { direction: "landscape-left", label: "Left" },
      { direction: "landscape-right", label: "Right" },
    ],
  },
  {
    label: "Portrait",
    sides: [
      { direction: "portrait", label: "Upright" },
      { direction: "portrait-upside-down", label: "Upside down" },
    ],
  },
]

/** The allowed orientations: a checkbox for each side, under one for landscape and one for portrait that ticks both */
function OrientationsRow(props: { model: BuildSettingsModel; name: string; disabled: boolean; error?: string; dirty: boolean }) {
  const { model, name, disabled, error, dirty } = props
  const allowed = directionsOf(model.textOf(name, "orientations"))
  const set = (directions: readonly Direction[], ticked: boolean): void => {
    const next = ticked ? [...allowed, ...directions] : allowed.filter((d) => !directions.includes(d))
    model.setEdit(name, "orientations", directionsText(next))
  }
  return (
    <div class={`ps-row${dirty ? " dirty" : ""}`} role="group" aria-label={Labels.orientations}>
      <span class="ps-label">{Labels.orientations}</span>
      <div class="ps-control bs-orientations">
        {OrientationGroups.map((group) => {
          const directions = group.sides.map((s) => s.direction)
          const ticked = directions.filter((d) => allowed.includes(d)).length
          return (
            <div key={group.label} class="bs-orientation-group">
              <label>
                <input
                  type="checkbox"
                  checked={ticked === directions.length}
                  ref={(box) => {
                    if (box) box.indeterminate = ticked > 0 && ticked < directions.length
                  }}
                  disabled={disabled}
                  onChange={(e) => set(directions, (e.target as HTMLInputElement).checked)}
                />
                {group.label}
              </label>
              {group.sides.map((side) => (
                <label key={side.direction} class="bs-orientation-side">
                  <input
                    type="checkbox"
                    aria-label={`${group.label}: ${side.label}`}
                    checked={allowed.includes(side.direction)}
                    disabled={disabled}
                    onChange={(e) => set([side.direction], (e.target as HTMLInputElement).checked)}
                  />
                  {side.label}
                </label>
              ))}
            </div>
          )
        })}
      </div>
      <div class="ps-help">{Help.orientations}</div>
      {error && <div class="ps-field-error">{error}</div>}
    </div>
  )
}

/** One of the project's .png assets, or none. A saved path that isn't among them stays selectable */
function IconPicker(props: {
  model: BuildSettingsModel
  id: string
  value: string
  emptyLabel: string
  disabled: boolean
  onPick: (path: string) => void
  preview?: IconPreview
}) {
  const { model, id, value, emptyLabel, disabled, onPick, preview } = props
  const images = model.images.value
  const chosen = images.find((a) => a.path === value)
  return (
    <>
      <div class="ps-control">
        <select
          id={id}
          value={value}
          disabled={disabled}
          onFocus={() => void model.refreshImages()}
          onChange={(e) => onPick((e.target as HTMLSelectElement).value)}
        >
          <option value="">{emptyLabel}</option>
          {value !== "" && !chosen && <option value={value}>{value} (not in the assets)</option>}
          {images.map((a) => (
            <option key={a.path} value={a.path}>
              {a.path}
            </option>
          ))}
        </select>
      </div>
      {chosen && preview && <div class="bs-icon-preview">{preview(chosen)}</div>}
    </>
  )
}

const noImages = (model: BuildSettingsModel): string => (model.images.value.length === 0 ? "No .png in the assets yet: add one, then pick it here. " : "")

/** The application icon, above the targets: it belongs to the whole project, and is saved as soon as it is picked */
function ProjectIconView({ model, iconPreview }: { model: BuildSettingsModel; iconPreview?: IconPreview }) {
  const locked = model.projectIconLockedReason.value
  const error = model.iconError.value
  return (
    <div class="bs-project-icon">
      {locked === OldHostIconNote && (
        <div class="ps-note" role="status">
          {locked}
        </div>
      )}
      <div class="ps-row">
        <label for="bs-project-icon">Application icon</label>
        <IconPicker
          model={model}
          id="bs-project-icon"
          value={model.projectIcon.value}
          emptyLabel="(not set)"
          disabled={locked !== null || model.applying.value}
          onPick={(path) => void model.setProjectIcon(path)}
          preview={iconPreview}
        />
        <div class="ps-help">
          {noImages(model)}
          {ProjectIconHelp}
        </div>
        {error && (
          <div class="ps-field-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  )
}

/** Whether packages hold the fonts' finished atlases: the whole project's, saved as soon as it is changed */
function ProjectFontAtlasesView({ model }: { model: BuildSettingsModel }) {
  const locked = model.fontAtlasesLockedReason.value
  const error = model.fontAtlasesError.value
  return (
    <div class="ps-row">
      <label for="bs-font-atlases">Stored font atlases</label>
      <div class="ps-control">
        <input
          id="bs-font-atlases"
          type="checkbox"
          checked={model.projectFontAtlases.value}
          disabled={locked !== null || model.applying.value}
          onChange={(e) => {
            const box = e.target as HTMLInputElement
            // A refusal leaves the saved value as it was, so nothing would draw the box again
            void model.setProjectFontAtlases(box.checked).then(() => (box.checked = model.projectFontAtlases.value))
          }}
        />
      </div>
      <div class="ps-help">
        {locked === OldHostFontAtlasesNote
          ? locked
          : "Packages hold each font's finished atlas: the game starts faster and the package is larger. Off: fonts are drawn as they load. Saved at once; rebuild to apply."}
      </div>
      {error && (
        <div class="ps-field-error" role="alert">
          {error}
        </div>
      )}
    </div>
  )
}

/** A target's own icon, with its picture */
function IconRow(props: { model: BuildSettingsModel; name: string; disabled: boolean; error?: string; dirty: boolean; preview?: IconPreview }) {
  const { model, name, disabled, error, dirty, preview } = props
  const id = `bs-${name}-icon`
  return (
    <div class={`ps-row${dirty ? " dirty" : ""}`}>
      <label for={id}>{Labels.icon}</label>
      <IconPicker
        model={model}
        id={id}
        value={model.textOf(name, "icon")}
        emptyLabel={model.hasProjectIcon ? "(the application icon)" : "(not set)"}
        disabled={disabled}
        onPick={(path) => model.setEdit(name, "icon", path)}
        preview={preview}
      />
      <div class="ps-help">
        {noImages(model)}
        {Help.icon}
      </div>
      {error && <div class="ps-field-error">{error}</div>}
    </div>
  )
}

/** "12.3 MB": binary units, one decimal from KB up */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`
}

/** "3 hours ago": the age of a file, coarse */
export function formatAge(modifiedMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.round((nowMs - modifiedMs) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} days ago`
}

/** What the remote host's builds left under the project's .n2/out, and deleting it (the host's owner, else an admin) */
function HostBuildFilesView({ model }: { model: BuildSettingsModel }) {
  const status = model.buildState.value.status
  const id = model.buildState.value.id
  // Listed when the panel opens and again each time a build ends, so the list is what the host holds now
  useEffect(() => {
    if (status !== "running") void model.refreshFiles()
  }, [model, status, id])
  const list = model.hostFiles.value
  const busy = model.hostFilesBusy.value
  const confirming = model.confirmDelete.value
  const running = status === "running"
  const now = Date.now()
  return (
    <section class="bs-files" aria-label="Build files on the host">
      <div class="bs-files-head">
        <b>Build files on the host</b>
        {list && <span class="ps-unit"> {list.files.length} items, {formatSize(list.totalBytes)}</span>}
        <button type="button" class="secondary" disabled={busy} onClick={() => void model.refreshFiles()}>
          Refresh
        </button>
        {list && list.files.length > 1 && (
          <button type="button" class="secondary" disabled={busy || running} onClick={() => model.askDelete("all")}>
            Delete all but the newest
          </button>
        )}
      </div>
      <div class="ps-help">
        They are under the project's <code>.n2/out</code> on the host. Only the host's build owner (or an admin, when it has none) can delete them.
      </div>
      {model.hostFilesError.value && (
        <div class="ps-field-error" role="alert">
          {model.hostFilesError.value}
        </div>
      )}
      {model.hostFilesNote.value && (
        <div class="ps-help" role="status">
          {model.hostFilesNote.value}
        </div>
      )}
      {confirming !== null && (
        <div class="ps-warning" role="alertdialog" aria-label="Confirm deleting build files">
          Delete {confirming === "all" ? `${model.idsToDelete("all").length} items (all but the newest)` : confirming} from the host? This cannot be undone.{" "}
          <button type="button" onClick={() => void model.confirmDeleteNow()}>
            Delete
          </button>{" "}
          <button type="button" class="secondary" onClick={() => model.cancelDelete()}>
            Keep
          </button>
        </div>
      )}
      {list && list.files.length === 0 && <div class="ps-help">The host has no build output yet.</div>}
      {list && list.files.length > 0 && (
        <table class="bs-files-table">
          <tbody>
            {list.files.map((f) => (
              <tr key={f.id}>
                <td>
                  <code>{f.id}</code>
                  {f.current && <span class="ps-unit"> latest archive</span>}
                </td>
                <td>{f.kind}</td>
                <td>{formatSize(f.size)}</td>
                <td>{formatAge(f.modifiedMs, now)}</td>
                <td>
                  <button type="button" class="secondary" disabled={busy || running} onClick={() => model.askDelete(f.id)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function DoctorView({ model, name }: { model: BuildSettingsModel; name: string }) {
  const reports = model.doctor.value
  const asked = name in reports
  const report = reports[name]
  const error = model.doctorErrors.value[name]
  useEffect(() => {
    if (!(name in model.doctor.peek()) && !(name in model.doctorErrors.peek())) void model.checkTarget(name)
  }, [model, name])
  return (
    <div class="bs-doctor" aria-label="What this target needs">
      <div class="bs-doctor-head">
        <b>{report ? (report.ok ? "Ready to build" : "Not ready to build") : asked ? "Checking this machine..." : "Not checked"}</b>
        <button type="button" class="secondary" onClick={() => void model.checkTarget(name)} disabled={asked && !report}>
          Check again
        </button>
      </div>
      {error && <div class="ps-field-error">{error}</div>}
      {report && (
        <ul class="bs-checks">
          {report.checks.map((c) => (
            <li key={c.id} class={c.ok ? "ok" : c.required ? "missing" : "absent"}>
              <span class="bs-check-mark">{c.ok ? "✓" : c.required ? "✗" : "–"}</span> {c.title}
              {c.version && <span class="ps-unit"> {c.version}</span>}
              {!c.ok && c.detail && <div class="ps-help">{c.detail}</div>}
              {!c.ok && c.fix && <div class="bs-fix">Fix: {c.fix}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The arrow beside Build: its options, as toggles in a menu */
function BuildOptionsButton({ model, disabled }: { model: BuildSettingsModel; disabled: boolean }) {
  return (
    <button
      type="button"
      class="bs-split-arrow"
      aria-label="Build options"
      aria-haspopup="menu"
      title="Build options"
      disabled={disabled}
      onClick={(e) => {
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
        e.stopPropagation()
        const open = model.openFolder.peek()
        const rebuild = model.rebuildEngine.peek()
        const items = [{ label: "Open containing folder after build", checked: open, action: () => model.setOpenFolder(!open) }]
        if (model.offersRebuildEngine) {
          items.push({ label: "Rebuild engine on the next build", checked: rebuild, action: () => model.setRebuildEngine(!rebuild) })
        }
        // detail 0: a click made by the keyboard (Enter or Space on the button)
        showContextMenu(rect.left, rect.bottom, items, { keyboard: e.detail === 0 })
      }}
    >
      ▾
    </button>
  )
}

/**
 * The game a remote host serves (protocol 1.42.0), reached through the editor's second ssh forward: its address with
 * Open, Copy and Stop, or how far the forward is, or that it was lost, with Reconnect
 */
/** Reach the game (frontend #106): how this remote reaches a web game its host serves, remembered for the remote */
function GameReachView({ model }: { model: BuildSettingsModel }) {
  const reach = model.effectiveReach
  const choices: Array<{ value: GameReach; label: string }> = [
    { value: "ssh", label: "Separate connection (recommended)" },
    { value: "editor", label: "Through the editor" },
  ]
  return (
    <div class="bs-reach">
      <label>
        Reach the game{" "}
        <select
          aria-label="Reach the game"
          value={reach}
          onChange={(e) => void model.setReach((e.target as HTMLSelectElement).value as GameReach)}
        >
          {choices.map((choice) => {
            const refusal = model.reachRefusal(choice.value)
            return (
              <option key={choice.value} value={choice.value} title={refusal ?? undefined}>
                {refusal !== null && choice.value !== reach ? `${choice.label} (unavailable)` : choice.label}
              </option>
            )
          })}
        </select>
      </label>
      <div class="ps-help">{ReachHelp}</div>
      {model.reachError.value && (
        <div class="ps-field-error" role="alert">
          {model.reachError.value}
        </div>
      )}
    </div>
  )
}

function ServedGame({ model }: { model: BuildSettingsModel }) {
  const game = model.game.value
  const serving = model.servesOnHost
  if (!serving && game.status === "idle") return null
  return (
    <div class="bs-output" aria-label="Served game">
      {game.status === "connecting" && <span role="status">Connecting to the game...</span>}
      {game.status === "open" && game.url && (
        <>
          Game: <code>{game.url}</code>{" "}
          <button type="button" onClick={() => void model.openGame()}>
            Open
          </button>{" "}
          <button type="button" class="secondary" onClick={() => void model.copyGameAddress()}>
            {model.gameCopied.value ? "Copied" : "Copy"}
          </button>{" "}
          <button type="button" class="secondary" onClick={() => void model.cancel()}>
            Stop
          </button>
        </>
      )}
      {game.status === "lost" && (
        <>
          <span role="alert">
            Lost the connection to the game{game.message ? `: ${game.message}` : ""}
          </span>{" "}
          {serving && (
            <button type="button" onClick={() => void model.reconnectGame()}>
              Reconnect
            </button>
          )}
        </>
      )}
      {model.gameError.value && (
        <div class="ps-field-error" role="alert">
          {model.gameError.value}
        </div>
      )}
    </div>
  )
}

function BuildBar({ model, target }: { model: BuildSettingsModel; target: TargetRow | null }) {
  const state = model.buildState.value
  const running = state.status === "running"
  const blocked = target ? model.buildBlockedReason(target.name) : "Pick a target"
  const runBlocked = target ? model.runBlockedReason(target.name) : "Pick a target"
  const logRef = useRef<HTMLPreElement>(null)
  const lines = model.log.value
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <div class="bs-build" aria-label="Build">
      {model.showsBuildControls && (
        <div class="bs-build-controls">
          <select
            aria-label="Configuration"
            value={model.config.value}
            disabled={running}
            onChange={(e) => (model.config.value = (e.target as HTMLSelectElement).value as "" | "debug" | "release")}
          >
            <option value="">Default configuration</option>
            <option value="debug">debug</option>
            <option value="release">release</option>
          </select>
          {model.offersArchive && (
            <select
              aria-label="Archive"
              value={model.archive.value}
              disabled={running}
              onChange={(e) => (model.archive.value = (e.target as HTMLSelectElement).value as "" | "zip" | "7z")}
            >
              <option value="">No archive</option>
              <option value="zip">.zip archive</option>
              <option value="7z">.7z archive</option>
            </select>
          )}
          <span class="bs-split">
            <button type="button" disabled={blocked !== null} onClick={() => target && void model.build(target.name, false)}>
              Build
            </button>
            {!model.buildsOnHost && <BuildOptionsButton model={model} disabled={running} />}
          </span>
          {model.showsRun && (
            <button
              type="button"
              disabled={runBlocked !== null}
              title={runBlocked ?? undefined}
              onClick={() => target && void model.build(target.name, true)}
            >
              Build and Run
            </button>
          )}
          <button type="button" class="secondary" disabled={!running} onClick={() => void model.cancel()}>
            {model.servesOnHost ? "Stop" : "Cancel"}
          </button>
          <span class="bs-status" role="status">
            {running
              ? `${state.request?.target ?? ""}: ${state.step?.title ?? "Starting..."}`
              : state.status === "succeeded"
                ? "Build succeeded"
                : state.status === "failed"
                  ? "Build failed"
                  : state.status === "cancelled"
                    ? "Build cancelled"
                    : ""}
          </span>
        </div>
      )}
      {model.showsBuildControls && blocked && !running && <div class="ps-help">{blocked}</div>}
      {model.rebuildEngine.value && !running && (
        <div class="ps-help" role="status">
          The next build compiles the engine again, even if the player cache has its player.{" "}
          <button type="button" class="secondary" onClick={() => model.setRebuildEngine(false)}>
            Don't
          </button>
        </div>
      )}
      {model.offersReach && <GameReachView model={model} />}
      {model.buildsOnHost && !blocked && runBlocked && !running && <div class="ps-help">Build and Run: {runBlocked}</div>}
      <ServedGame model={model} />
      {model.startError.value && (
        <div class="ps-field-error" role="alert">
          {model.startError.value}
        </div>
      )}
      {model.downloading.value && (
        <div class="ps-help" role="status">
          Downloading the archive...
        </div>
      )}
      {model.downloaded.value && (
        <div class="ps-help" role="status">
          Saved to <code>{model.downloaded.value}</code>
        </div>
      )}
      {model.downloadError.value && (
        <div class="ps-field-error" role="alert">
          Couldn't download the archive: {model.downloadError.value}
        </div>
      )}
      {state.result?.ok && state.result.output && (
        <div class="bs-output">
          Package: <code>{state.result.output}</code>
          {state.result.archive && (
            <>
              {" "}
              Archive: <code>{state.result.archive}</code>
            </>
          )}
          {state.result.player && <> Player: {playerText(state.result.player)}</>}
          {model.canDownload && (
            <>
              {" "}
              <button type="button" onClick={() => void model.download()}>
                Download archive
              </button>
            </>
          )}
          {state.result.url && !model.buildsOnHost && (
            <>
              {" "}
              Serving at <code>{state.result.url}</code>
            </>
          )}
        </div>
      )}
      {lines.length > 0 && (
        <pre class="bs-log" ref={logRef} aria-label="Build log">
          {lines.map((line, i) => (
            <div key={i} class={`bs-log-${line.kind}`}>
              {line.text}
            </div>
          ))}
        </pre>
      )}
    </div>
  )
}
