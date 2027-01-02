// The typed API between the page and the Electron main process. The page (sandboxed, no Node) sees window.engine
// and window.project; the preload forwards each call over IPC; the main process owns the engine connection and the
// project's files. Types and plain constants only: this file is imported by all three sides.

import type { NavMeshGround } from "../protocol/nav-mesh"
import type { PlayStreamConfig } from "../protocol/play-stream"
import type { RemotePlaySettings } from "../protocol/remote-play"
import type {
  AssetDetails,
  AssetListResponse,
  AssetMove,
  AssetsMovedResult,
  AutosaveInfo,
  CameraPositionResponse,
  EditResultResponse,
  EditorCameraResponse,
  PickResultResponse,
  PickHitInfo,
  BoundsResponse,
  ComponentSchema,
  EngineHealthResponse,
  EngineStats,
  ProfileInfo,
  EntityComponentTypesInfo,
  DecisionInfo,
  AnimationsInfo,
  StoreEntityInfo,
  StoreEntityListInfo,
  ClipboardPayload,
  EntityDataResponse,
  EventsResponse,
  FrameDataResponse,
  FrameUpdateResponse,
  HierarchyResponse,
  HistoryResponse,
  InputEvent,
  LuaSyntaxResult,
  NetworkSettingsInfo,
  ShaderInfo,
  NetworkValidationReport,
  PhysicsBackendsInfo,
  PluginsInfo,
  PrefabOverridesInfo,
  ProjectInfoResponse,
  SceneInfoResponse,
  ServerInfoResponse,
  Quat,
  Vec3,
} from "../protocol/protocol.generated"
import type { AssetPreview } from "../protocol/editor-tooling"
import type { GameReach } from "../protocol/remote-build"
import type { PrefabStage, PrefabStageMode } from "../protocol/prefab-stage"
import type { AudioSamples } from "../audio-stream"
import type { ExtensionsInfo, ExtensionsResult, ExtensionsUi, InvokeResult } from "../protocol/extensions"

/** Protocol commands, each forwarded to the EngineClient method of the same name in the main process */
export interface EngineCommands {
  renderFrame(): Promise<FrameDataResponse>
  setViewportSize(width: number, height: number): Promise<void>
  /**
   * The editor view's frame (RGBA, top row first) only when it changed since sinceRevision (0: whenever; protocol
   * 1.7.0): modified false carries the current revision and no pixels
   */
  renderFrameIfChanged(sinceRevision: number): Promise<FrameUpdateResponse>
  /** The editor camera's pose (protocol 1.7.0); the server owns it, it isn't saved and isn't part of undo */
  setEditorCamera(
    position: Vec3,
    rotation: Quat,
    fovY: number,
    orthographic: boolean,
    orthoSize: number,
    nearPlane: number,
    farPlane: number
  ): Promise<void>
  /** The editor camera as stored, with the view and projection matrices frames are rendered with */
  /**
   * Whether the editor view draws wireframe (protocol 1.17.0; view-only, not saved, refused by a play host), and since 1.46.0
   * the game's screen-space UI in the world, laid out for uiWidth x uiHeight (0 x 0: the viewport's size)
   */
  setEditorViewOptions(wireframe: boolean, ui: boolean, uiWidth: number, uiHeight: number): Promise<void>
  /** Compiles Lua text on the host without running it (protocol 1.17.0); a Read command, fine in a read-only session */
  checkLuaSyntax(text: string, chunkName: string): Promise<LuaSyntaxResult>
  /** A texture's RGBA pixels (longest edge at most maxSize, 1..256) or an audio clip's peaks (protocol 1.17.0) */
  getAssetPreview(uuidOrPath: string, maxSize: number): Promise<AssetPreview>
  getEditorCamera(): Promise<EditorCameraResponse>
  /** The object under a pixel of the editor view (protocol 1.8.0; frame pixels, top-left origin); entityId "" is a miss */
  pickEntity(x: number, y: number, includeInactive: boolean): Promise<PickResultResponse>
  /** Everything under a pixel of the editor view, nearest first, each object once (protocol 1.47.0; maxHits 1..64); empty for a miss */
  pickEntities(x: number, y: number, includeInactive: boolean, maxHits: number): Promise<PickHitInfo[]>
  /** World boxes of objects (protocol 1.8.0; at most MaxEntityBoundsIds ids); an object that can't be measured has no entry */
  getEntityBounds(entityIds: string[]): Promise<BoundsResponse>
  /**
   * Drains the server's audio stream: only the page's AudioPlayer should call it, or the player loses audio.
   * Null when the server has no audio stream (not on a loopback device).
   */
  getAudio(): Promise<AudioSamples | null>

  setCameraPosition(x: number, y: number, z: number): Promise<void>
  getCameraPosition(): Promise<CameraPositionResponse>

  /** Scenes of the project (protocol 1.3): a scene is a .scene file, a path like res://assets/scenes/main.scene */
  openScene(path: string): Promise<SceneInfoResponse>
  /** Empty path: the scene's own file */
  saveSceneToFile(path: string): Promise<SceneInfoResponse>
  newScene(path: string, name: string): Promise<SceneInfoResponse>
  getOpenScene(): Promise<SceneInfoResponse>

  /** The project (protocol 1.3): project.n2proj and its settings */
  getProjectInfo(): Promise<ProjectInfoResponse>
  /** settings: a JSON merge patch object (RFC 7386: a null value removes the key) */
  setProjectSettings(settings: JsonObject): Promise<ProjectInfoResponse>
  setStartupScene(path: string): Promise<ProjectInfoResponse>
  /**
   * Protocol 1.29.0 (buildTargets capability): changes project.n2proj's build.targets with a JSON merge patch (a target
   * or a key set to null is removed). The host refuses secret-looking keys and PEM blocks, and names the key at fault.
   */
  setBuildTargets(targets: JsonObject): Promise<ProjectInfoResponse>
  /**
   * Protocol 1.30.0 (buildSettings capability): changes the build-wide settings with a JSON merge patch (null removes a
   * key): strictFp, and since 1.36.0 (buildIcon capability) icon, the project's build.icon,
   * and since 1.56.0 (fontAtlases capability) fontAtlases, build.fontAtlases.
   */
  setBuildSettings(settings: JsonObject): Promise<ProjectInfoResponse>

  createScript(name: string): Promise<string>
  rescanAssets(): Promise<void>
  /**
   * The assets of a folder and its subfolders (protocol 1.9.0): folder is res://... (empty: the whole assets folder),
   * recursive lists everything below. Sorted, not paged; folders are res:// paths found on disk, empty ones too.
   */
  listAssets(folder: string, recursive: boolean): Promise<AssetListResponse>
  /** One asset by res:// path or UUID: its info, import settings (customData) and whether the engine holds it */
  getAssetInfo(uuidOrPath: string): Promise<AssetDetails>
  /**
   * Replaces an asset's import settings with a JSON object (at most 64 KiB) and saves its .meta; the next load of the
   * asset uses them. An assetsChanged event lists the path as modified.
   */
  setImportSettings(path: string, customData: JsonObject): Promise<void>
  /** A text file (.lua, .scene, .json, .txt ...; at most 4 MiB of valid UTF-8), exactly as it is on disk */
  readTextAsset(path: string): Promise<string>
  /**
   * Writes a text file as it is given (made when missing, in a folder that exists); a script an object holds is
   * reloaded, and a script error is a log event, not an Error. Refused for the open scene's own file.
   */
  writeTextAsset(path: string, text: string): Promise<void>
  /** Makes a .lua file from the behaviour-script template and the folders above it; answers its path and UUID */
  createScriptAsset(path: string, className: string): Promise<{ path: string; uuid: string }>
  /** Makes a folder and those above it that are missing; Ok when it exists */
  createFolder(path: string): Promise<void>
  /** Moves assets and folders, all or nothing (protocol 1.24.0; 1..MaxAssetMoves {from, to} pairs); see EngineClient.moveAssets */
  moveAssets(moves: AssetMove[]): Promise<AssetsMovedResult>

  getEngineHealth(): Promise<EngineHealthResponse>
  /**
   * Protocol 1.28.0 (engineStats capability): the host's frame records after sinceFrame, the last frame's render
   * counters and its scene, Lua, physics and process figures (a Read command that never logs; the Profiler polls it)
   */
  getEngineStats(sinceFrame: number): Promise<EngineStats>

  /**
   * PollEvents: the host's events after afterSeq in epoch (0, 0 for everything it still keeps), at most maxEvents
   * (the host caps a response at 1024). Poll again with the response's epoch and nextSeq (see EventPump).
   */
  pollEvents(epoch: number, afterSeq: number, maxEvents: number): Promise<EventsResponse>

  createEntity(name: string): Promise<string>
  destroyEntity(entityId: string): Promise<void>

  setEntityTransform(entityId: string, position: Vec3, rotation: Vec3, scale: Vec3): Promise<void>
  getEntityTransform(entityId: string): Promise<{ position: Vec3; rotation: Vec3; scale: Vec3 }>

  /**
   * The loaded scene's objects as one flat depth-first list (a parent before its children), and the scene revision
   * it was read at (protocol 1.4). Refetch it when a sceneChanged event moves the revision. Error with no scene.
   */
  getHierarchy(): Promise<HierarchyResponse>
  /**
   * Makes an object with a transform (protocol 1.4). preset: empty/Empty, Cube, Sphere, Quad, Light or
   * DirectionalLight, PointLight, SpotLight. An empty name is the preset's own. parentId empty: a root of the scene.
   * siblingIndex: its place among its siblings, -1 (or past the last) for the last. Answers the new object's id.
   */
  createEntityEx(name: string, parentId: string, siblingIndex: number, preset: string): Promise<string>
  /**
   * Moves an object under another (empty parentId: a root) at siblingIndex among its new siblings (-1 or past the
   * last: the last); also reorders within one parent. keepWorldTransform true keeps where it is in the world (its
   * local transform changes), false keeps its local transform. Error for a parent that is the object or under it.
   */
  setEntityParent(entityId: string, parentId: string, siblingIndex: number, keepWorldTransform: boolean): Promise<void>
  /**
   * Changes an object's own properties: any of name (string), active (boolean), tag (string), layer (integer 0 to
   * 31). An unknown key or a bad value is an Error and nothing changes.
   */
  setEntityProperties(entityId: string, properties: JsonObject): Promise<void>
  /** Copies an object and everything under it, right after the original among its siblings; answers the copy's id */
  duplicateEntity(entityId: string): Promise<string>
  /** Protocol 1.18.0: the topmost of the objects with what is under them as an n2engine.entities payload (a copy) */
  serializeEntities(ids: string[]): Promise<ClipboardPayload>
  /** Protocol 1.18.0: builds the payload's JSON text (a paste) as one undo step; answers the new roots' ids */
  instantiateEntities(clipboard: string, parentId: string, siblingIndex: number, keepExternalRefs: boolean): Promise<string[]>
  /** Protocol 1.19.0: writes the object as a .prefab file and links it; overwrite replaces an existing file (a Write command; refused in play) */
  createPrefab(entityId: string, path: string, overwrite: boolean): Promise<{ path: string; uuid: string }>
  /** Protocol 1.19.0: builds a prefab (asset UUID or path) under parentId at siblingIndex as one undo step; answers the new root's id */
  instantiatePrefab(uuidOrPath: string, parentId: string, siblingIndex: number, hasPosition: boolean, position: Vec3): Promise<string>
  /** Protocol 1.19.0: overwrites the linked prefab file with the object (refused in play) */
  applyPrefab(entityId: string): Promise<void>
  /** Protocol 1.19.0: clears the object's link to its prefab (one undo step); completely (1.34.0) unpacks the instances inside too */
  unpackPrefab(entityId: string, completely: boolean): Promise<void>
  /** Protocol 1.33.0 (prefabNesting): the changes of the prefab instance the object is in (a Read command) */
  getPrefabOverrides(entityId: string): Promise<PrefabOverridesInfo>
  /** Protocol 1.33.0: reverts the named changes of that instance, one undo step (a Write command) */
  revertPrefabOverrides(entityId: string, targets: unknown[]): Promise<void>
  /** Protocol 1.34.0 (prefabOverridesApply): writes the named changes into the prefab at level of the link path (a Write command; refused in play) */
  applyPrefabOverrides(entityId: string, targets: unknown[], level: number): Promise<void>
  /** Protocol 1.20.0 (physicsBackends capability): the 3D physics backends the host has, what each declares, and which the project uses (a Read command) */
  getPhysicsBackends(): Promise<PhysicsBackendsInfo>
  /** Protocol 1.20.0: sets physics.backend ("physx" or "jolt"); takes effect at the next play session or host start. A Write command: refused in play, on a read-only host and for a viewer */
  setPhysicsBackend(backend: string): Promise<PhysicsBackendsInfo>
  /** Protocol 1.21.0 (networkPanel capability): the network preset, the three preset bundles row by row, the customisation and the nudge (a Read command) */
  getNetworkSettings(): Promise<NetworkSettingsInfo>
  /** Protocol 1.32.0 (shaders capability): a Shader asset's header, parameters and cook state, by UUID or res:// path (a Read command) */
  getShaderInfo(uuidOrPath: string): Promise<ShaderInfo>
  /** Protocol 1.37.0 (plugins capability): what the host did about the project's native plugins when it started (a Read command; nothing changes it) */
  getPlugins(): Promise<PluginsInfo>
  /** Protocol 1.21.0: sets the network preset (empty keeps it) and the tunable network settings (a merge patch of the network block); takes effect at the next play session or host start. A Write command */
  setNetworkSettings(preset: string, settings: JsonObject): Promise<NetworkSettingsInfo>
  /** Protocol 1.21.0: the startup checks of a preset ("none", "authoritative", "deterministic", or empty for the project's own), without starting anything (a Read command) */
  getNetworkValidation(preset: string): Promise<NetworkValidationReport>
  /** Protocol 1.26.0 (prefabStage capability): opens a prefab for editing, parking the open scene; answers the stage */
  openPrefabStage(uuidOrPath: string, mode: PrefabStageMode, anchorEntityId: string): Promise<PrefabStage | null>
  /** Protocol 1.26.0: Isolated or In Scene (not an edit) */
  setPrefabStageMode(mode: PrefabStageMode): Promise<PrefabStage | null>
  /** Protocol 1.26.0: writes the stage to its .prefab file */
  savePrefabStage(): Promise<PrefabStage | null>
  /** Protocol 1.26.0: closes the stage (refused with unsaved changes unless discard); answers null */
  closePrefabStage(discard: boolean): Promise<PrefabStage | null>
  /** Protocol 1.26.0: the open stage, or null (a Read command) */
  getPrefabStage(): Promise<PrefabStage | null>
  /** One object in full: header, local transform, components' saved values, and its local-to-world matrix */
  getEntity(entityId: string): Promise<EntityDataResponse>
  /** Sets an object's transform relative to its parent; rotation is a quaternion (the host normalises it) */
  setLocalTransform(entityId: string, position: Vec3, rotation: Quat, scale: Vec3): Promise<void>

  /**
   * Every component type the host can create (protocol 1.5), sorted by name, each with its fields, whether an object
   * can have only one (singleton) and its defaults. Needs no scene; the types don't change while the host runs.
   */
  getComponentTypes(): Promise<ComponentSchema[]>
  /**
   * Adds a component of a listed type, with its default values, to an object. Answers its UUID and its values (what
   * getComponent gives). Error for an unknown type, or a singleton the object already has.
   */
  addComponent(entityId: string, typeName: string): Promise<{ componentId: string; values: unknown }>
  removeComponent(entityId: string, componentId: string): Promise<void>
  /**
   * Sets fields of one component from a partial of what getComponent returns, all or nothing (an Error names the
   * field that was refused). Answers the component's values as stored (a clamped number, an enum in its canonical
   * spelling). A request that changes scriptUUID mustn't also send scriptData.
   */
  setComponentFields(entityId: string, componentId: string, values: JsonObject): Promise<unknown>
  /** A component's saved values, the JSON getEntity lists under components */
  getComponent(entityId: string, componentId: string): Promise<unknown>
  /** A LuaComponent's fields as its script declares them (each with container "scriptData"); ask again after the script changes */
  getLuaFields(entityId: string, componentId: string): Promise<ComponentSchema>
  /** The component types an entity can have (protocol 1.48.0): what an EntityObject's _components is edited through */
  getEntityComponentTypes(): Promise<EntityComponentTypesInfo>
  /** Bakes a NavMeshSurface to a file and sets its field (protocol 1.49.0); an empty path is the file it has, or a new one */
  bakeNavMesh(entityId: string, componentId: string, path: string, overwrite: boolean): Promise<{ path: string; uuid: string }>
  /** The clips of an Animator (protocol 1.51.0) */
  getAnimations(entityId: string, componentId: string): Promise<AnimationsInfo>
  /** Shows a clip at one moment (seconds) in the editor view, not in the scene; an empty clip ends that (protocol 1.51.0) */
  previewAnimation(entityId: string, componentId: string, clip: string, time: number): Promise<void>
  /** The ground of a NavMeshSurface, to draw it (protocol 1.49.0) */
  getNavMesh(entityId: string, componentId: string, maxTriangles: number): Promise<NavMeshGround>

  /**
   * Undoes the latest step that is done (protocol 1.6): answers its label, the scene revisions after it and what can
   * still be undone or redone. Error with nothing to undo, while an edit group is open, and outside edit mode.
   */
  undo(): Promise<EditResultResponse>
  /** Redoes the step undone last; the same errors */
  redo(): Promise<EditResultResponse>
  /**
   * Starts an edit group: every edit until the matching endEditGroup is one undo step named label. Groups nest (16
   * deep); the host ends a group its client left open when the connection closes and at the next Hello.
   */
  beginEditGroup(label: string): Promise<void>
  /** Ends the innermost edit group; Error when none is open */
  endEditGroup(): Promise<void>
  /** Every step, oldest first, and the cursor: the first cursor steps are done, the rest undone */
  getHistory(): Promise<HistoryResponse>
  /** Whether the open scene has an autosave (a crash left one), and where it is, how large and when it was written */
  getAutosave(): Promise<AutosaveInfo>
  /** Replaces the open scene's content with its autosave, as one undoable step; answers the scene */
  restoreAutosave(): Promise<SceneInfoResponse>
  /** Deletes the open scene's autosave; not an error when there is none */
  discardAutosave(): Promise<void>
  /**
   * Protocol 1.52.0: writes the open scene's unsaved changes to its autosave now, so that a restarted host can restore
   * them. exists is false when nothing is unsaved; rejects when they could not be kept
   */
  flushAutosave(): Promise<AutosaveInfo>

  /**
   * The host's Lua editor extensions (protocol 1.14.0, see EngineClient.listEditorExtensions). Never rejects: the
   * answer says "unsupported" (an older host), or an error with a kind (ExtensionsResult).
   */
  listEditorExtensions(): Promise<ExtensionsResult<ExtensionsInfo>>
  /** The menu items the extensions declared (data: no Lua runs) */
  getEditorUi(): Promise<ExtensionsResult<ExtensionsUi>>
  /** Loads every extension file again (an Admin command) */
  reloadEditorExtensions(): Promise<ExtensionsResult<ExtensionsInfo>>
  /**
   * Runs a menu item as one undo step (protocol 1.15.0): selection is object UUIDs (at most 4096), params the
   * item's form values, uiRevision the one of the GetEditorUi the item came from. Never rejects.
   */
  invokeMenuItem(
    itemId: string,
    selection: string[],
    params: JsonObject,
    uiRevision: number
  ): Promise<ExtensionsResult<InvokeResult>>
  /**
   * Runs a button of an extension's inspector section on one component as one undo step (protocol 1.16.0):
   * componentId is the component's UUID, actionId the button's id, params the button's form values, uiRevision the one
   * of the GetEditorUi the button came from. Never rejects.
   */
  invokeInspectorAction(
    componentId: string,
    actionId: string,
    params: JsonObject,
    uiRevision: number
  ): Promise<ExtensionsResult<InvokeResult>>
}

export type EngineCommandName = keyof EngineCommands

/**
 * The type of each argument of a forwarded command, checked by the main process before the call (the page is not
 * trusted to send what the TypeScript types say)
 */
export type ArgKind = "inputEvents" | "string" | "number" | "int32" | "uint32" | "bool" | "vec3" | "quat" | "jsonObject" | "jsonArray" | "stringArray" | "assetMoves" | "stageMode"

/** MoveAsset takes at most this many {from, to} pairs (the host refuses more) */
export const MaxAssetMoves = 256

/** GetEntityBounds takes at most this many ids (the host refuses more) */
export const MaxEntityBoundsIds = 4096

/** A plain JSON object (not an array): what a merge patch is */
export type JsonObject = { [key: string]: unknown }

/** Every forwarded command and its arguments; the main process refuses any other name */
export const EngineCommandArgs = {
  renderFrame: [],
  setViewportSize: ["int32", "int32"],
  renderFrameIfChanged: ["uint32"],
  setEditorCamera: ["vec3", "quat", "number", "bool", "number", "number", "number"],
  setEditorViewOptions: ["bool", "bool", "uint32", "uint32"],
  checkLuaSyntax: ["string", "string"],
  getAssetPreview: ["string", "uint32"],
  getEditorCamera: [],
  pickEntity: ["number", "number", "bool"],
  pickEntities: ["number", "number", "bool", "uint32"],
  getEntityBounds: ["stringArray"],
  getAudio: [],
  setCameraPosition: ["number", "number", "number"],
  getCameraPosition: [],

  openScene: ["string"],
  saveSceneToFile: ["string"],
  newScene: ["string", "string"],
  getOpenScene: [],
  getProjectInfo: [],
  setProjectSettings: ["jsonObject"],
  setBuildTargets: ["jsonObject"],
  setBuildSettings: ["jsonObject"],
  setStartupScene: ["string"],
  createScript: ["string"],
  rescanAssets: [],
  listAssets: ["string", "bool"],
  getAssetInfo: ["string"],
  setImportSettings: ["string", "jsonObject"],
  readTextAsset: ["string"],
  writeTextAsset: ["string", "string"],
  createScriptAsset: ["string", "string"],
  createFolder: ["string"],
  moveAssets: ["assetMoves"],
  getEngineHealth: [],
  getEngineStats: ["uint32"],
  pollEvents: ["uint32", "uint32", "uint32"],
  createEntity: ["string"],
  destroyEntity: ["string"],

  setEntityTransform: ["string", "vec3", "vec3", "vec3"],
  getEntityTransform: ["string"],
  getHierarchy: [],
  createEntityEx: ["string", "string", "int32", "string"],
  setEntityParent: ["string", "string", "int32", "bool"],
  setEntityProperties: ["string", "jsonObject"],
  duplicateEntity: ["string"],
  serializeEntities: ["stringArray"],
  instantiateEntities: ["string", "string", "int32", "bool"],
  createPrefab: ["string", "string", "bool"],
  instantiatePrefab: ["string", "string", "int32", "bool", "vec3"],
  applyPrefab: ["string"],
  unpackPrefab: ["string", "bool"],
  getPrefabOverrides: ["string"],
  revertPrefabOverrides: ["string", "jsonArray"],
  applyPrefabOverrides: ["string", "jsonArray", "int32"],
  getPhysicsBackends: [],
  setPhysicsBackend: ["string"],
  getNetworkSettings: [],
  getShaderInfo: ["string"],
  getPlugins: [],
  setNetworkSettings: ["string", "jsonObject"],
  getNetworkValidation: ["string"],
  openPrefabStage: ["string", "stageMode", "string"],
  setPrefabStageMode: ["stageMode"],
  savePrefabStage: [],
  closePrefabStage: ["bool"],
  getPrefabStage: [],
  getEntity: ["string"],
  setLocalTransform: ["string", "vec3", "quat", "vec3"],
  getComponentTypes: [],
  addComponent: ["string", "string"],
  removeComponent: ["string", "string"],
  setComponentFields: ["string", "string", "jsonObject"],
  getComponent: ["string", "string"],
  getLuaFields: ["string", "string"],
  getEntityComponentTypes: [],
  bakeNavMesh: ["string", "string", "string", "bool"],
  getNavMesh: ["string", "string", "uint32"],
  getAnimations: ["string", "string"],
  previewAnimation: ["string", "string", "string", "number"],

  undo: [],
  redo: [],
  beginEditGroup: ["string"],
  endEditGroup: [],
  getHistory: [],
  getAutosave: [],
  restoreAutosave: [],
  discardAutosave: [],
  flushAutosave: [],

  listEditorExtensions: [],
  getEditorUi: [],
  reloadEditorExtensions: [],
  invokeMenuItem: ["string", "stringArray", "jsonObject", "uint32"],
  invokeInspectorAction: ["string", "string", "jsonObject", "uint32"],
} as const satisfies { readonly [K in EngineCommandName]: readonly ArgKind[] }

export const EngineCommandNames = Object.keys(EngineCommandArgs) as EngineCommandName[]

// A compile-time check that each command's ArgKinds match its signature in EngineCommands
interface ArgKindTypes {
  string: string
  number: number
  int32: number
  uint32: number
  bool: boolean
  vec3: Vec3
  quat: Quat
  jsonObject: JsonObject
  jsonArray: unknown[]
  stringArray: string[]
  assetMoves: AssetMove[]
  inputEvents: InputEvent[]
  stageMode: PrefabStageMode
}
type KindsToArgs<T extends readonly ArgKind[]> = { -readonly [I in keyof T]: ArgKindTypes[T[I]] }
type ArgsMatch = {
  [K in EngineCommandName]: [KindsToArgs<(typeof EngineCommandArgs)[K]>] extends [Parameters<EngineCommands[K]>]
    ? [Parameters<EngineCommands[K]>] extends [KindsToArgs<(typeof EngineCommandArgs)[K]>]
      ? true
      : K
    : K
}
/** Names a command whose ArgKinds don't match its signature */
export type MismatchedCommandArgs = Exclude<ArgsMatch[EngineCommandName], true>
export const engineCommandArgsMatchSignatures: [MismatchedCommandArgs] extends [never] ? true : MismatchedCommandArgs =
  true

/** The host's answer to Hello: its protocol and engine versions, capabilities, and whether it has a project */
export type ServerInfo = ServerInfoResponse

/** The engine connection as the main process last reported it; a higher epoch is newer */
export interface ConnectionState {
  connected: boolean
  epoch: number
  /** The connected host's answer to Hello; null when not connected */
  serverInfo: ServerInfo | null
}

/** window.engine */
export interface EngineApi extends EngineCommands {
  /**
   * Whether the editor is connected to the project's host (the last known state, kept up to date by the main
   * process, so it's synchronous). The main process connects once it has launched the host (window.host); the page
   * never picks a host, a port or a token.
   */
  isConnected(): boolean
  /** The connected host's answer to Hello (as last reported, like isConnected); null when not connected */
  serverInfo(): ServerInfo | null
  /** Called when the connection opens or closes, including when the host drops it */
  onConnectionChange(listener: (connected: boolean) => void): void
}

/** Where N2EditorHost is (HostSettings): the configured path, else N2ENGINE_HOST, or not set */
export interface HostLocation {
  path: string | null
  source: "env" | "setting" | null
  /** Why the path can't be used (missing, not a file); null when it can, or when there is no path */
  problem: string | null
  /**
   * Whether this host can create projects: its --help lists --create (engine #90). null when unknown: no usable
   * path, or asking it failed.
   */
  canCreate: boolean | null
}

/** What opening a folder did */
export type OpenProjectResult =
  /** It is open, its host running and connected */
  | { kind: "opened"; path: string }
  /**
   * The folder has no project.n2proj (engine #90 needs one), so no host was started: the editor can offer to make
   * it a project, keeping its files and its assets' UUIDs (create with adopt)
   */
  | { kind: "notAProject"; path: string; message: string }

/** What creating a project did */
export type CreateProjectResult =
  /** Created and opened */
  | { kind: "opened"; path: string }
  /** The folder already has a project.n2proj, and nothing was changed: the editor can offer to open it */
  | { kind: "alreadyAProject"; path: string; message: string }

/**
 * The project's editor host process, which the main process launches for the open project:
 * - stopped: none (no project, or it was stopped);
 * - starting: launched, waiting for its ready line and the connection;
 * - running: connected;
 * - exited: it ended on its own (crashed, or its session ended), see message;
 * - failed: it couldn't be launched or connected to, see message.
 */
export type HostMode = "local" | "remote"

export type HostStatus = "stopped" | "starting" | "running" | "exited" | "failed"

export interface HostState {
  status: HostStatus
  /**
   * local: N2EditorHost launched by the editor for a project folder. remote: a host that is already running elsewhere,
   * reached through an SSH tunnel (window.remote); the "host" process is then the tunnel's ssh, which is never the
   * host: ending it doesn't end the host, and the editor can't start, stop or restart it.
   */
  mode: HostMode
  /** In remote mode: true when connected at the host's own address (no SSH tunnel); absent or false for a tunnel */
  direct?: boolean
  /** Counts launches: a higher one is a newer host process (the console starts a new log for it) */
  launch: number
  /** The project the host is (or was) for; in remote mode the remote's name (user@host:port) */
  projectPath: string | null
  /** Why it failed or exited, with its last output lines (the tunnel's ssh stderr in remote mode); null otherwise */
  message: string | null
  /**
   * Local mode only: what the open project's editor/ folder holds and the trust the user gave it (see
   * ExtensionTrustState). Absent for a remote engine, with no project, and for a project with no .lua file in editor/.
   */
  extensionTrust?: ExtensionTrustState
  /**
   * Local mode only: the native plugins the open project lists (build.plugins) and the user's answer about them (see
   * PluginTrustState). Absent for a remote engine, with no project, and for a project that lists none.
   */
  pluginTrust?: PluginTrustState
}

/**
 * A local project that lists native plugins, and where they stand. A plugin is native code that runs inside the host
 * with the user's rights; the editor starts hosts with --allow-plugins only after the user allowed them for this
 * project in this folder (see main/plugin-trust.ts). The editor's host loads them too (it calls none of their
 * functions), so that what they register exists in the editor; a game calls them.
 */
export interface PluginTrustState {
  /** The names build.plugins lists (letters, digits, '-' and '_'; at most 64); empty with a listError */
  plugins: string[]
  /** Why build.plugins can't be used (the host loads none then) */
  listError?: string
  /**
   * The recorded answer; null when there is none (the question wasn't answered, or couldn't be recorded) or when the
   * one recorded was given for another plugin list
   */
  answer: "allowed" | "declined" | null
  /** An answer was recorded for another plugin list than the project's now, so it no longer holds (it is asked again) */
  listChanged?: boolean
  /**
   * The running (or last) editor host was started with --allow-plugins. It can differ from answer only after an answer
   * given at Play (which does not restart the editor's host) or a restart that failed; the page then offers a restart.
   */
  hostAllowed: boolean
}

/**
 * A local project that has editor extensions (editor/*.lua), and where they stand. Extension code runs on the editor
 * host, never in the editor window; the host loads it only when the user trusted this folder (see main/extension-trust.ts).
 */
export interface ExtensionTrustState {
  /** The .lua files of editor/ as paths inside it with / separators (at most 64 are listed). Untrusted text: show it as text. */
  files: string[]
  /** How many more files there are than the list holds */
  more: number
  /** The user trusted this exact folder */
  trusted: boolean
  /** The running host was started with --editor-extensions (a revoke does not unload what it already loaded) */
  enabled: boolean
}

/** Local launch preferences, independent of any connected engine or project role. Empty path uses N2ENGINE_HOST. */
export interface HostLaunchPreferences {
  hostPath: string
  renderer: "" | "opengl" | "vulkan" | "software"
  readyTimeoutMs: number
}
export interface HostPreferencesState {
  settings: HostLaunchPreferences
  location: Pick<HostLocation, "path" | "source" | "problem">
}
/** The main process stores launch settings; choosing a file does not save or launch it. */
export interface PreferencesApi {
  getHost(): Promise<HostPreferencesState>
  saveHost(settings: HostLaunchPreferences): Promise<HostPreferencesState>
  chooseHostPath(): Promise<string | null>
}

/**
 * window.systemClipboard: the system clipboard as text, through the main process (Electron's clipboard module). The
 * page's navigator.clipboard is refused there (the editor grants no clipboard permission); a page without this uses it instead.
 */
export interface SystemClipboardApi {
  readText(): Promise<string>
  writeText(text: string): Promise<void>
}

/** window.host: the project's editor host process */
export interface HostApi {
  /** The last known state (pushed by the main process, so it's synchronous) */
  state(): HostState
  onStateChange(listener: (state: HostState) => void): void
  /** Stops the open project's host, if any, and launches a new one */
  restart(): Promise<void>
  /** Shuts the host down (the project stays open; restart() starts it again) */
  stop(): Promise<void>
  location(): Promise<HostLocation>
  /** Picks the N2EditorHost executable with a file dialog and saves it; null when cancelled */
  locate(): Promise<HostLocation | null>
}

/** window.project: projects (open, create, recent, close). The project's files are the host's, asked for through window.engine's asset commands. */
export interface ProjectApi {
  /**
   * Picks a folder and opens it: launches its editor host and connects to it. Null when cancelled; rejects when the
   * host can't be launched (window.host says why too).
   */
  openDialog(): Promise<OpenProjectResult | null>
  /** Reopens one of getRecent's projects */
  openRecent(projectPath: string): Promise<OpenProjectResult>
  /** Opens a folder the editor offered: a result's path (notAProject, alreadyAProject) or a picked new folder */
  openFolder(folder: string): Promise<OpenProjectResult>
  /** Picks a folder for a new project (it needn't exist); null when cancelled */
  pickNewFolder(): Promise<string | null>
  /**
   * Makes a folder the editor offered a project, with N2EditorHost --create (engine #90), and opens it. name is the
   * project's name (empty: the folder's name). adopt keeps the asset UUIDs an existing folder's assets had
   * (--project-id from-path).
   */
  create(folder: string, name: string, adopt: boolean): Promise<CreateProjectResult>
  /** Recently opened projects' folders, newest first */
  getRecent(): Promise<string[]>
  removeRecent(projectPath: string): Promise<void>
  /** Closes the open project and stops its host */
  close(): Promise<void>
  /**
   * Local project only: asks the user (a dialog of the main process, not the page) whether to trust the open
   * project's editor extensions, and when they say Trust, remembers it for this folder and restarts the host with
   * --editor-extensions. false when the user said Not now (nothing changed). The page names no folder: it is the open one.
   */
  enableExtensions(): Promise<boolean>
  /**
   * Forgets the trust given to the open local project's folder. The running host keeps what it loaded; the next start
   * of its host runs no extensions until the user trusts the folder again.
   */
  forgetExtensionTrust(): Promise<void>
  /**
   * Local project only: asks the user (a dialog of the main process, not the page) whether the open project's native
   * plugins may run, and records the answer for this project and folder. When the answer changes whether the editor's
   * host should have --allow-plugins, the host is restarted with or without it (unsaved scene changes are lost: the page
   * asks first); games started from now on follow it. false when nothing changed. The page names no folder and passes
   * no answer.
   */
  reviewPluginTrust(): Promise<boolean>
}

/**
 * What the user types for a remote engine, without the access token. These are what the editor remembers (recent
 * remotes); the token is asked each time and never saved.
 */
export interface RemoteSettings {
  /** user@host */
  target: string
  /** ssh's -p; omitted: ssh's default */
  sshPort?: number
  /** ssh's -i, a private key file; omitted: the ssh agent and the default keys */
  identityFile?: string
  /** The port the remote N2EditorHost listens on */
  hostPort: number
  /**
   * Who connects, for a host with a tokens file (protocol 1.12): sent in Hello with the token. Not the ssh user in
   * target. Not secret, so it is remembered; omitted: Hello carries no user.
   */
  user?: string
}

/**
 * What the user types for a remote engine reached at its own address, without the access token. Plaintext (tls
 * false) is only for this computer's loopback; any other host needs TLS.
 */
export interface DirectRemoteSettings {
  host: string
  port: number
  /** The host was started with --tls: connect with TLS and pin its self-signed certificate */
  tls: boolean
  /**
   * The expected SHA-256 fingerprint of the host's certificate, 64 hex digits (colons and case are accepted when
   * typing, and normalised). It is what a connect is checked against, so a confirmed or typed fingerprint is how a
   * host is trusted; without it the stored pin is used, and with neither the connect is refused.
   */
  fingerprint?: string
  /** Who connects, for a host with a tokens file (protocol 1.12): sent in Hello with the token. Not secret; omitted: none */
  user?: string
}

/** What a host at host:port presents, against what is pinned for it (see RemoteApi.inspectDirect) */
export type PinInspection =
  /** Nothing is pinned yet: the user must confirm this fingerprint before the editor trusts the host */
  | { kind: "unknown"; fingerprint: string }
  /** The pinned fingerprint */
  | { kind: "trusted"; fingerprint: string }
  /** The host presents another certificate than the pinned one: refused until the pin is forgotten */
  | { kind: "changed"; fingerprint: string; pinned: string; firstSeen: string }

/** window.remote: remote engine mode (the editor connects to a host that is already running, through an SSH tunnel or at its address) */
export interface RemoteApi {
  /**
   * Opens the tunnel (the system's ssh, BatchMode), connects to the host through it with the token and says Hello.
   * Resolves with the remote's name (user@host:port) once connected; rejects with why not (ssh's stderr tail when the
   * tunnel failed). The token goes to the main process and nowhere else: it isn't saved, logged or sent back.
   */
  connect(settings: RemoteSettings, token: string): Promise<string>
  /** Recently used remotes, newest first (no tokens) */
  getRecent(): Promise<RemoteSettings[]>
  removeRecent(settings: RemoteSettings): Promise<void>
  /**
   * Connects to a host at its address (see DirectRemoteSettings) and says Hello with the token. With TLS the
   * certificate must have the fingerprint in settings (or the stored pin): nothing, the token included, is sent to a
   * host that presents another, and a connect that succeeded pins it. Resolves with the remote's name (host:port).
   */
  connectDirect(settings: DirectRemoteSettings, token: string): Promise<string>
  /**
   * The fingerprint the TLS host at host:port presents and what that means for its pin: for the user to confirm
   * before connecting. Sends nothing: only the TLS handshake is made. Never pins anything by itself.
   */
  inspectDirect(host: string, port: number): Promise<PinInspection>
  /** Forgets the pin of host:port, so its next connect asks to confirm a fingerprint again */
  forgetPin(host: string, port: number): Promise<void>
}

/** An asset the host listed (ListAssets), or a sub-asset of a model: what an asset field can hold */
export interface AssetEntry {
  /** Lower-case UUID: what an asset field holds */
  uuid: string
  /** res://scenes/Main.scene; a sub-asset's is its model's path, #, and its key: res://models/robot.glb#mesh/Body */
  path: string
  /** The resource type the host gave it: Texture, Font, Mesh, Material, Model, AudioClip, LuaScript, Scene, ... ("Unknown") */
  resourceType: string
}

/** How deeply nested a JSON argument of an engine command may be: the main process refuses more (the host's own limit is 64) */
export const MaxJsonDepth = 32

/** How many values (every scalar, array and object counts) a JSON argument may hold (the host's own limit is 200000) */
export const MaxJsonNodes = 100_000

// ==================== Play mode ====================

/**
 * The play session (the game running in a second host process, launched by the main process):
 * - stopped: none (also after the user stopped it);
 * - starting: the snapshot is being written, the child launched and connected;
 * - playing, paused: connected and running or paused;
 * - exited: the child ended on its own (it crashed, or the game quit), see message;
 * - failed: it couldn't be started (a snapshot or launch failure), see message.
 */
export type PlayStatus = "stopped" | "starting" | "playing" | "paused" | "exited" | "failed"

export interface PlayState {
  status: PlayStatus
  /** Counts sessions: a higher one is a newer game */
  launch: number
  /** The game's frame count and time in seconds, as GetPlayState last said */
  frame: number
  time: number
  /** Why it failed or exited, with the child's last output lines; or a note on why it stopped; null otherwise */
  message: string | null
  /**
   * What the game's host did about the project's native plugins (GetPlugins, protocol 1.37.0), from the current or
   * last game: absent for a project that lists none and a host without the capability
   */
  plugins?: PluginsInfo
  /**
   * The game's stream, once its first packet came (a play child that streams: engine --stream-token-env): the picture
   * then arrives as video (onStreamPacket) instead of through renderFrame, and the sound as Opus instead of getAudio.
   * Absent for a game drawn frame by frame (a host built without the encoders, or playStream false in settings.json).
   */
  stream?: PlayStreamConfig
}

export const InitialPlayState: PlayState = Object.freeze({ status: "stopped", launch: 0, frame: 0, time: 0, message: null })

/** PlayState.message of a game that ended by itself with exit code 0 (the game quit): no failure */
export const GameEndedMessage = "The game ended"

/** An input event as SendInput takes it (protocol 1.10.0); the engine checks key and button names */
export type PlayInputEvent = InputEvent

/** SendInput takes at most this many events (the host refuses more) */
export const MaxInputEventsPerBatch = 1024

/** Step runs 1 to this many frames */
export const MaxStepFrames = 1000

/**
 * window.windowFullscreen: the editor window's fullscreen, for Play Fullscreen (main/play-fullscreen.ts). The main
 * process remembers what the window was and gives it back, also when the page reloads.
 */
export interface WindowFullscreenApi {
  set(fullscreen: boolean): Promise<void>
  /** The window left fullscreen by itself (the OS, a menu) while it was set */
  onLeft(listener: () => void): void
}

/** What the page may ask of the play child's connection: each is forwarded to the child by the main process */
export interface PlayCommands {
  /** The game's picture (RGBA, top row first) at the viewport size; the only frame command a play host answers */
  renderFrame(): Promise<FrameDataResponse>
  setViewportSize(width: number, height: number): Promise<void>
  /** The child's audio stream; null when it has none */
  getAudio(): Promise<AudioSamples | null>
  pollEvents(epoch: number, afterSeq: number, maxEvents: number): Promise<EventsResponse>
  sendInput(events: PlayInputEvent[]): Promise<void>
  /** The game's frame records and figures (protocol 1.28.0, the edit host's engineStats capability; a play host is the same executable) */
  getEngineStats(sinceFrame: number): Promise<EngineStats>
  /** The entities of the running scene (protocol 1.48.0; an older host answers an Error) */
  getEntityComponentTypes(): Promise<EntityComponentTypesInfo>
  listStoreEntities(components: string[], maxEntities: number): Promise<StoreEntityListInfo>
  getStoreEntities(entities: string[]): Promise<StoreEntityInfo[]>
  setStoreEntityComponent(entity: string, component: string, value: JsonObject): Promise<StoreEntityInfo>
  /** What a running script decides with (protocol 1.50.0) */
  getDecisions(entityId: string, componentId: string): Promise<DecisionInfo[]>
  /** The profiler (protocol 1.54.0, the profiler capability): a recording of the game's frames, and its capture */
  startProfile(options: JsonObject): Promise<ProfileInfo>
  stopProfile(): Promise<ProfileInfo>
  getProfileInfo(): Promise<ProfileInfo>
  downloadProfile(): Promise<Uint8Array>
}

export type PlayCommandName = keyof PlayCommands

/** Every forwarded play command and its arguments; the main process refuses any other name */
export const PlayCommandArgs = {
  renderFrame: [],
  setViewportSize: ["int32", "int32"],
  getAudio: [],
  pollEvents: ["uint32", "uint32", "uint32"],
  sendInput: ["inputEvents"],
  getEngineStats: ["uint32"],
  getEntityComponentTypes: [],
  listStoreEntities: ["stringArray", "uint32"],
  getStoreEntities: ["stringArray"],
  setStoreEntityComponent: ["string", "string", "jsonObject"],
  getDecisions: ["string", "string"],
  startProfile: ["jsonObject"],
  stopProfile: [],
  getProfileInfo: [],
  downloadProfile: [],
} as const satisfies { readonly [K in PlayCommandName]: readonly ArgKind[] }

export const PlayCommandNames = Object.keys(PlayCommandArgs) as PlayCommandName[]

/** window.play: the play session */
export interface PlayApi extends PlayCommands {
  /** The last known state (pushed by the main process, so it's synchronous) */
  state(): PlayState
  onStateChange(listener: (state: PlayState) => void): void
  /**
   * Plays the open scene as it is in the editor host's memory, unsaved edits included: writes a snapshot, launches
   * the child, connects. Resolves once it is playing; rejects with the reason when it couldn't start.
   */
  start(): Promise<void>
  /** Shuts the child down (kills it after a grace period); not an error when none is running */
  stop(): Promise<void>
  setPaused(paused: boolean): Promise<void>
  /** Runs 1 to MaxStepFrames frames; only while paused */
  step(frames: number): Promise<void>
  /** Asks the child for its state (GetPlayState): the pause flag, frame and time */
  refresh(): Promise<PlayState>
  /** Each picture and piece of sound of a streamed game (PlayState.stream); id is the game's launch */
  onStreamPacket(listener: (packet: RemotePlayPacket) => void): void
  /** A streamed game's decoder wants to start over: the next picture is a keyframe */
  requestKeyframe(): Promise<void>
}

/** A profiler capture from a file */
export interface ProfileFile {
  name: string
  bytes: Uint8Array
}

/** window.profile: the Profiler panel's captures as files, which the person picks in a native dialog (null: cancelled) */
export interface ProfileApi {
  save(bytes: Uint8Array, suggestedName: string): Promise<string | null>
  open(): Promise<ProfileFile | null>
}

/** A command of the application menu (macOS), which the page runs: see main/app-menu.ts */
export type EditCommand = "undo" | "redo"

/** window.editMenu */
export interface EditMenuApi {
  /** Called when the application menu's Undo or Redo is chosen (macOS: Cmd+Z, Cmd+Shift+Z) */
  onCommand(listener: (command: EditCommand) => void): void
  /** Tells the application menu (macOS) which step Undo and Redo would take ("" for none), so an AI agent's steps show there */
  setLabels(labels: EditMenuLabels): Promise<void>
}

/** What the application menu's Undo and Redo name: the steps of the history */
export interface EditMenuLabels {
  undo: string
  redo: string
}

/** window.fileMenu: the application menu's File > Close Project */
export interface FileMenuApi {
  /** Called when Close Project is chosen */
  onCloseProject(listener: () => void): void
  /** Enables or disables Close Project */
  setCanCloseProject(can: boolean): Promise<void>
}

// ==================== AI agent (MCP6) ====================

/**
 * The editor's agent endpoint for the open project (src/main/agent-controller.ts):
 * - available: the switch can be turned on now; when not, reason says why (no project, a remote engine, read-only, viewer)
 * - enabled: the switch is on for this project (kept per project)
 * - listening: the endpoint is up (enabled and available)
 * - connected: an AI agent is attached
 */
export interface AgentState {
  available: boolean
  reason: string | null
  enabled: boolean
  listening: boolean
  connected: boolean
}

export const InitialAgentState: AgentState = Object.freeze({ available: false, reason: "Open a project first", enabled: false, listening: false, connected: false })

/** window.agent: "Allow AI agent for this project" */
export interface AgentApi {
  /** The last known state (pushed by the main process, so it's synchronous) */
  state(): AgentState
  onStateChange(listener: (state: AgentState) => void): void
  /** The switch. Off closes the endpoint and the agent's connection at once and deletes the secret file. */
  setEnabled(enabled: boolean): Promise<AgentState>
  /** Drops the attached agent, revokes its secret and turns the switch off */
  disconnect(): Promise<AgentState>
  /**
   * The page's part of an agent's call: before the first call of a turn the main process asks the page to send its pending
   * edits and end its edit groups; the handler resolves when that is done
   */
  onBeforeCall(handler: () => Promise<void>): void
  /** The agent changed the scene and the editor is the person's again: look at the host once more */
  onAfterCall(handler: () => void): void
}

/**
 * What an IPC handler returns: errors are carried as data so the page sees the original message. code is the host's
 * ErrorCoded code (protocol 1.11, "readOnly" or "forbidden"; "busy" for a Hello, 1.13) when it refused with one.
 */
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string; code?: string }

/** Marks the code in an error message that crossed the context bridge (U+2063, invisible separator) */
const CodeMark = "⁣"

/**
 * The Error the page throws for a failed IpcResult. A code is put in the message, as a prefix between two invisible
 * marks, because the context bridge rebuilds a thrown Error from its message alone: its name and properties are lost.
 */
export function ipcError(failure: { error: string; code?: string }): Error {
  return new Error(failure.code ? `${CodeMark}${failure.code}${CodeMark}${failure.error}` : failure.error)
}

/** The ErrorCoded code an error from the engine API carries (see ipcError); undefined for any other error */
export function errorCodeOf(e: unknown): string | undefined {
  if (!(e instanceof Error) || !e.message.startsWith(CodeMark)) return undefined
  const end = e.message.indexOf(CodeMark, CodeMark.length)
  return end > CodeMark.length ? e.message.slice(CodeMark.length, end) : undefined
}

/** An error's message without the code prefix ipcError adds */
export function errorTextOf(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e)
  if (errorCodeOf(e) === undefined) return message
  return message.slice(message.indexOf(CodeMark, CodeMark.length) + CodeMark.length)
}

export const Channels = {
  /** (name: EngineCommandName, args: unknown[]) → IpcResult */
  engineCall: "engine:call",
  /**
   * () → IpcResult<ConnectionState>: a newly loaded page starts with no project, host or connection (closes any a
   * previous page left open)
   */
  engineAttach: "engine:attach",
  /** main → page: ConnectionState */
  engineState: "engine:state",
  /** main → page: EditCommand, from the application menu */
  editCommand: "edit:command",
  /** main → page: File > Close Project was chosen */
  fileCloseProject: "file:closeProject",
  /** (can: boolean) → IpcResult: whether File > Close Project is enabled */
  fileCanCloseProject: "file:canCloseProject",

  /** () → IpcResult<HostState> */
  hostGetState: "host:getState",
  /** main → page: HostState */
  hostState: "host:state",
  hostRestart: "host:restart",
  hostStop: "host:stop",
  hostLocation: "host:location",
  hostLocate: "host:locate",
  preferencesGetHost: "preferences:getHost",
  preferencesSaveHost: "preferences:saveHost",
  preferencesChooseHost: "preferences:chooseHost",
  /** () → IpcResult<string> */
  clipboardReadText: "clipboard:readText",
  /** (text: string) → IpcResult */
  clipboardWriteText: "clipboard:writeText",
  /** (settings: RemoteSettings, token: string) → IpcResult<string> */
  remoteConnect: "remote:connect",
  remoteGetRecent: "remote:getRecent",
  remoteRemoveRecent: "remote:removeRecent",
  /** (settings: DirectRemoteSettings, token: string) → IpcResult<string> */
  remoteConnectDirect: "remote:connectDirect",
  /** (host: string, port: number) → IpcResult<PinInspection> */
  remoteInspectDirect: "remote:inspectDirect",
  /** (host: string, port: number) → IpcResult */
  remoteForgetPin: "remote:forgetPin",

  /** () → IpcResult<PlayState> */
  playGetState: "play:getState",
  /** main → page: PlayState */
  playState: "play:state",
  playStart: "play:start",
  playStop: "play:stop",
  playSetPaused: "play:setPaused",
  playStep: "play:step",
  playRefresh: "play:refresh",
  /** (name: PlayCommandName, args: unknown[]) → IpcResult */
  playCall: "play:call",
  /** main → page: RemotePlayPacket, each picture and piece of sound of a streamed game */
  playStreamPacket: "play:streamPacket",
  /** () → IpcResult: the streamed game's next picture is a keyframe */
  playKeyframe: "play:keyframe",
  profileSave: "profile:save",
  profileOpen: "profile:open",

  /** (fullscreen: boolean) → IpcResult: Play Fullscreen's window; false gives back what it was before */
  windowSetFullscreen: "window:setFullscreen",
  /** main → page: the window left fullscreen by itself */
  windowFullscreenLeft: "window:fullscreenLeft",

  projectOpenDialog: "project:openDialog",
  projectOpenFolder: "project:openFolder",
  projectPickNewFolder: "project:pickNewFolder",
  projectCreate: "project:create",
  projectOpenRecent: "project:openRecent",
  projectGetRecent: "project:getRecent",
  projectRemoveRecent: "project:removeRecent",
  projectClose: "project:close",
  /** () → IpcResult<boolean>: the main process asks the user, trusts the open local folder, restarts its host with the flag */
  projectEnableExtensions: "project:enableExtensions",
  /** () → IpcResult: forgets the open local folder's trust */
  projectForgetExtensionTrust: "project:forgetExtensionTrust",
  /** () → IpcResult<boolean> (the main process asks; no argument could answer for the user) */
  projectReviewPluginTrust: "project:reviewPluginTrust",

  /** () → IpcResult<AgentState> */
  agentGetState: "agent:getState",
  /** main → page: AgentState */
  agentState: "agent:state",
  /** (enabled: boolean) → IpcResult<AgentState> */
  agentSetEnabled: "agent:setEnabled",
  /** () → IpcResult<AgentState> */
  agentDisconnect: "agent:disconnect",
  /** main → page: (id: number): settle the pending edits and end the edit groups, then answer with agentPrepared */
  agentPrepare: "agent:prepare",
  /** (id: number, error: string | null) → IpcResult */
  agentPrepared: "agent:prepared",
  /** main → page: the agent changed the scene and the lane is the person's again */
  agentDone: "agent:done",
  /** (labels: EditMenuLabels) → IpcResult */
  editMenuLabels: "edit:menuLabels",

  /** () → IpcResult<BuildState>: builds the open local project's native plugins (n2build plugins) */
  pluginBuildStart: "pluginBuild:start",
  /** () → IpcResult<BuildState> */
  pluginBuildCancel: "pluginBuild:cancel",
  /** () → IpcResult<BuildState> */
  pluginBuildGetState: "pluginBuild:getState",
  /** main → page: BuildUpdate */
  pluginBuildUpdate: "pluginBuild:update",
  /** (place: SourcePlace) → IpcResult: opens a source file the last plugin build named */
  pluginBuildOpenSource: "pluginBuild:openSource",

  /** () → IpcResult<ProjectPlugin[]>: n2build plugins list of the open project (its host's, for a remote one) */
  pluginStoreList: "pluginStore:list",
  /** () → IpcResult<AvailablePlugin[]>: the official plugin list */
  pluginStoreAvailable: "pluginStore:available",
  /** (request: PluginAddRequest) → IpcResult<PluginChange | null>: adds or updates one after the main process's question */
  pluginStoreAdd: "pluginStore:add",
  /** () → IpcResult: stops the look at what would be added */
  pluginStoreCancel: "pluginStore:cancel",
  /** (name: string) → IpcResult<PluginChange | null> */
  pluginStoreRemove: "pluginStore:remove",

  /** () → IpcResult<BuildTargetList>: n2build list, and where n2build is */
  buildList: "build:list",
  /** (target: string) → IpcResult<DoctorReport>: n2build doctor for the open local project */
  buildDoctor: "build:doctor",
  /** (request: BuildRequest) → IpcResult<BuildState>: starts n2build build (or run) for the open local project */
  buildStart: "build:start",
  /** () → IpcResult<BuildState>: ends the running build, with whatever it started */
  buildCancel: "build:cancel",
  /** () → IpcResult<BuildState> */
  buildGetState: "build:getState",
  /** main → page: BuildUpdate (the state, and the events since the last update) */
  buildUpdate: "build:update",
  /** () → IpcResult<BuildDownload>: downloads the remote host's last archive to a file the person picks in a native dialog */
  buildDownload: "build:download",
  /** () → IpcResult<HostBuildFiles>: what the remote host's builds left under the project's .n2/out */
  buildFiles: "build:files",
  /** (ids: string[]) → IpcResult<HostBuildDeleteResult>: deletes entries of that list on the remote host */
  buildDeleteFiles: "build:deleteFiles",
  /** () → IpcResult<BuildPolicyState>: who may build on a remote host (the owner's settings) */
  buildPolicyGet: "build:policyGet",
  /** (patch: BuildPolicyPatch) → IpcResult<BuildPolicyState> */
  buildPolicySet: "build:policySet",
  /** main → page: BuildPolicyState, when it changed (an answer in the question before an AI agent's build) */
  buildPolicyUpdate: "build:policyUpdate",
  /** () → IpcResult<GameForwardState>: the forward to a game the remote host serves (protocol 1.42.0) */
  buildGameGet: "build:gameGet",
  /** main → page: GameForwardState, when it changed */
  buildGameUpdate: "build:gameUpdate",
  /** () → IpcResult<void>: opens the forwarded game's address in the system browser (the main process's address, never the page's) */
  buildGameOpen: "build:gameOpen",
  /** () → IpcResult<void>: copies the forwarded game's address */
  buildGameCopy: "build:gameCopy",
  /** () → IpcResult<GameForwardState>: opens the forward again after it was lost, while the host still serves */
  buildGameReconnect: "build:gameReconnect",
  /** () → IpcResult<GameReach>: how this remote reaches a served game (remembered per remote, frontend #106) */
  buildGameReachGet: "build:gameReachGet",
  /** (reach: GameReach) → IpcResult<GameReach>: chooses it for this remote; a served game moves to it at once */
  buildGameReachSet: "build:gameReachSet",

  /** () → IpcResult<RemotePlayState>: Remote Play (protocol 1.44.0, frontend #105) */
  remotePlayGet: "remotePlay:get",
  /** () → IpcResult<RemotePlayAvailability> */
  remotePlayAvailability: "remotePlay:availability",
  /** main → page: RemotePlayState, when it changed */
  remotePlayUpdate: "remotePlay:update",
  /** main → page: RemotePlayPacket, each picture and piece of sound */
  remotePlayPacket: "remotePlay:packet",
  /** (settings: RemotePlaySettings) → IpcResult<void> */
  remotePlayStart: "remotePlay:start",
  remotePlayStop: "remotePlay:stop",
  /** (events: PlayInputEvent[]) → IpcResult<void> */
  remotePlayInput: "remotePlay:input",
  remotePlayKeyframe: "remotePlay:keyframe",
} as const

// ==================== Builds (build targets stage 3: n2build from the main process) ====================

/** A target n2build knows (n2build list --json; docs/build-targets.html#json) */
export interface BuildTargetInfo {
  name: string
  displayName: string
  hostSystems: string[]
  /** Whether this machine's system can build it */
  buildableHere: boolean
  /** "targets/" for the engine's own; else the folder a private target came from */
  source: string
}

/** One thing a target needs, as n2build doctor reports it */
export interface DoctorCheck {
  id: string
  title: string
  required: boolean
  ok: boolean
  version: string | null
  detail: string
  fix: string | null
}

export interface DoctorReport {
  target: string
  displayName: string
  ok: boolean
  checks: DoctorCheck[]
}

/** Where n2build is: the setting (settings.json's n2buildPath), N2BUILD_PATH, or beside the host's engine checkout */
export interface N2BuildLocation {
  path: string | null
  source: "setting" | "env" | "host" | null
  /** Why it can't be used (not found, or the editor connects to a remote host) */
  problem: string | null
}

export interface BuildTargetList {
  location: N2BuildLocation
  targets: BuildTargetInfo[]
}

/** What the page asks to build: n2build's own arguments, checked again in the main process */
export interface BuildRequest {
  target: string
  /** Absent: the target's build.targets config, else release (n2build decides) */
  config?: string
  /** Build and Run: n2build run (a desktop target starts the game; the web one serves it) */
  run: boolean
  /** A .zip or .7z beside the package (Build only) */
  archive?: "zip" | "7z"
  /** Open the folder that holds what was built once the build succeeds (Build only); the editor's own, n2build is not told */
  openFolder?: boolean
  /**
   * Compile the player even when n2build's player cache has it (n2build --rebuild-engine; docs/build-targets.html#player-cache
   * in the engine repo). Builds on this machine only: a remote host's BuildStart has no such field
   */
  rebuildEngine?: boolean
}

/** Where a desktop build's player came from: n2build's player cache, or a compile (absent: a target the cache is not for) */
export type BuildPlayerSource = "cached" | "compiled"

/** n2build's result line */
export interface BuildResult {
  type: "result"
  ok: boolean
  error?: string
  output?: string
  entry?: string
  archive?: string
  url?: string
  serving?: boolean
  /** A desktop build: the player came from n2build's player cache (nothing compiled) or was compiled */
  player?: BuildPlayerSource
}

/** What a native plugin's compiler said about its code (n2build builds the project's plugins) */
export interface BuildDiagnostic {
  type: "diagnostic"
  plugin: string
  severity: "error" | "warning"
  message: string
  /** From the project's folder with "/", or a full path outside it; absent when it names no file that is there */
  file?: string
  /** From 1 */
  line?: number
  column?: number
  /** The compiler's own code: CS0246, C2065 */
  code?: string
}

/** n2build --json events (tools/n2build/lib/report.mjs) */
export type BuildEvent =
  | { type: "step"; id: string; title: string }
  | { type: "log"; stream: "stdout" | "stderr"; text: string }
  | { type: "warning"; text: string }
  | BuildDiagnostic
  | ({ type: "doctor" } & DoctorReport)
  | { type: "targets"; targets: BuildTargetInfo[] }
  | BuildResult

export type BuildStatus = "idle" | "running" | "succeeded" | "failed" | "cancelled"

export interface BuildState {
  status: BuildStatus
  /** Counts builds: a higher one is a newer build (the page clears its log for it) */
  id: number
  request: BuildRequest | null
  /** The step running now (or the last one) */
  step: { id: string; title: string } | null
  /** The last build's result line, once it ended */
  result: BuildResult | null
  /** Why the build ended without a result line (n2build crashed, or could not start) */
  message: string | null
  /** A remote host serves the built web game (protocol 1.42.0): the build stays running while it does */
  serving?: boolean
}

export const InitialBuildState: BuildState = { status: "idle", id: 0, request: null, step: null, result: null, message: null }

/** main → page: the state, and the events of build state.id since the previous update (in order) */
export interface BuildUpdate {
  state: BuildState
  events: BuildEvent[]
}

/**
 * The editor's way to a web game the remote host serves on its own loopback (frontend #105/#106): a second ssh -L, made
 * by the main process to the one port the host reported, beside the editor's own tunnel (Separate connection, protocol
 * 1.42.0), or a listener on this machine whose connections travel over the editor's own (Through the editor, 1.43.0)
 */
export interface GameForwardState {
  /** idle: no game served; connecting: the forward is opening; open: url reaches the game; lost: the forward ended */
  status: "idle" | "connecting" | "open" | "lost"
  /** While open: http://127.0.0.1:<port>/ on this machine */
  url: string | null
  /** Why it was lost or could not be opened (ssh's own words), or null */
  message: string | null
}

export const InitialGameForwardState: GameForwardState = { status: "idle", url: null, message: null }

/** One thing the remote host's builds left (protocol 1.41.0): ids are the host's, newest entries first */
export interface HostBuildFile {
  id: string
  name: string
  /** The target-and-configuration folder it is in; empty at the top */
  group: string
  kind: "package" | "archive" | "file" | "link"
  size: number
  modifiedMs: number
  /** The archive the host's last build made, which Download archive saves */
  current: boolean
}

export interface HostBuildFiles {
  files: HostBuildFile[]
  totalBytes: number
}

export interface HostBuildDeleteResult {
  deleted: string[]
  failed: Array<{ id: string; error: string }>
  /** The list after the deletion */
  list: HostBuildFiles
}

/** What a download of the remote host's archive did: the file the person chose (null: the dialog was closed) and its size */
export interface BuildDownload {
  saved: string | null
  bytes: number
}

/** The owner's say over builds an AI agent asks for on a remote host (frontend issue #100; build-policy.ts) */
export interface BuildPolicyState {
  /** An agent's build request runs without the question each time (kept between sessions) */
  adminsMayBuild: boolean
  /** The owner answered "stop agent builds": refused until restored here, or until the host connection ends */
  revoked: boolean
}

/** What the page may change: the setting, and restoring what was revoked (never revoking: only the question does that) */
export interface BuildPolicyPatch {
  adminsMayBuild?: boolean
  revoked?: false
}

/** window.build: n2build, run by the main process for the open local project (never with a remote host) */
export interface BuildApi {
  state(): BuildState
  /** Every update, in order: the state and the build's events since the last one */
  onUpdate(listener: (update: BuildUpdate) => void): void
  list(): Promise<BuildTargetList>
  doctor(target: string): Promise<DoctorReport>
  start(request: BuildRequest): Promise<BuildState>
  cancel(): Promise<BuildState>
  /** The remote host's last archive, saved where the person picks (a native dialog); only after a build that made one */
  download(): Promise<BuildDownload>
  /** The remote host's build files (kinds, sizes, ages): only on a host with the buildFiles capability */
  files(): Promise<HostBuildFiles>
  /** Deletes some of them on the host: its owner's say (--build-owner), else an admin's */
  deleteFiles(ids: string[]): Promise<HostBuildDeleteResult>
  policy(): Promise<BuildPolicyState>
  setPolicy(patch: BuildPolicyPatch): Promise<BuildPolicyState>
  /** Every change of the policy (an answer in the question before an AI agent's build) */
  onPolicy(listener: (state: BuildPolicyState) => void): void
  /** The forward to the game a remote host serves after Build and Run of the web target */
  game(): Promise<GameForwardState>
  onGame(listener: (state: GameForwardState) => void): void
  /** Opens the game in the system browser */
  openGame(): Promise<void>
  /** Copies the game's address */
  copyGameAddress(): Promise<void>
  /** Opens the forward again after it was lost */
  reconnectGame(): Promise<GameForwardState>
  /** Reach the game: Separate connection (a second ssh forward) or Through the editor, for the connected remote */
  gameReach(): Promise<GameReach>
  setGameReach(reach: GameReach): Promise<GameReach>
}

/**
 * window.pluginBuild: n2build plugins for the open local project. It builds the native plugins its build.plugins lists
 * (C#, C or C++) into the folders a host loads them from; a host started afterwards has the new version. The main process
 * asks for the permission native plugins need, as it does before a host starts with them.
 */
export interface PluginBuildApi {
  state(): BuildState
  /** Every update, in order: the state and the build's events since the last one */
  onUpdate(listener: (update: BuildUpdate) => void): void
  start(): Promise<BuildState>
  cancel(): Promise<BuildState>
  /** Opens a source file that the last build named, at the line where the program that opens it can do that */
  openSource(place: SourcePlace): Promise<void>
}

/** The plugin repository that n2build takes a plugin's name from (tools/n2build/lib/plugin-store.mjs) */
export const OfficialPluginRepository = "https://github.com/EpicNicks/N2Engine-Plugins.git"

/** A native plugin of the open project, as n2build plugins list says it */
export interface ProjectPlugin {
  name: string
  /** by-hand: n2build did not add it, so it neither updates nor removes it */
  state: "as-added" | "changed" | "missing" | "interrupted" | "by-hand"
  /** In build.plugins */
  listed: boolean
  version?: string
  source?: string
}

export interface AvailablePlugin {
  name: string
  latest: string
  licence?: string
  description?: string
  platforms?: string[]
}

/** source: a name of the official list, or a git address; the other two are for an address */
export interface PluginAddRequest {
  source: string
  /** A version of the list; a tag or a full commit of an address. Without it the newest */
  version?: string
  folder?: string
  name?: string
}

export interface PluginChange {
  name: string
  version?: string
  /** false: the project had exactly this already */
  changed: boolean
  /** On a remote host, which took the change into its project itself: what has to happen there next */
  onHost?: string
}

/**
 * window.pluginStore: the native plugins of the open project (engine #614), on a remote host too when it was started for it. The main process shows where a plugin
 * comes from and asks, in a dialog the page can't answer; null is the user's no. Nothing is built or run by it.
 */
export interface PluginStoreApi {
  list(): Promise<ProjectPlugin[]>
  available(): Promise<AvailablePlugin[]>
  add(request: PluginAddRequest): Promise<PluginChange | null>
  /** Stops the look at what add would add */
  cancel(): Promise<void>
  remove(name: string): Promise<PluginChange | null>
}

/** A place in a file, as a BuildDiagnostic names it */
export interface SourcePlace {
  file: string
  line?: number
  column?: number
}

// ==================== Remote Play (protocol 1.44.0: a scene played on the remote host, streamed here) ====================

export interface RemotePlayState {
  status: "idle" | "starting" | "connecting" | "playing" | "ended" | "failed"
  /** Counts sessions: packets carry it, so a late one of an old game is dropped */
  id: number
  /** What the stream holds, while playing */
  config: PlayStreamConfig | null
  /** What draws on the host ("vulkan", "software"), and the host's note about it */
  renderer: string | null
  note: string | null
  /** Why it failed or ended */
  message: string | null
}

export const InitialRemotePlayState: RemotePlayState = Object.freeze({
  status: "idle",
  id: 0,
  config: null,
  renderer: null,
  note: null,
  message: null,
})

/** Whether this connection offers Remote Play: offered on a remote host with the capability, else why not */
export interface RemotePlayAvailability {
  available: boolean
  reason: string | null
}

export type RemotePlayPacket =
  | { kind: "video"; id: number; keyframe: boolean; timestamp: number; data: Uint8Array }
  | { kind: "audio"; id: number; timestamp: number; data: Uint8Array }

/** window.remotePlay */
export interface RemotePlayApi {
  state(): RemotePlayState
  onStateChange(listener: (state: RemotePlayState) => void): void
  onPacket(listener: (packet: RemotePlayPacket) => void): void
  availability(): Promise<RemotePlayAvailability>
  start(settings: RemotePlaySettings): Promise<void>
  stop(): Promise<void>
  sendInput(events: PlayInputEvent[]): Promise<void>
  requestKeyframe(): Promise<void>
}
