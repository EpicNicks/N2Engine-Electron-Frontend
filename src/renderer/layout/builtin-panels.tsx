// The editor's panels, registered: where each starts and what may be done with it. The panels themselves are untouched
// (each is the component that was mounted by hand before); a new panel is one more entry here.
import { ComponentType } from "preact"
import { AssetsPanel } from "../assets-panel"
import { ConsolePanel } from "../console-panel"
import { EntitiesPanel } from "../entities-panel"
import { HierarchyPanel } from "../hierarchy-panel"
import { HistoryPanel } from "../history-panel"
import { InspectorPanel } from "../inspector-panel"
import { ProjectSettingsPanel } from "../project-settings-panel"
import { BuildSettingsPanel } from "../build-settings-panel"
import { EnginePanel } from "../panels"
import { ProfilerPanel } from "../profiler-panel"
import { Viewport } from "../viewport-panel"
import { RemotePlayPanel } from "../remote-play-panel"
import { PanelRegistry } from "./panel-registry"

type PanelComponent = ComponentType<Record<string, never>>

export function builtinPanels(): PanelRegistry<PanelComponent> {
  const registry = new PanelRegistry<PanelComponent>()
  registry.register({
    id: "assets",
    title: "Assets",
    icon: "📁",
    component: AssetsPanel as PanelComponent,
    defaultRegion: "left",
    closable: true,
    singleton: true,
  })
  // The viewport is the editor's centre: it can't be closed, so a stale layout can never hide it. Its frame loop runs
  // only while it is shown: a hidden viewport is unmounted (its renderer stops asking the host for frames), not paused
  registry.register({
    id: "viewport",
    title: "Viewport",
    component: Viewport as PanelComponent,
    defaultRegion: "center",
    closable: false,
    singleton: true,
    unmountWhenHidden: true,
  })
  // Remote Play is a tab beside the viewport, opened by Play on a remote host
  registry.register({
    id: "remotePlay",
    title: "Remote Play",
    icon: "📡",
    component: RemotePlayPanel as PanelComponent,
    defaultRegion: "center",
    closable: true,
    startsClosed: true,
    singleton: true,
  })
  registry.register({
    id: "console",
    title: "Console",
    component: ConsolePanel as PanelComponent,
    defaultRegion: "bottom",
    closable: true,
    singleton: true,
    tabBar: "always",
    unmountWhenHidden: true,
  })
  // The history shares the console's stack (a tab beside it); closed, it listens to nothing
  registry.register({
    id: "history",
    title: "History",
    icon: "🕘",
    component: HistoryPanel as PanelComponent,
    defaultRegion: "bottom",
    closable: true,
    singleton: true,
    unmountWhenHidden: true,
  })
  // The profiler (FE-S5) is a tab beside the console and the history; it polls the host only while it is shown
  registry.register({
    id: "profiler",
    title: "Profiler",
    icon: "⏱",
    component: ProfilerPanel as PanelComponent,
    defaultRegion: "bottom",
    closable: true,
    singleton: true,
    unmountWhenHidden: true,
  })
  // The entities of the running game (protocol 1.48.0), a tab beside the profiler; it too polls only while it is shown
  registry.register({
    id: "entities",
    title: "Entities",
    icon: "✦",
    component: EntitiesPanel as PanelComponent,
    defaultRegion: "bottom",
    closable: true,
    startsClosed: true,
    singleton: true,
    unmountWhenHidden: true,
  })
  // The right region stacks three panels, each as high as it always was
  registry.register({
    id: "hierarchy",
    title: "Hierarchy",
    icon: "🎬",
    component: HierarchyPanel as PanelComponent,
    defaultRegion: "right",
    defaultGroup: 0,
    closable: true,
    singleton: true,
    sizing: { flex: "0 0 30%" },
  })
  registry.register({
    id: "inspector",
    title: "Inspector",
    icon: "⚙️",
    component: InspectorPanel as PanelComponent,
    defaultRegion: "right",
    defaultGroup: 1,
    closable: true,
    singleton: true,
  })
  // The project settings are a tab beside the inspector: a form per section, applied to project.n2proj by the host
  registry.register({
    id: "projectSettings",
    title: "Project Settings",
    icon: "🛠",
    component: ProjectSettingsPanel as PanelComponent,
    defaultRegion: "right",
    defaultGroup: 1,
    closable: true,
    singleton: true,
  })
  // Build Settings (build targets stage 3) is a tab beside the project settings: the targets, their settings and n2build
  registry.register({
    id: "buildSettings",
    title: "Build Settings",
    icon: "📦",
    component: BuildSettingsPanel as PanelComponent,
    defaultRegion: "right",
    defaultGroup: 1,
    closable: true,
    singleton: true,
  })
  registry.register({
    id: "engine",
    title: "Engine",
    icon: "🩺",
    component: EnginePanel as PanelComponent,
    defaultRegion: "right",
    defaultGroup: 2,
    closable: true,
    singleton: true,
    sizing: { flex: "0 0 auto", maxHeight: "30%" },
  })
  return registry
}
