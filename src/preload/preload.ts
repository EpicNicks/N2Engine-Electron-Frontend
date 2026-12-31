// Exposes the typed editor API (shared/api.ts) to the page. Each call is forwarded to the main process over IPC;
// the preload holds no state but the last connection and host states. It runs sandboxed, so it is bundled
// (scripts/bundle.js) and can require only "electron".
import { contextBridge, ipcRenderer } from "electron"
import {
  AgentApi,
  AgentState,
  BuildApi,
  BuildPolicyState,
  GameForwardState,
  BuildState,
  BuildUpdate,
  Channels,
  InitialBuildState,
  ConnectionState,
  EditCommand,
  EditMenuApi,
  EngineApi,
  EngineCommandNames,
  EngineCommands,
  FileMenuApi,
  HostApi,
  HostState,
  InitialAgentState,
  InitialPlayState,
  InitialRemotePlayState,
  RemotePlayApi,
  RemotePlayPacket,
  RemotePlayState,
  IpcResult,
  ipcError,
  PlayApi,
  PluginBuildApi,
  PluginStoreApi,
  PlayCommandNames,
  PlayCommands,
  PlayState,
  ProjectApi,
  PreferencesApi,
  ProfileApi,
  RemoteApi,
  SystemClipboardApi,
  WindowFullscreenApi,
} from "../shared/api"

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>
  if (!result.ok) throw ipcError(result)
  return result.value
}

/** Calls each listener, so one that throws doesn't stop the others */
function notify<T>(listeners: Array<(value: T) => void>, value: T, what: string): void {
  listeners.forEach((listener) => {
    try {
      listener(value)
    } catch (e) {
      console.error(`${what} listener failed:`, e)
    }
  })
}

// ==================== Connection state ====================

let connection: ConnectionState = { connected: false, epoch: -1, serverInfo: null }
const connectionListeners: Array<(connected: boolean) => void> = []

/** Applies a state unless a newer one has already arrived (a reply and an event can cross) */
function applyState(state: ConnectionState): void {
  if (state.epoch < connection.epoch) return
  const changed = state.connected !== connection.connected
  connection = state
  if (changed) notify(connectionListeners, state.connected, "Connection")
}

ipcRenderer.on(Channels.engineState, (_event, state: ConnectionState) => applyState(state))

// This page starts without a project, host or connection: drop any a previous page (before a reload) left open
invoke<ConnectionState>(Channels.engineAttach).then(applyState, (e) => {
  console.error("Failed to attach to the engine connection:", e)
})

// ==================== Host state ====================

let host: HostState = { status: "stopped", mode: "local", launch: 0, projectPath: null, message: null }
let hostPushed = false
const hostListeners: Array<(state: HostState) => void> = []

function applyHostState(state: HostState): void {
  host = state
  notify(hostListeners, state, "Host state")
}

// Pushes arrive in order; the first fetch only counts if none has arrived yet
ipcRenderer.on(Channels.hostState, (_event, state: HostState) => {
  hostPushed = true
  applyHostState(state)
})
invoke<HostState>(Channels.hostGetState).then(
  (state) => {
    if (!hostPushed) applyHostState(state)
  },
  (e) => console.error("Failed to get the host's state:", e)
)

// ==================== window.engine ====================

const commands = {} as Record<string, (...args: unknown[]) => Promise<unknown>>
for (const name of EngineCommandNames) {
  commands[name] = (...args: unknown[]) => invoke(Channels.engineCall, name, args)
}

const engine: EngineApi = {
  ...(commands as unknown as EngineCommands),

  isConnected: () => connection.connected,

  serverInfo: () => connection.serverInfo,

  onConnectionChange(listener) {
    connectionListeners.push(listener)
  },
}

// ==================== window.host ====================

const hostApi: HostApi = {
  state: () => host,
  onStateChange(listener) {
    hostListeners.push(listener)
  },
  restart: () => invoke(Channels.hostRestart),
  stop: () => invoke(Channels.hostStop),
  location: () => invoke(Channels.hostLocation),
  locate: () => invoke(Channels.hostLocate),
}

// ==================== window.play ====================

let playState: PlayState = InitialPlayState
let playPushed = false
const playListeners: Array<(state: PlayState) => void> = []
const playStreamListeners: Array<(packet: RemotePlayPacket) => void> = []
ipcRenderer.on(Channels.playStreamPacket, (_event, packet: RemotePlayPacket) =>
  notify(playStreamListeners, packet, "Play stream packet")
)

function applyPlayState(state: PlayState): void {
  playState = state
  notify(playListeners, state, "Play state")
}

ipcRenderer.on(Channels.playState, (_event, state: PlayState) => {
  playPushed = true
  applyPlayState(state)
})
invoke<PlayState>(Channels.playGetState).then(
  (state) => {
    if (!playPushed) applyPlayState(state)
  },
  (e) => console.error("Failed to get the play state:", e)
)

const playCommands = {} as Record<string, (...args: unknown[]) => Promise<unknown>>
for (const name of PlayCommandNames) {
  playCommands[name] = (...args: unknown[]) => invoke(Channels.playCall, name, args)
}

const play: PlayApi = {
  ...(playCommands as unknown as PlayCommands),
  state: () => playState,
  onStateChange(listener) {
    playListeners.push(listener)
  },
  start: () => invoke(Channels.playStart),
  stop: () => invoke(Channels.playStop),
  setPaused: (paused) => invoke(Channels.playSetPaused, paused),
  step: (frames) => invoke(Channels.playStep, frames),
  refresh: () => invoke(Channels.playRefresh),
  onStreamPacket: (listener) => {
    playStreamListeners.push(listener)
  },
  requestKeyframe: () => invoke(Channels.playKeyframe),
}

const profile: ProfileApi = {
  save: (bytes, suggestedName) => invoke(Channels.profileSave, bytes, suggestedName),
  open: () => invoke(Channels.profileOpen),
}

// ==================== window.windowFullscreen ====================

const fullscreenListeners: Array<(value: void) => void> = []
ipcRenderer.on(Channels.windowFullscreenLeft, () => notify(fullscreenListeners, undefined, "Fullscreen"))
const windowFullscreen: WindowFullscreenApi = {
  set: (fullscreen) => invoke(Channels.windowSetFullscreen, fullscreen),
  onLeft: (listener) => {
    fullscreenListeners.push(listener)
  },
}
contextBridge.exposeInMainWorld("windowFullscreen", windowFullscreen)

// ==================== window.project ====================

const project: ProjectApi = {
  openDialog: () => invoke(Channels.projectOpenDialog),
  openFolder: (folder) => invoke(Channels.projectOpenFolder, folder),
  pickNewFolder: () => invoke(Channels.projectPickNewFolder),
  create: (folder, name, adopt) => invoke(Channels.projectCreate, folder, name, adopt),
  openRecent: (projectPath) => invoke(Channels.projectOpenRecent, projectPath),
  getRecent: () => invoke(Channels.projectGetRecent),
  removeRecent: (projectPath) => invoke(Channels.projectRemoveRecent, projectPath),
  close: () => invoke(Channels.projectClose),
  enableExtensions: () => invoke(Channels.projectEnableExtensions),
  forgetExtensionTrust: () => invoke(Channels.projectForgetExtensionTrust),
  reviewPluginTrust: () => invoke(Channels.projectReviewPluginTrust),
}

// ==================== window.remote ====================

const remote: RemoteApi = {
  connect: (settings, token) => invoke(Channels.remoteConnect, settings, token),
  getRecent: () => invoke(Channels.remoteGetRecent),
  removeRecent: (settings) => invoke(Channels.remoteRemoveRecent, settings),
  connectDirect: (settings, token) => invoke(Channels.remoteConnectDirect, settings, token),
  inspectDirect: (host, port) => invoke(Channels.remoteInspectDirect, host, port),
  forgetPin: (host, port) => invoke(Channels.remoteForgetPin, host, port),
}

// ==================== window.editMenu ====================

const editListeners: Array<(command: EditCommand) => void> = []
ipcRenderer.on(Channels.editCommand, (_event, command: EditCommand) => {
  if (command === "undo" || command === "redo") notify(editListeners, command, "Edit menu")
})
const editMenu: EditMenuApi = {
  onCommand: (listener) => {
    editListeners.push(listener)
  },
  setLabels: (labels) => invoke(Channels.editMenuLabels, labels),
}

// ==================== window.fileMenu ====================

const closeProjectListeners: Array<(value: void) => void> = []
ipcRenderer.on(Channels.fileCloseProject, () => notify(closeProjectListeners, undefined, "File menu"))
const fileMenu: FileMenuApi = {
  onCloseProject: (listener) => {
    closeProjectListeners.push(listener)
  },
  setCanCloseProject: (can) => invoke(Channels.fileCanCloseProject, can),
}

// ==================== window.agent ====================

let agentState: AgentState = InitialAgentState
let agentPushed = false
const agentListeners: Array<(state: AgentState) => void> = []
let beforeCall: (() => Promise<void>) | null = null
let afterCall: (() => void) | null = null

function applyAgentState(state: AgentState): void {
  agentState = state
  notify(agentListeners, state, "Agent state")
}

ipcRenderer.on(Channels.agentState, (_event, state: AgentState) => {
  agentPushed = true
  applyAgentState(state)
})
invoke<AgentState>(Channels.agentGetState).then(
  (state) => {
    if (!agentPushed) applyAgentState(state)
  },
  (e) => console.error("Failed to get the agent state:", e)
)

// The main process asks the page to settle before an AI agent's call; the answer says whether it did
ipcRenderer.on(Channels.agentPrepare, (_event, id: number) => {
  const run = beforeCall ?? (async () => undefined)
  run().then(
    () => invoke(Channels.agentPrepared, id, null),
    (e) => invoke(Channels.agentPrepared, id, e instanceof Error ? e.message : String(e))
  ).catch((e) => console.error("Failed to answer the agent's settle request:", e))
})
ipcRenderer.on(Channels.agentDone, () => {
  try {
    afterCall?.()
  } catch (e) {
    console.error("Agent done handler failed:", e)
  }
})

const agent: AgentApi = {
  state: () => agentState,
  onStateChange(listener) {
    agentListeners.push(listener)
  },
  setEnabled: (enabled) => invoke(Channels.agentSetEnabled, enabled),
  disconnect: () => invoke(Channels.agentDisconnect),
  onBeforeCall(handler) {
    beforeCall = handler
  },
  onAfterCall(handler) {
    afterCall = handler
  },
}

contextBridge.exposeInMainWorld("engine", engine)
contextBridge.exposeInMainWorld("editMenu", editMenu)
contextBridge.exposeInMainWorld("fileMenu", fileMenu)
contextBridge.exposeInMainWorld("agent", agent)
contextBridge.exposeInMainWorld("host", hostApi)
contextBridge.exposeInMainWorld("play", play)
contextBridge.exposeInMainWorld("profile", profile)
contextBridge.exposeInMainWorld("project", project)
contextBridge.exposeInMainWorld("remote", remote)

const preferences: PreferencesApi = {
  getHost: () => invoke(Channels.preferencesGetHost),
  saveHost: settings => invoke(Channels.preferencesSaveHost, settings),
  chooseHostPath: () => invoke(Channels.preferencesChooseHost),
}
contextBridge.exposeInMainWorld("preferences", preferences)

// ==================== window.systemClipboard ====================

// The page's navigator.clipboard is refused (main.ts grants no clipboard permission): copy and paste go through the main process
const systemClipboard: SystemClipboardApi = {
  readText: () => invoke(Channels.clipboardReadText),
  writeText: (text) => invoke(Channels.clipboardWriteText, text),
}
contextBridge.exposeInMainWorld("systemClipboard", systemClipboard)

// ==================== window.build ====================

let buildState: BuildState = InitialBuildState
let buildPushed = false
const buildListeners: Array<(update: BuildUpdate) => void> = []
ipcRenderer.on(Channels.buildUpdate, (_event, update: BuildUpdate) => {
  buildPushed = true
  buildState = update.state
  notify(buildListeners, update, "Build")
})
invoke<BuildState>(Channels.buildGetState).then(
  (state) => {
    // Pushes arrive in order; the first fetch only counts if none has arrived yet
    if (buildPushed) return
    buildState = state
    notify(buildListeners, { state, events: [] }, "Build")
  },
  (e) => console.error("Failed to get the build state:", e)
)

const policyListeners: Array<(state: BuildPolicyState) => void> = []
ipcRenderer.on(Channels.buildPolicyUpdate, (_event, state: BuildPolicyState) => notify(policyListeners, state, "Build policy"))

const gameListeners: Array<(state: GameForwardState) => void> = []
ipcRenderer.on(Channels.buildGameUpdate, (_event, state: GameForwardState) => notify(gameListeners, state, "Game forward"))

// ==================== window.remotePlay ====================

let remotePlayState: RemotePlayState = InitialRemotePlayState
let remotePlayPushed = false
const remotePlayListeners: Array<(state: RemotePlayState) => void> = []
const remotePlayPacketListeners: Array<(packet: RemotePlayPacket) => void> = []
ipcRenderer.on(Channels.remotePlayUpdate, (_event, state: RemotePlayState) => {
  remotePlayPushed = true
  remotePlayState = state
  notify(remotePlayListeners, state, "Remote Play")
})
ipcRenderer.on(Channels.remotePlayPacket, (_event, packet: RemotePlayPacket) =>
  notify(remotePlayPacketListeners, packet, "Remote Play packet")
)
invoke<RemotePlayState>(Channels.remotePlayGet).then(
  (state) => {
    if (remotePlayPushed) return
    remotePlayState = state
    notify(remotePlayListeners, state, "Remote Play")
  },
  (e) => console.error("Failed to get the Remote Play state:", e)
)

const remotePlay: RemotePlayApi = {
  state: () => remotePlayState,
  onStateChange(listener) {
    remotePlayListeners.push(listener)
  },
  onPacket(listener) {
    remotePlayPacketListeners.push(listener)
  },
  availability: () => invoke(Channels.remotePlayAvailability),
  start: (settings) => invoke(Channels.remotePlayStart, settings),
  stop: () => invoke(Channels.remotePlayStop),
  sendInput: (events) => invoke(Channels.remotePlayInput, events),
  requestKeyframe: () => invoke(Channels.remotePlayKeyframe),
}

const build: BuildApi = {
  state: () => buildState,
  onUpdate(listener) {
    buildListeners.push(listener)
  },
  list: () => invoke(Channels.buildList),
  doctor: (target) => invoke(Channels.buildDoctor, target),
  start: (request) => invoke(Channels.buildStart, request),
  cancel: () => invoke(Channels.buildCancel),
  download: () => invoke(Channels.buildDownload),
  files: () => invoke(Channels.buildFiles),
  deleteFiles: (ids) => invoke(Channels.buildDeleteFiles, ids),
  policy: () => invoke(Channels.buildPolicyGet),
  setPolicy: (patch) => invoke(Channels.buildPolicySet, patch),
  onPolicy(listener) {
    policyListeners.push(listener)
  },
  game: () => invoke(Channels.buildGameGet),
  onGame(listener) {
    gameListeners.push(listener)
  },
  openGame: () => invoke(Channels.buildGameOpen),
  copyGameAddress: () => invoke(Channels.buildGameCopy),
  reconnectGame: () => invoke(Channels.buildGameReconnect),
  gameReach: () => invoke(Channels.buildGameReachGet),
  setGameReach: (reach) => invoke(Channels.buildGameReachSet, reach),
}
contextBridge.exposeInMainWorld("build", build)

// ==================== window.pluginBuild ====================

let pluginBuildState: BuildState = InitialBuildState
let pluginBuildPushed = false
const pluginBuildListeners: Array<(update: BuildUpdate) => void> = []
ipcRenderer.on(Channels.pluginBuildUpdate, (_event, update: BuildUpdate) => {
  pluginBuildPushed = true
  pluginBuildState = update.state
  notify(pluginBuildListeners, update, "Plugin build")
})
invoke<BuildState>(Channels.pluginBuildGetState).then(
  (state) => {
    if (pluginBuildPushed) return
    pluginBuildState = state
    notify(pluginBuildListeners, { state, events: [] }, "Plugin build")
  },
  (e) => console.error("Failed to get the plugin build's state:", e)
)
const pluginBuild: PluginBuildApi = {
  state: () => pluginBuildState,
  onUpdate: (listener) => {
    pluginBuildListeners.push(listener)
  },
  start: () => invoke(Channels.pluginBuildStart),
  cancel: () => invoke(Channels.pluginBuildCancel),
  openSource: (place) => invoke(Channels.pluginBuildOpenSource, place),
}
contextBridge.exposeInMainWorld("pluginBuild", pluginBuild)

const pluginStore: PluginStoreApi = {
  list: () => invoke(Channels.pluginStoreList),
  available: () => invoke(Channels.pluginStoreAvailable),
  add: (request) => invoke(Channels.pluginStoreAdd, request),
  cancel: () => invoke(Channels.pluginStoreCancel),
  remove: (name) => invoke(Channels.pluginStoreRemove, name),
}
contextBridge.exposeInMainWorld("pluginStore", pluginStore)
contextBridge.exposeInMainWorld("remotePlay", remotePlay)
