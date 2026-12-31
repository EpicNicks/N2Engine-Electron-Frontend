import { app, BrowserWindow, clipboard, dialog, Menu, screen, ipcMain, session, shell } from "electron"
import * as path from "path"
import { pathToFileURL } from "url"
import { EngineClient } from "../protocol/engine-client"
import { AgentState, Channels, EditMenuLabels, HostState, N2BuildLocation, PlayState } from "../shared/api"
import { AgentController, AgentProjectStore } from "./agent-controller"
import { registerClipboardIpc } from "./clipboard-ipc"
import { registerPermissionHandlers } from "./permissions"
import { confirmAgentBuild, confirmAgentOperation, registerAgentIpc } from "./agent-ipc"
import { PrepareChannel } from "./agent-prepare"
import { CloseProjectItemId, buildAppMenuTemplate, buildWindowMenuTemplate } from "./app-menu"
import { EngineHost } from "./engine-ipc"
import { askTrust } from "./extension-prompt"
import { ExtensionTrust, ExtensionTrustStore } from "./extension-trust"
import { TokenEnvVariable } from "./host-launcher"
import { HostSettings } from "./host-settings"
import { EditorPage, handleResult } from "./ipc"
import { PlaySession } from "./play-session"
import { playStreamRequest } from "./play-stream-size"
import { registerPlayIpc } from "./play-ipc"
import { registerProfileIpc } from "./profile-ipc"
import { NoRemotePlayReason, RemotePlaySession } from "./remote-play"
import { registerRemotePlayIpc } from "./remote-play-ipc"
import { RemotePlayCapability } from "../protocol/remote-play"
import { askPlugins } from "./plugin-prompt"
import { PluginTrust, PluginTrustStore } from "./plugin-trust"
import { registerPreferencesIpc } from "./preferences-ipc"
import { registerProjectIpc } from "./project-ipc"
import { BuildFolderOpener, pageUpdates, registerBuildIpc } from "./build-ipc"
import { N2BuildRunner, locateN2Build } from "./n2build-runner"
import { PluginStoreBusyReason, registerPluginStoreIpc } from "./plugin-store"
import { OtherBuildReason, PluginsBuildingReason, ReportedSources, openSourceFile, registerPluginBuildIpc } from "./plugin-build"
import { RemoteBuildRunner } from "./remote-build"
import { GameForward } from "./game-forward"
import { EditorForward } from "./editor-forward"
import { GameReachStore, ReachingForward, reachKey } from "./game-reach"
import { BuildPolicy } from "./build-policy"
import {
  BuildArtifactsCapability,
  BuildFilesCapability,
  BuildServeCapability,
  PortForwardCapability,
  RemoteBuildCapability,
  type GameReach,
  defaultGameReach,
  serveRefusal,
} from "../protocol/remote-build"
import { hasCapability } from "../protocol/extensions"
import { PluginStoreCapability } from "../protocol/plugin-store"
import { registerRemoteIpc } from "./remote-ipc"
import { ProjectFiles } from "./project-files"
import { ProjectSession } from "./project-session"
import { RecentProjects } from "./recent-projects"
import { RecentRemotes } from "./recent-remotes"
import { PinStore } from "./pin-store"
import { PlayFullscreen, registerPlayFullscreenIpc } from "./play-fullscreen"

// The editor generates a fresh access token for each host it launches and puts it in that child's environment only
// (host-launcher.ts). A token inherited from whatever started the editor is removed before anything starts, so no
// window or child process inherits it.
delete process.env[TokenEnvVariable]

// dist/main/main.js: the repo root is two levels up
const appRoot = path.join(__dirname, "..", "..")
const pagePath = path.join(appRoot, "src", "index.html")

// DevTools open with the window only when asked for: npm run dev, or N2_EDITOR_DEVTOOLS=1
const openDevTools = process.argv.includes("--devtools") || process.env.N2_EDITOR_DEVTOOLS === "1"

let mainWindow: BrowserWindow | null = null
const getWindow = (): BrowserWindow | null => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null)

// Only the editor's own page, in the main frame of its window, may call the IPC API
const page: EditorPage = {
  getEditor: () => getWindow()?.webContents ?? null,
  url: pathToFileURL(pagePath).href,
}

function publishHostState(state: HostState): void {
  const editor = page.getEditor()
  if (editor && !editor.isDestroyed()) editor.send(Channels.hostState, state)
  // The agent endpoint follows the project and the connection (the switch may now be possible, or not)
  void agent?.refresh()
}

function publishPlayState(state: PlayState): void {
  const editor = page.getEditor()
  if (editor && !editor.isDestroyed()) editor.send(Channels.playState, state)
}

const userData = app.getPath("userData")
const files = new ProjectFiles()
const recent = new RecentProjects(path.join(userData, "recent-projects.json"))
const recentRemotes = new RecentRemotes(path.join(userData, "recent-remotes.json"))
const pins = new PinStore(path.join(userData, "pinned-fingerprints.json"))
const settings = new HostSettings(path.join(userData, "settings.json"))

// Play Fullscreen: the window goes fullscreen while the page shows the game over it
const playFullscreen = new PlayFullscreen(getWindow, () => {
  const editor = page.getEditor()
  if (editor && !editor.isDestroyed()) editor.send(Channels.windowFullscreenLeft)
})
registerPlayFullscreenIpc(ipcMain, { page, fullscreen: playFullscreen })

// The size the page last set the editor view to: the agent endpoint puts it back after an agent's picture (risk R4)
let humanViewport: { width: number; height: number } | null = null

const engine = new EngineHost(new EngineClient(), page, {
  // A page that (re)loads starts at the welcome screen: no project, no host
  onAttach: () => {
    prepareChannel.cancelAll("the editor window reloaded")
    playFullscreen.restore()
    play.stop().catch((e) => console.error("Failed to stop the game:", e))
    projectSession.reset().catch((e) => console.error("Failed to close the project:", e))
  },
  // The person's requests wait while an AI agent's call is in progress (the agent endpoint, agent-mux.ts)
  gate: async (name, args, run) => {
    const result = await (agent ? agent.multiplexer.human(run) : run())
    if (name === "setViewportSize" && typeof args[0] === "number" && typeof args[1] === "number") humanViewport = { width: args[0], height: args[1] }
    return result
  },
})
engine.register(ipcMain)

// "Allow AI agent for this project" (MCP6): a local endpoint for ONE agent, working through this editor's own engine connection
const prepareChannel = new PrepareChannel((id) => {
  const editor = page.getEditor()
  if (!editor || editor.isDestroyed()) return false
  editor.send(Channels.agentPrepare, id)
  return true
})
let agent: AgentController | null = null

// Editor extensions (editor/*.lua) run code on the host: the editor passes --editor-extensions only for a local folder
// the user trusted (extension-trust.ts). The record is in the user data folder, which no project can write.
const extensionTrust = new ExtensionTrust({
  store: new ExtensionTrustStore(path.join(userData, "extension-trust.json")),
  ask: (projectDir, scan) => askTrust(getWindow(), projectDir, scan),
  log: (message) => console.log(message),
})

// Native plugins (build.plugins) are native code inside the host: the editor passes --allow-plugins only for a local
// project the user allowed, in that folder (plugin-trust.ts). The record is in the user data folder too, and only the
// main process's dialog writes it: no page IPC or agent request carries an answer.
const pluginTrust = new PluginTrust({
  store: new PluginTrustStore(path.join(userData, "plugin-trust.json")),
  ask: (question) => askPlugins(getWindow(), question),
  log: (message) => console.log(message),
})

const projectSession = new ProjectSession({
  files,
  recent,
  settings,
  engine,
  recentRemotes,
  pins,
  publish: publishHostState,
  renderer: () => settings.renderer(),
  extensions: extensionTrust,
  plugins: pluginTrust,
  log: (message) => console.log(message),
})

// The game runs in a second host process (play-session.ts), beside the project's editor host
const play = new PlaySession({
  editor: {
    get isConnected() {
      return engine.client.isConnected
    },
    writePlaySnapshot: (scenePath) => (agent ? agent.multiplexer.human(() => engine.client.writePlaySnapshot(scenePath)) : engine.client.writePlaySnapshot(scenePath)),
  },
  // Play launches a local host process of the project's folder: a remote engine has neither
  unavailable: () =>
    projectSession.isRemote
      ? "Play mode needs a local engine: it launches a second N2EditorHost on this machine, from the project's folder"
      : null,
  projectPath: () => projectSession.projectPath,
  hostPath: () => settings.require(),
  // What the edit host was launched with, not what settings.json says now: a changed setting mustn't split the two
  renderer: () => projectSession.hostRenderer,
  // The game gets --allow-plugins by the same recorded answer as the edit host
  allowPlugins: (projectDir) => projectSession.allowPluginsFor(projectDir),
  readyTimeoutMs: () => settings.readyTimeoutMs(),
  createConnection: () => new EngineClient(),
  publish: publishPlayState,
  // The game streams as video at the size of the screen the editor is on (play-stream-size.ts), unless settings.json
  // says playStream: false
  stream: () => {
    if (!settings.playStream()) return null
    const contents = page.getEditor()
    const window = contents && !contents.isDestroyed() ? BrowserWindow.fromWebContents(contents) : null
    const display = window ? screen.getDisplayMatching(window.getBounds()) : screen.getPrimaryDisplay()
    return playStreamRequest({ ...display.size, scaleFactor: display.scaleFactor }, process.platform)
  },
  streamPacket: (packet) => {
    const editor = page.getEditor()
    if (editor && !editor.isDestroyed()) editor.send(Channels.playStreamPacket, packet)
  },
  log: (message) => console.log(message),
})
// A game outlives neither the editor host it was made from nor its connection (a stopped, restarted or crashed host)
engine.client.onClose(() => {
  play.stop("The editor host's connection ended").catch((e) => console.error("Failed to stop the game:", e))
})
registerPlayIpc(ipcMain, { page, session: play })
registerProfileIpc(ipcMain, {
  page,
  projectPath: () => projectSession.projectPath,
  dialogs: {
    save: async (options) => {
      const window = getWindow()
      const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
      return picked.canceled || !picked.filePath ? null : picked.filePath
    },
    open: async (options) => {
      const window = getWindow()
      const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      return picked.canceled ? null : (picked.filePaths[0] ?? null)
    },
  },
})

// Who may build on a remote host, as the owner (this editor's user) decides it: the question before an AI agent's build
const buildPolicy = new BuildPolicy(path.join(userData, "build-policy.json"), (message) => console.log(`[build] ${message}`))
buildPolicy.onChange((state) => {
  const editor = page.getEditor()
  if (editor && !editor.isDestroyed()) editor.send(Channels.buildPolicyUpdate, state)
})

agent = new AgentController({
  store: new AgentProjectStore(path.join(userData, "agent-projects.json")),
  userData,
  engine: engine.client,
  projectPath: () => projectSession.projectPath,
  isRemote: () => projectSession.isRemote,
  prepare: () => prepareChannel.request(),
  changed: () => {
    const editor = page.getEditor()
    if (editor && !editor.isDestroyed()) editor.send(Channels.agentDone)
  },
  confirm: (request, signal) => confirmAgentOperation(getWindow(), request, signal),
  build: {
    decide: () => buildPolicy.decide(),
    ask: (request, signal) => confirmAgentBuild(getWindow(), request, signal),
    revoke: () => buildPolicy.revoke(),
  },
  remoteBuilds: () => hasCapability(engine.client.serverInfo?.capabilities, RemoteBuildCapability),
  publish: (state: AgentState) => {
    const editor = page.getEditor()
    if (editor && !editor.isDestroyed()) editor.send(Channels.agentState, state)
  },
  humanViewport: () => humanViewport,
  log: (message) => console.log(`[agent] ${message}`),
})
registerAgentIpc(ipcMain, { page, getWindow, controller: agent, prepare: prepareChannel })
// The endpoint follows the connection: a host that ended takes the agent's endpoint with it
engine.client.onClose(() => {
  // What the owner revoked lasts until this editor's connection to the host ends
  buildPolicy.endSession()
  void agent?.refresh()
})

// The application menu. macOS: the Edit menu names the steps Undo and Redo would take, so an agent's steps ("AI: ...")
// are visible there
let menuLabels: EditMenuLabels = { undo: "", redo: "" }
let canCloseProject = false
function sendToPage(channel: string, ...args: unknown[]): void {
  const editor = page.getEditor()
  if (editor && !editor.isDestroyed()) editor.send(channel, ...args)
}
function applyAppMenu(): void {
  const closeProject = { enabled: canCloseProject, click: () => sendToPage(Channels.fileCloseProject) }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      process.platform === "darwin"
        ? buildAppMenuTemplate(app.name, (command) => sendToPage(Channels.editCommand, command), closeProject, menuLabels)
        : buildWindowMenuTemplate(closeProject)
    )
  )
}
handleResult(ipcMain, Channels.editMenuLabels, page, (labels) => {
  const l = labels as Partial<EditMenuLabels> | null
  if (typeof l?.undo !== "string" || typeof l.redo !== "string") throw new Error("labels must be {undo, redo} strings")
  menuLabels = { undo: l.undo.slice(0, 200), redo: l.redo.slice(0, 200) }
  // Only the macOS menu names the steps. Elsewhere, replacing the menu could bring its bar back over a fullscreen window.
  if (process.platform === "darwin") applyAppMenu()
})
handleResult(ipcMain, Channels.fileCanCloseProject, page, (can) => {
  if (typeof can !== "boolean") throw new Error("setCanCloseProject takes a boolean")
  canCloseProject = can
  // The item is changed where it is: the menu isn't replaced
  const item = Menu.getApplicationMenu()?.getMenuItemById(CloseProjectItemId)
  if (item) item.enabled = can
})

registerProjectIpc(ipcMain, { getWindow, page, files, recent, settings, session: projectSession })

// Builds (the Build Settings panel): the engine's n2build, run with this executable as Node, for the open local project
const buildUpdates = pageUpdates(page)
const buildFolder = new BuildFolderOpener({ shell, warn: (id, text) => builds.warn(id, text) })
const builds: N2BuildRunner = new N2BuildRunner({
  onUpdate: (update) => {
    buildUpdates.push(update)
    void buildFolder.update(update)
  },
})
// The project's native plugins (Project Settings > Native plugins): n2build plugins, never beside a build
const pluginBuildUpdates = pageUpdates(page, 100, Channels.pluginBuildUpdate)
const pluginSources = new ReportedSources()
const pluginBuilds: N2BuildRunner = new N2BuildRunner({
  onUpdate: (update) => {
    pluginSources.update(update)
    pluginBuildUpdates.push(update)
  },
})
const locateBuildScript = (): N2BuildLocation => {
  const host = settings.locate()
  return locateN2Build({ setting: settings.n2buildPath(), env: process.env, hostPath: host.problem === null ? host.path : null })
}
// A web game the remote host serves is reached the way chosen for that remote under Reach the game (frontend #106):
// a second ssh forward to the port it reported, with the ssh settings of the editor's own tunnel (Separate connection,
// protocol 1.42.0), or over the editor's own connection (Through the editor, 1.43.0). Either goes with the build, the
// connection and the editor.
const gameForwardQuit = new AbortController()
const hasPortForward = (): boolean => hasCapability(engine.client.serverInfo?.capabilities, PortForwardCapability)
const gameReaches = new GameReachStore(path.join(userData, "game-reach.json"))
const gameReach = (): GameReach => {
  const key = reachKey(projectSession.state)
  const remembered = key === null ? null : gameReaches.get(key)
  return remembered ?? defaultGameReach({ ssh: projectSession.sshRemote !== null, portForward: hasPortForward() })
}
const gameForward = new ReachingForward(
  {
    ssh: new GameForward({
      remote: () => projectSession.sshRemote,
      publish: (state) => sendToPage(Channels.buildGameUpdate, state),
      signal: gameForwardQuit.signal,
      log: (message) => console.log(`[build] ${message}`),
    }),
    editor: new EditorForward({
      client: () => (engine.client.isConnected && hasPortForward() ? engine.client : null),
      publish: (state) => sendToPage(Channels.buildGameUpdate, state),
      log: (message) => console.log(`[build] ${message}`),
    }),
  },
  gameReach
)
engine.client.onClose(() => gameForward.stop())
// Remote Play (protocol 1.44.0): the host plays the open scene and streams it. Its port is reached the way chosen for
// this remote under Reach the game, with forwards of its own beside the served game's.
const remotePlayClient = () =>
  engine.client.isConnected && projectSession.isRemote && hasCapability(engine.client.serverInfo?.capabilities, RemotePlayCapability)
    ? engine.client
    : null
const remotePlayForward = new ReachingForward(
  {
    ssh: new GameForward({
      remote: () => projectSession.sshRemote,
      publish: (state) => remotePlay.forwardChanged(state),
      signal: gameForwardQuit.signal,
      log: (message) => console.log(`[play] ${message}`),
    }),
    editor: new EditorForward({
      client: () => {
        if (!engine.client.isConnected || !hasPortForward()) return null
        const client = engine.client
        return {
          portOpen: () => client.portOpen("play"),
          portData: (stream, maxBytes, data) => client.portData(stream, maxBytes, data),
          portClose: (stream) => client.portClose(stream),
        }
      },
      publish: (state) => remotePlay.forwardChanged(state),
      log: (message) => console.log(`[play] ${message}`),
    }),
  },
  gameReach
)
const remotePlay: RemotePlaySession = new RemotePlaySession({
  client: remotePlayClient,
  forward: () => remotePlayForward,
  publish: (state) => sendToPage(Channels.remotePlayUpdate, state),
  packet: (packet) => sendToPage(Channels.remotePlayPacket, packet),
  log: (message) => console.log(`[play] ${message}`),
})
engine.client.onClose(() => remotePlay.stop("The editor host's connection ended"))
registerRemotePlayIpc(ipcMain, {
  page,
  session: remotePlay,
  availability: () => {
    if (!projectSession.isRemote) return { available: false, reason: null }
    return remotePlayClient() === null ? { available: false, reason: NoRemotePlayReason } : { available: true, reason: null }
  },
})
// A remote host that has the remoteBuild capability runs the build itself (protocol 1.38.0); this follows it
const remoteBuilds = new RemoteBuildRunner(engine.client, {
  onUpdate: (update) => buildUpdates.push(update),
  artifacts: () => hasCapability(engine.client.serverInfo?.capabilities, BuildArtifactsCapability),
  buildFiles: () => hasCapability(engine.client.serverInfo?.capabilities, BuildFilesCapability),
  serveRefusal: () =>
    serveRefusal({
      buildServe: hasCapability(engine.client.serverInfo?.capabilities, BuildServeCapability),
      ssh: projectSession.sshRemote !== null,
      portForward: hasPortForward(),
      reach: gameReach(),
    }),
  onServePort: (port) => gameForward.follow(port),
})
registerBuildIpc(ipcMain, {
  page,
  runner: builds,
  remote: {
    runner: remoteBuilds,
    supported: () => hasCapability(engine.client.serverInfo?.capabilities, RemoteBuildCapability),
    // The person picks where the archive goes, in a native dialog the page cannot answer
    download: {
      chooseFile: async (defaultName) => {
        const window = getWindow()
        const options = { title: "Save the build archive", defaultPath: defaultName }
        const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
        return picked.canceled || !picked.filePath ? null : picked.filePath
      },
      reveal: (file) => shell.showItemInFolder(file),
    },
  },
  policy: buildPolicy,
  // Open and Copy take the forward's own address (http://127.0.0.1:<port>/), never one from the page
  game: {
    forward: gameForward,
    openExternal: (url) => shell.openExternal(url),
    copy: (text) => clipboard.writeText(text),
    reach: {
      get: gameReach,
      set: (reach) => {
        const key = reachKey(projectSession.state)
        if (key === null) throw new Error("Reach the game is chosen for a remote host: connect to one first")
        gameReaches.set(key, reach)
        gameForward.reachChanged()
        return gameReach()
      },
    },
  },
  hostState: () => projectSession.state,
  locate: locateBuildScript,
  // Building or running a project with native plugins asks the same question as starting a host with them
  plugins: pluginTrust,
  blocked: () => (pluginBuilds.running ? PluginsBuildingReason : pluginStore.changing() ? PluginStoreBusyReason : null),
})
registerPluginBuildIpc(ipcMain, {
  page,
  runner: pluginBuilds,
  sources: pluginSources,
  hostState: () => projectSession.state,
  locate: locateBuildScript,
  plugins: pluginTrust,
  blocked: () => (builds.running ? OtherBuildReason : pluginStore.changing() ? PluginStoreBusyReason : null),
  open: (place) =>
    openSourceFile(place, {
      handlerOf: (url) => app.getApplicationNameForProtocol(url),
      openExternal: (url) => shell.openExternal(url),
      openPath: (file) => shell.openPath(file),
    }),
})
const pluginStore = registerPluginStoreIpc(ipcMain, {
  page,
  hostState: () => projectSession.state,
  locate: locateBuildScript,
  runner: pluginBuilds,
  building: () => builds.running || pluginBuilds.running || remoteBuilds.running,
  remote: () => {
    const name = projectSession.state.projectPath
    return name !== null && hasCapability(engine.client.serverInfo?.capabilities, PluginStoreCapability) ? { client: engine.client, name } : null
  },
  // As the plugin question (plugin-prompt.ts): a dialog the page can't answer, whose default does nothing
  ask: async ({ message, detail, button }) => {
    const window = getWindow()
    const options = { type: "warning" as const, title: "Native plugins", message, detail, buttons: [button, "Cancel"], defaultId: 1, cancelId: 1, noLink: true }
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
    return response === 0
  },
})
registerPreferencesIpc(ipcMain, { page, settings, chooseHostPath: async () => {
  const window = getWindow()
  if (!window) return null
  const result = await dialog.showOpenDialog(window, { title: "Choose N2EditorHost", properties: ["openFile"],
    filters: process.platform === "win32" ? [{ name: "Programs", extensions: ["exe"] }, { name: "All files", extensions: ["*"] }] : [] })
  return result.canceled ? null : result.filePaths[0] ?? null
} })
registerRemoteIpc(ipcMain, { page, session: projectSession, recent: recentRemotes, pins })
// Copy and paste: the page's navigator.clipboard needs permissions the editor refuses (permissions.ts), so it uses Electron's
registerClipboardIpc(ipcMain, { page, clipboard })

function createWindow(): void {
  const primaryDisplay = screen.getPrimaryDisplay()
  const { width, height } = primaryDisplay.bounds
  const { width: workW, height: workH } = primaryDisplay.workAreaSize
  const windowWidth = Math.round(workW * 0.8)
  const windowHeight = Math.round(workH * 0.8)

  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: Math.round((width - windowWidth) / 2),
    y: Math.round((height - windowHeight) / 2),
    center: true,
    fullscreen: false,
    webPreferences: {
      // A bundle (scripts/bundle.js): a sandboxed preload can require only "electron"
      preload: path.join(appRoot, "dist", "bundle", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // The page has no Node: the engine connection, the host process and the project's files are reached through
      // the typed IPC API
      sandbox: true,
      // The engine's audio starts playing on connect, without waiting for a click
      autoplayPolicy: "no-user-gesture-required",
      // Chromium throttles timers in a hidden or minimized window to about once a second, which would starve the
      // 25 ms GetAudio polling (audio-player.ts) and underrun playback, even while muted or quiet
      backgroundThrottling: false,
    },
    backgroundColor: "#1e1e1e",
  })

  playFullscreen.watch(mainWindow)

  // The page never navigates, redirects or opens windows
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault())
  mainWindow.webContents.on("will-redirect", (event) => event.preventDefault())
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }))

  // The page vetoes closing or reloading with unsaved scene changes (beforeunload, index.tsx); this is where the user
  // answers: preventDefault here lets the page go.
  const win = mainWindow
  win.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning",
      buttons: ["Discard changes", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      title: "Unsaved changes",
      message: "The open scene has unsaved changes.",
      detail: "Closing or reloading the editor now discards them.",
    })
    if (choice === 0) event.preventDefault()
  })

  mainWindow.on("closed", () => {
    mainWindow = null
    play.shutdown()
    projectSession.killHost()
  })

  mainWindow.loadFile(pagePath)
  if (openDevTools) {
    mainWindow.webContents.openDevTools()
  }
}

app.whenReady().then(() => {
  // Every permission request and check is refused, except the editor page's pointer lock (permissions.ts)
  registerPermissionHandlers(session.defaultSession, page)
  applyAppMenu()
  createWindow()
})

/** Kills the game and the editor host, synchronously (the game first: it is the one that depends on the other) */
function shutdownAll(): void {
  agent?.dispose()
  // A build (CMake, the compiler, a game it started) does not outlive the editor either
  builds.shutdown()
  pluginBuilds.shutdown()
  pluginStore.shutdown()
  remoteBuilds.shutdown()
  remotePlay.stop()
  gameForwardQuit.abort()
  gameForward.stop()
  play.shutdown()
  projectSession.shutdown()
}

// The host never outlives the editor: it's killed however the editor ends. Once connected, closing the connection
// would end it anyway (--exit-on-disconnect); the kill also covers a host still starting.
app.on("before-quit", shutdownAll)
app.on("window-all-closed", () => {
  shutdownAll()
  app.quit()
})
// Ending some other way (process.exit, a fatal error): "exit" handlers are synchronous, and so is the kill
process.on("exit", shutdownAll)
// Ctrl+C in the terminal that started the editor, or a kill: quit properly instead of dying with the host running
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    shutdownAll()
    app.quit()
  })
}
