import { PreferencesDialog } from "./preferences-dialog"
// The page's entry point (bundled by esbuild into dist/bundle/renderer.js). The page is sandboxed: window.engine
// (the engine connection), window.host (the project's editor host process) and window.project (projects and their
// files) are the typed IPC API the preload exposes (src/shared/api.ts); there is no Node here.
import { RemotePlayController } from "./remote-play-controller"
import { webAudioDecoder, webVideoDecoder } from "./remote-play-panel"
import { LocalPlayStream } from "./local-play-stream"
import { render } from "preact"
import { computed, effect, untracked } from "@preact/signals-core"
import { AudioController } from "./audio-controller"
import { AgentModel, agentModel } from "./agent-state"
import { AssetsState, isDirty } from "./assets-state"
import { assetEntriesOf, nameOf } from "./asset-tree"
import { EditController } from "./edit-controller"
import { editActions } from "./edit-actions"
import { followFileMenu } from "./file-menu"
import { HistoryModel, historyModel } from "./history-state"
import { EditGroups } from "./edit-groups"
import { Editor } from "./editor"
import { HierarchyState } from "./hierarchy-state"
import { prefabOptions } from "./prefab-options"
import { systemClipboardOf } from "./system-clipboard"
import { emptySelection } from "./hierarchy-tree"
import { moveIdsOf } from "./viewport-selection"
import { applyMarquee, marqueeCandidatesOf } from "./viewport-marquee"
import { hostHasEditorTooling } from "../protocol/editor-tooling"
import { hostHasEditorViewUI } from "../protocol/editor-view-ui"
import { hostHasPickAll } from "../protocol/pick-all"
import { hostHasNavMesh } from "../protocol/nav-mesh"
import { createPickBackend, hostHasPicking } from "./viewport-picking"
import { InspectorState } from "./inspector-state"
import { hasCapability } from "../protocol/extensions"
import { NetworkPanelCapability } from "../protocol/network-panel"
import { PlayController } from "./play-controller"
import { PluginBuildModel } from "./plugin-build-state"
import { PluginStoreModel } from "./plugin-store-state"
import { PlayFullscreen, playFullscreenModel } from "./play-fullscreen"
import { SceneState } from "./scene-state"
import { ViewportController } from "./viewport-controller"
import { EditorStore } from "./store"
import { ExtensionsState, runBlockedReason } from "./extensions-state"
import { FormDialog } from "./form-dialog"
import { followWriteGuard } from "./write-guard"
import { ipcError } from "../shared/api"
import {
  AppContext,
  AppState,
  AutosaveDialog,
  ConfirmDialog,
  ContextMenu,
  ErrorBanner,
  PromptDialog,
  ShortcutsDialog,
  UnsavedDialog,
  autosaveDialog,
  confirmDialog,
  dismissAutosaveDialog,
  formDialog,
  modalOpen,
  prompt,
  unsavedDialog,
  useApp,
} from "./ui"
import { Welcome } from "./welcome"

// ErrorBanner (the last failure: a host's denial too, with its own message) is in ui.tsx, where the DOM tests reach it

function BusyOverlay() {
  const { store } = useApp()
  // Only on the welcome screen: the editor shows it in the toolbar and the viewport
  if (store.view.value !== "welcome" || !store.busy.value) return null
  return (
    <div class="busy-overlay" aria-live="polite">
      <div class="busy-box">{store.busy.value}</div>
    </div>
  )
}

function App({ app }: { app: AppState }) {
  return (
    <AppContext.Provider value={app}>
      {app.store.view.value === "welcome" ? <Welcome /> : <Editor />}
      <ErrorBanner />
      <BusyOverlay />
      <PromptDialog />
      <ConfirmDialog />
      <FormDialog />
      <UnsavedDialog />
      <AutosaveDialog />
      <ShortcutsDialog />
      <PreferencesDialog onSaved={tool => {
        app.viewport.setMode(tool.mode); app.viewport.setSpace(tool.space); app.viewport.setPivot(tool.pivot)
        void app.store.refreshHostLocation()
      }} />
      <ContextMenu />
    </AppContext.Provider>
  )
}

const store = new EditorStore({
  engine: window.engine,
  host: window.host,
  project: window.project,
  remote: window.remote,
  dialogs: { prompt, confirm: confirmDialog, unsaved: unsavedDialog, autosave: autosaveDialog, dismissAutosave: dismissAutosaveDialog },
})
// Edit groups make a drag, or an action on several objects, one undo step (a failure to end one is shown)
const groups = new EditGroups(window.engine, (what, e) => store.reportError(what, e))
const scene = new SceneState()
// The assets panel: the host's listing, import settings and text files (a save's reload errors are read from the log)
const assets = new AssetsState(
  window.engine,
  { mark: () => store.console.lastEntryId, poll: () => store.console.pollNow() },
  (what, e) => store.reportError(what, e),
  // The host refuses the asset writers during a play session, and always when it is read-only
  () => store.readOnlyReason.peek(),
  // Previews need GetAssetPreview (protocol 1.17.0)
  () => store.connected.peek() && hostHasEditorTooling(store.serverInfo.peek()?.protocolVersion),
  // The host refuses to move the loaded scene's file (or a folder that holds it)
  () => store.scene.peek()?.path || null
)
const hierarchy = new HierarchyState(window.engine, {
  confirm: confirmDialog,
  // The hierarchy's primary selection is the inspector's object (and the viewport's gizmo)
  onPrimaryChange: (id) => scene.select(id).catch((e) => store.reportError("Failed to select the object", e)),
  groups,
  // Copy and paste also go through the system clipboard, so a paste can come from another window or project (in Electron
  // through the main process: the page's navigator.clipboard is refused there)
  clipboard: systemClipboardOf(window),
  // Prefab assets (protocol 1.19.0): offered when the host has the prefabAssets capability
  prefabs: prefabOptions(store, assets, {
    // The file systems of Windows and macOS don't tell res:// paths apart by case
    caseInsensitivePaths: /Windows|Macintosh/i.test(navigator.userAgent),
    onError: (what, e) => store.reportError(what, e),
  }),
})
// The viewport: the editor camera, the translate gizmo (an edit group per drag), frame selected, click to select and
// the selection box (the engine's PickEntity and GetEntityBounds)
const viewport = new ViewportController({
  engine: window.engine,
  groups,
  picking: createPickBackend(window.engine),
  // No scene open, or a host from before protocol 1.8.0: a click asks nothing (and raises no error)
  // Wireframe is for the editor view: a host from before protocol 1.17.0 has no such command
  canViewOptions: () => store.connected.peek() && hostHasEditorTooling(store.serverInfo.peek()?.protocolVersion),
  // The game's UI in the editor view: protocol 1.46.0
  canViewUI: () => hostHasEditorViewUI(store.serverInfo.peek()?.protocolVersion),
  canPick: () => store.scene.peek() !== null && hostHasPicking(store.serverInfo.peek()?.protocolVersion),
  // Clicks on one spot cycle through what is under it: PickEntities, protocol 1.47.0 (an older host: the nearest only)
  canPickAll: () => hostHasPickAll(store.serverInfo.peek()?.protocolVersion),
  canNavMesh: () => hostHasNavMesh(store.serverInfo.peek()?.protocolVersion),
  assetsRevision: () => store.assetsChangeCount.peek(),
  onError: (what, e) => store.reportError(what, e),
  onNote: (message) => store.console.note("warn", message),
  canEdit: () => store.canEdit.peek(),
  sceneKey: () => store.scene.peek()?.uuid ?? "",
  selected: () => hierarchy.selection.peek().primary,
  // The gizmo moves the topmost of the selection (what is under a selected object moves with it), all in one group
  moveIds: () => moveIdsOf(hierarchy.tree.peek(), hierarchy.selection.peek()),
  selectionIds: () => [...hierarchy.selection.peek().ids],
  // A click in the viewport selects like a click on the hierarchy's row (Ctrl toggles, Shift extends)
  select: (id, modifiers) => hierarchy.pick(id, modifiers),
  // A marquee over the view: the hierarchy's active objects as the host last listed them, and the selection they change
  marqueeCandidates: () => {
    const response = hierarchy.response.peek()
    return response ? { revision: response.revision, ids: marqueeCandidatesOf(hierarchy.tree.peek()) } : null
  },
  selectMany: (ids, op) => applyMarquee(hierarchy, ids, op),
})
// Play mode: the game runs in a second host process; while it does, the scene is read-only and the viewport, the audio
// and the console are the game's
const play = new PlayController({
  api: window.play,
  stats: store.clientStats,
  setPlayMode: (reason) => store.setPlayMode(reason),
  // The game plays the scene: a prefab stage open in front of it is closed first (asking about its changes)
  beforeStart: () => store.ensurePrefabStageClosed("play"),
  // As Ctrl+S does: a rename and the inspector's debounced edits are sent first, so the game is of the latest
  settle: async () => {
    await hierarchy.renameSettled
    await app.inspector.flush()
  },
  // Not on a remote engine: a game is a second host process on this machine
  canStart: () => !store.remote.value && !store.hostReadOnly.value && store.connected.value && store.scene.value !== null && store.busy.value === null,
  addLog: (entries) => store.console.addEntries(entries),
  note: (level, message) => store.console.note(level, message),
  onError: (what, e) => store.reportError(what, e),
})
store.unsavedFiles = () => assets.tabs.value.filter(isDirty).map((tab) => nameOf(tab.path))
// Play Fullscreen: the same game view over the whole window
playFullscreenModel.value = new PlayFullscreen({
  window: window.windowFullscreen,
  play,
  showViewport: () => store.requestPanel("viewport"),
  onError: (what, e) => store.reportError(what, e),
})

// What is on its way is sent, and what is running is waited for, before an undo or an extension's menu item runs
const settleEdits = async () => {
  await hierarchy.renameSettled
  await hierarchy.actionSettled
  await app.inspector.flush()
  await app.inspector.gestureEnded
  // A gizmo drag in progress is finished first: the host refuses Undo, Redo and menu items while its group is open
  await app.viewport.endActiveDrag()
}

// The host's Lua editor extensions: the Tools menu, running an item (one undo step) and the admin list. The code runs on
// the host; the page only shows its data.
const extensions = new ExtensionsState({
  engine: window.engine,
  connected: store.connected,
  serverInfo: store.serverInfo,
  changeCount: store.extensionsChangeCount,
  role: store.hostRole,
  blockedReason: () =>
    runBlockedReason({
      connected: store.connected.peek(),
      hasScene: store.scene.peek() !== null,
      busy: store.busy.peek(),
      readOnlyReason: store.readOnlyReason.peek(),
    }),
  openGroups: groups.openCount,
  selection: () => [...hierarchy.selection.peek().ids],
  componentsOf: (id) => hierarchy.tree.peek().nodes.get(id)?.components,
  run: {
    settle: settleEdits,
    closeGroups: () => groups.closeAll(),
    confirm: confirmDialog,
    askForm: async (item) => (item.form === undefined ? {} : formDialog(item.title, item.form, "Run")),
    syncAfterEdit: () => store.syncAfterEdit(),
    applyEdit: (edit) => store.applyEditResult(edit),
    // The objects an item made are in the hierarchy only once it has been read again
    applySelection: async (ids) => {
      await hierarchy.refresh()
      hierarchy.selectIds(ids)
    },
    note: (level, message) => store.console.note(level, message),
    // A refusal carries the host's code, so a readOnly one also marks the host read-only, as every other denial does
    fail: (what, message, code) => store.reportError(`Tools, ${what}`, ipcError({ error: message, code })),
  },
})
// A restart of the editor's host takes the last edits along, and the selection and the camera come back with the scene
store.settleEdits = settleEdits
store.keptOverRestart.push(() => hierarchy.keepView(), () => viewport.keepCamera())
// The project's native plugins (C#, C or C++): built by the main process, loaded by a host started afterwards
const pluginBuild = new PluginBuildModel({
  api: window.pluginBuild,
  mode: computed(() => store.host.value.mode),
  projectPath: store.projectPath,
  trust: store.pluginTrust,
  busy: store.busy,
  playing: store.playMode,
  restartHost: () => store.restartHost(),
  showMessages: () => store.requestPanel("projectSettings", "plugins"),
  note: (level, message) => store.console.note(level, message),
  onError: (what, e) => store.reportError(what, e),
})
effect(() => {
  // A new host has what is in the project's folder
  void store.host.value.launch
  untracked(() => pluginBuild.hostStarted())
})
const pluginStore = new PluginStoreModel({
  api: window.pluginStore,
  playing: store.playMode,
  project: store.projectPath,
  remote: store.remote,
  restartHost: () => store.restartHost(),
  note: (level, message) => store.console.note(level, message),
})
// Remote Play: the decoders and the choices live here, so the panel can come and go
const remotePlay = new RemotePlayController({
  api: window.remotePlay,
  createVideo: webVideoDecoder,
  createAudio: webAudioDecoder,
  settle: settleEdits,
  onError: (what, e) => store.reportError(what, e),
  storage: window.localStorage,
})
effect(() => {
  // Read so that a new connection, or its end, asks again
  void [store.connected.value, store.remote.value, store.serverInfo.value]
  void remotePlay.refreshAvailability()
})

// Muted as the editor's audio button says; created before the app so the viewport finds it there
const audio = new AudioController(window.engine)
// A local game that streams: its pictures and sound are decoded here (the viewport draws them)
const playStream = new LocalPlayStream({
  api: window.play,
  state: play.state,
  muted: audio.muted,
  createVideo: webVideoDecoder,
  createAudio: webAudioDecoder,
  onError: (what, e) => void play.failure(what, e),
})

const app: AppState = {
  store,
  scene,
  assets,
  hierarchy,
  viewport,
  // The asset fields choose from the assets panel's listing (the host's ListAssets), parts of models included
  inspector: new InspectorState(
    window.engine,
    { listAssets: async () => assetEntriesOf(await assets.current()) },
    {
      confirm: confirmDialog,
      // The file systems of Windows and macOS don't tell res:// paths apart by case
      caseInsensitivePaths: /Windows|Macintosh/i.test(navigator.userAgent),
      // An edit's refusal that arrives after the selection moved on: nobody is looking at the component any more
      onError: (what, e) => store.reportError(what, e),
      groups,
      // A refusal in the middle of an edit of several objects takes the edit back, as the Undo menu would
      undo: () => editController.undo(),
      // #381 item 8: the nudge after the first NetworkObject, from a host that has the network panel
      networkNudge: async () => {
        if (!hasCapability(store.serverInfo.value?.capabilities, NetworkPanelCapability)) return null
        const info = await window.engine.getNetworkSettings()
        return info.nudge.show ? info.nudge.hint : null
      },
    }
  ),
  audio,
  play,
  playStream,
  remotePlay,
  extensions,
  pluginBuild,
  pluginStore,
}

// Undo and redo (Edit menu, Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y): the host's history, after the editor's own pending edits
const editController = new EditController({
  engine: window.engine,
  groups,
  history: store.history,
  enabled: () => store.canEdit.value,
  // What is on its way is sent, and what is running is waited for, before Undo ends the groups that are left
  settle: settleEdits,
  refreshHistory: () => store.refreshHistory(),
  syncAfterEdit: () => store.syncAfterEdit(),
  applyResult: (result) => store.applyEditResult(result),
})
editActions.value = editController
// The history panel: the host's history with jumps (sequential undo and redo)
historyModel.value = new HistoryModel({
  getHistory: () => window.engine.getHistory(),
  status: store.history,
  connected: store.connected,
  readOnlyReason: store.readOnlyReason,
  canEdit: store.canEdit,
  openGroups: groups.openCount,
  revisions: computed(() => store.scene.value),
  jump: (target, options) => editController.jumpTo(target, options),
  timers: window,
})
// An AI agent working through the editor (MCP6): before its first call the page settles as for Undo, and after its changes
// it looks at the host again; the switch and the banner are in the toolbar. The Edit menu (macOS) names the steps.
agentModel.value = new AgentModel(window.agent, (what, e) => store.reportError(what, e))
window.agent.onBeforeCall(async () => {
  await settleEdits()
  await groups.closeAll()
})
window.agent.onAfterCall(() => {
  store.syncAfterEdit().catch((e) => store.reportError("Failed to look at the AI agent's changes", e))
})
effect(() => {
  const status = store.history.value
  window.editMenu
    .setLabels({ undo: status.canUndo ? status.label : "", redo: status.canRedo ? status.redoLabel : "" })
    .catch((e) => console.error("Failed to update the Edit menu:", e))
})
// File > Close Project in the application menu
followFileMenu(window.fileMenu, store, modalOpen)
// A play session, or a read-only host, makes the inspector and the hierarchy read-only (the host refuses edits)
followWriteGuard(store, { inspector: app.inspector, hierarchy })
// The extension list and the Tools menu follow the connection and the host's extensionsChanged events
extensions.start()
// The host ends the groups of a connection that closes (and at the next Hello): none is open on another connection
effect(() => {
  store.connected.value // what this runs on
  groups.reset()
})

// Closing or reloading the window with unsaved scene changes asks first (the main process shows the question)
window.addEventListener("beforeunload", (e) => {
  if (store.view.value === "editor" && (store.sceneDirty.value || store.unsavedFiles().length > 0)) {
    e.preventDefault()
    e.returnValue = ""
  }
})

// The engine's audio plays while connected, and the game's while a game is live
effect(() => {
  if (store.connected.value) app.audio.start()
  else app.audio.stop()
})
effect(() => {
  const live = play.live.value
  // A streamed game's sound comes with its stream (local-play-stream.ts): nothing is polled meanwhile
  const streamed = playStream.streamed.value
  untracked(() => (streamed ? app.audio.useStream() : app.audio.useGame(live ? window.play : null)))
})

// #381 item 8: the inspector's network nudge is read again while it shows, whenever the scene or the project changes
effect(() => {
  void store.sceneChangeCount.value
  void store.projectChangeCount.value
  untracked(() => void app.inspector.recheckNetworkNudge())
})
render(<App app={app} />, document.getElementById("app")!)
store.load()
