import type { AgentApi, BuildApi, RemotePlayApi, EditMenuApi, FileMenuApi, PreferencesApi, EngineApi, HostApi, PlayApi, PluginBuildApi, PluginStoreApi, ProfileApi, ProjectApi, RemoteApi, SystemClipboardApi, WindowFullscreenApi } from "../shared/api"

// What the preload exposes (src/preload/preload.ts)
declare global {
  interface Window {
    preferences: PreferencesApi
    engine: EngineApi
    host: HostApi
    play: PlayApi
    /** Saving and opening the captures of the Profiler panel */
    profile: ProfileApi
    /** The editor window's fullscreen (Play Fullscreen) */
    windowFullscreen: WindowFullscreenApi
    project: ProjectApi
    remote: RemoteApi
    editMenu: EditMenuApi
    fileMenu: FileMenuApi
    agent: AgentApi
    /** n2build through the main process (the Build Settings panel) */
    build: BuildApi
    /** n2build plugins through the main process (Project Settings > Native plugins) */
    pluginBuild: PluginBuildApi
    /** Adding and removing native plugins through the main process */
    pluginStore: PluginStoreApi
    /** Remote Play through the main process */
    remotePlay: RemotePlayApi
    /** The system clipboard through the main process; absent outside Electron (system-clipboard.ts falls back) */
    systemClipboard?: SystemClipboardApi
  }
}
