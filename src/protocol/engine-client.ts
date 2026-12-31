import * as net from "net"
import {
  AssetDetails,
  AssetListResponse,
  AssetMove,
  AssetsMovedResult,
  LuaSyntaxResult,
  AutosaveInfo,
  CameraPositionResponse,
  EditResultResponse,
  ComponentSchema,
  CommandType,
  EngineHealthResponse,
  EngineStats,
  EntityComponentTypesInfo,
  DecisionInfo,
  AnimationsInfo,
  StoreEntityInfo,
  StoreEntityListInfo,
  ClipboardPayload,
  EntityDataResponse,
  EntityInfo,
  EventsResponse,
  EditorCameraResponse,
  PickResultResponse,
  PickHitInfo,
  PlayStateResponse,
  InputEvent,
  BoundsResponse,
  FrameDataResponse,
  FrameUpdateResponse,
  HierarchyResponse,
  HistoryResponse,
  NetworkSettingsInfo,
  NetworkValidationReport,
  PROTOCOL_VERSION,
  PhysicsBackendsInfo,
  PrefabOverridesInfo,
  ProjectInfoResponse,
  ProtocolWriter,
  ResponseType,
  SceneDataResponse,
  SceneInfoResponse,
  ServerInfoResponse,
  Quat,
  Vec3,
  decodeErrorCodedResponse,
  encodeFrame,
  isProtocolCompatible,
  parseProtocolVersion,
  ShaderInfo,
  PluginsInfo,
  BuildArtifactInfo,
  PortInfo,
  BuildInfo,
  PluginStoreInfo,
  RemotePlayInfo,
  ProfileInfo,
  ProfileOptions,
} from "./protocol.generated"
import { CommandSpec, Commands, decodeError } from "./codec"

/**
 * UnpackPrefab with the object's id alone: completely is a trailing field (1.34.0), and a host before it refuses a payload
 * with bytes it doesn't read, so a plain unpack never sends it
 */
const UnpackPrefabByIdOnly: CommandSpec<{ entityId: string }, void> = {
  ...Commands.UnpackPrefab,
  encode(request) {
    const writer = new ProtocolWriter()
    writer.string(request.entityId)
    return writer.finish()
  },
}
import { Frame, FrameReader } from "./framing"
import { validatePhysicsBackendsInfo } from "./physics-backends"
import { validatePluginsInfo } from "./plugins"
import { validateBuildArtifactInfo, validateBuildInfo, validatePortInfo } from "./remote-build"
import { MaxProfileBytes, ProfileChunkBytes, validateProfileInfo } from "./profile"
import { validatePluginStoreInfo } from "./plugin-store"
import { validateRemotePlayInfo } from "./remote-play"
import { validateEngineStats } from "./engine-stats"
import {
  MaxListedEntities,
  MaxReadEntities,
  checkHandle,
  parseEntityComponentTypes,
  parseStoreEntities,
  parseStoreEntityList,
} from "./store-entities"
import { validateNetworkSettingsInfo, validateNetworkValidationReport } from "./network-panel"
import { parseAssetDetails, parseAssetList, parseAssetsMoved } from "./asset-parse"
import { PrefabStage, PrefabStageMode, parsePrefabStageInfo } from "./prefab-stage"
import { AssetPreview, checkPreviewSize, parseAssetPreview, parseLuaSyntax } from "./editor-tooling"
import { hostHasEditorViewUI, isUIScreenSize } from "./editor-view-ui"
import { checkMaxHits, hostHasPickAll, parsePickHits } from "./pick-all"
import { NavMeshGround, checkMaxTriangles, parseNavMesh } from "./nav-mesh"
import { parseDecisions } from "./decisions"
import { parseAnimations } from "./animations"
import { checkEntityProperties } from "./entity-args"
import { checkEditGroupLabel, parseAutosaveInfo, parseEditResult, parseHistory } from "./edit-history"
import { checkComponentValues, checkId, parseComponentSchema, parseComponentTypes } from "./component-schema"
import { AudioSamples } from "../audio-stream"
import {
  EditorExtensionsCapability,
  ExtensionsInfo,
  ExtensionsResult,
  ExtensionsUi,
  InvokeResult,
  checkInspectorArguments,
  checkInvokeArguments,
  extensionErrorKindOf,
  hasCapability,
  parseExtensionsInfo,
  parseInvokeResult,
  supportsInvokeInspectorAction,
  supportsInvokeMenuItem,
  parseExtensionsUi,
} from "./extensions"
import { TlsSocketFactory, connectPinnedTls, isLoopbackHost, normaliseFingerprint } from "./tls-pin"

/** Type ids 0xC0-0xFE are reserved for frames the server sends unprompted (events), never responses */
export const FirstEventType = 0xc0
export const LastEventType = 0xfe

export function isEventType(type: number): boolean {
  return type >= FirstEventType && type <= LastEventType
}

/** The engine refuses requests with a larger payload (EditorServer::MaxPayloadBytes) */
export const MaxRequestPayloadBytes = 64 * 1024 * 1024

/**
 * Until a Hello succeeds, a host with an access token refuses a larger payload and closes the connection
 * (EditorServer::MaxPayloadBytesBeforeHello)
 */
export const MaxPayloadBytesBeforeHello = 64 * 1024

/**
 * How long connect() waits for Hello's answer, from when the socket connects (Hello is sent then). A host with an
 * access token closes a connection that hasn't completed a Hello within 5 s, but its clock starts at accept(),
 * which can come well after the connection was made (the host serves one connection at a time, and accepts the next
 * only when it's done). So the host's limit, plus a margin for a slow or busy host; one that never answers still
 * fails the connect.
 */
export const HelloTimeoutMilliseconds = 10000

/**
 * Hello without the trailing fields that are not set: user (protocol 1.12) and yield (1.22) are optional, and leaving
 * them out keeps the payload what an older host has always accepted. The yield byte is dropped when false; the user's
 * empty string (its u32 length prefix alone) is dropped too when there is no user and no yield (a field can only be sent
 * after the ones before it). A test checks that each cut payload decodes as a Hello without the field.
 */
const StringLengthPrefixBytes = 4
const BoolBytes = 1
const helloSpec: typeof Commands.Hello = {
  ...Commands.Hello,
  encode: (request) => {
    const full = Commands.Hello.encode(request)
    if (request.yield) return full
    const withoutYield = full.subarray(0, full.length - BoolBytes)
    return request.user === "" ? withoutYield.subarray(0, withoutYield.length - StringLengthPrefixBytes) : withoutYield
  },
}

/** The clientName sent in Hello (the host logs it) */
export const DefaultClientName = "N2Engine Electron editor"

export interface ConnectOptions {
  /** The host's access token; empty (the default) for a host started without one */
  token?: string
  /**
   * Who is connecting (protocol 1.12: the user the token belongs to in a host's tokens file). Sent in Hello only when
   * it is not empty: an older host never sees the field. Not secret. The host answers with the user and role it
   * actually gave this connection (ServerInfo.user and role).
   */
  user?: string
  /**
   * Protocol 1.22: this client is an agent that gives way to people. The host then accepts it only when no session is
   * active (else busy), never lets it take over or preempt, and closes its session for any client that does not yield.
   * Default false, and then not sent at all (an older host never sees the field). The editor itself never sets it.
   */
  yield?: boolean
  clientName?: string
  /**
   * Connect with TLS (a host started with --tls) and pin its certificate to this SHA-256 fingerprint: Hello, and the
   * token with it, is sent only after the host's certificate is shown to have this fingerprint. Without it the
   * connection is plaintext, which is refused for any host but this computer's loopback.
   */
  tlsFingerprint?: string
}

/** connect()'s Hello failed: the host refused it (wrong token, incompatible version), or never answered */
export class HelloError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HelloError"
  }
}

/** The ErrorCoded code a host of protocol 1.13 answers a Hello with when another session holds it (the code is the contract) */
export const BusyCode = "busy"

/** The roles a host names in its busy text; the role is display-only, and only these exact words are ever shown */
const BusyRoles: readonly string[] = ["admin", "editor", "viewer"]

/**
 * The role of the session that holds the host, from a busy answer's text ("... (a viewer session); try again later"),
 * or undefined when the text doesn't name one of the three roles. The text is display-only: nothing but this word
 * is taken from it, and nothing about what the editor does depends on it.
 */
export function busyHolderRole(text: string): string | undefined {
  const match = /\(an? ([a-z]+) session\)/.exec(text)
  return match && BusyRoles.includes(match[1]) ? match[1] : undefined
}

/**
 * connect()'s Hello was answered with ErrorCoded "busy" (protocol 1.13): the host is serving another session and this
 * client may not replace it. Not an authentication failure (the token was right) and not a pin mismatch: nothing is
 * forgotten, no credential is asked for again, and trying again later can work. The message is built here, from a
 * role that is one of the three known words, never from the host's own text.
 */
export class HostBusyError extends Error {
  readonly code = BusyCode
  constructor(readonly holderRole?: string) {
    super(
      holderRole === undefined
        ? "The host is busy with another session"
        : `The host is busy with another session (${/^[aeiou]/i.test(holderRole) ? "an" : "a"} ${holderRole} session)`
    )
    this.name = "HostBusyError"
  }
}

/** After Shutdown is written, how long to wait for the reply (or the server closing) before dropping the socket */
export const ShutdownGraceMilliseconds = 1000

interface PendingRequest {
  resolve: (frame: Frame) => void
  reject: (error: Error) => void
}

/** Opens the connection; a parameter so tests can substitute a fake socket */
export type SocketFactory = (options: net.NetConnectOpts, onConnect: () => void) => net.Socket

/**
 * The message of an Error or ErrorCoded response, kept apart from local failures (not connected, connection closed).
 * code is the ErrorCoded response's code (a host of protocol 1.11 refusing a command to a client that asked for codes,
 * see isDenialCode); undefined for a plain Error, which is all a host before 1.11 sends.
 */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly command: string,
    readonly code?: string
  ) {
    super(message)
    this.name = "EngineError"
  }
}

/** The ErrorCoded codes that mean the host refused the command whole (nothing it asked for happened) */
export const DenialCodes: readonly string[] = ["readOnly", "forbidden"]

/** Whether an ErrorCoded code is one of the host's denials (an unknown code is treated like a plain Error) */
export function isDenialCode(code: string | undefined): boolean {
  return code !== undefined && DenialCodes.includes(code)
}

/**
 * The editor protocol client: one TCP connection, requests answered in order. The server handles one request at
 * a time and replies in the order they arrived, so responses are matched to requests first in, first out. Frames
 * with an event type id (0xC0+) are not responses and go to the onEvent listener instead.
 *
 * Each connection opens a session with Hello (protocol 1.1) before anything else: connect() resolves with the
 * host's ServerInfo once Hello succeeds, and until then no other request is sent.
 */
export class EngineClient {
  private socket: net.Socket | null = null
  private reader = new FrameReader()
  private requestQueue: PendingRequest[] = []
  private eventListener: ((frame: Frame) => void) | null = null
  private closeListeners: Array<() => void> = []
  /** The connect() whose socket hasn't connected yet: it must settle however the socket ends */
  private pendingConnect: { socket: net.Socket; reject: (error: Error) => void } | null = null
  /** The current connection's answer to Hello; null until its Hello succeeds */
  private session: ServerInfoResponse | null = null

  constructor(
    private createSocket: SocketFactory = (options, onConnect) => net.connect(options, onConnect),
    private createTlsSocket: TlsSocketFactory = connectPinnedTls
  ) {}

  /** Whether there is a connection whose Hello succeeded */
  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.session !== null
  }

  /** The host's answer to this connection's Hello; null when not connected */
  get serverInfo(): ServerInfoResponse | null {
    return this.isConnected ? this.session : null
  }

  /** Server-push frames (type 0xC0-0xFE). Polling (EventPump) is what the server does today; this is for later. */
  onEvent(listener: ((frame: Frame) => void) | null): void {
    this.eventListener = listener
  }

  /** Called whenever the current connection ends: closed by the server, an error, disconnect or close */
  onClose(listener: () => void): void {
    this.closeListeners.push(listener)
  }

  /**
   * Connects and says Hello, with options.token when the host has an access token. Resolves with the host's
   * ServerInfo. Rejects, and closes the connection, when the socket fails or Hello does: a HelloError when the host
   * refused it (a wrong token, an incompatible protocol version) or didn't answer within HelloTimeoutMilliseconds, a
   * HostBusyError when it answered ErrorCoded busy (another session holds the host: protocol 1.13).
   */
  async connect(
    host: string = "localhost",
    port: number = 9999,
    options: ConnectOptions = {}
  ): Promise<ServerInfoResponse> {
    let fingerprint: string | undefined
    if (options.tlsFingerprint !== undefined) {
      const normalised = normaliseFingerprint(options.tlsFingerprint)
      if (normalised === null) throw new Error("The pinned fingerprint isn't a SHA-256 fingerprint (64 hex digits)")
      fingerprint = normalised
    } else if (!isLoopbackHost(host)) {
      // Checked before any socket is opened: the token would cross the network in the clear
      throw new Error(`Refusing a plaintext connection to ${host}: TLS is required for any host but this computer's`)
    }
    const socket = await this.open(host, port, fingerprint)
    try {
      return await this.hello(socket, options)
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e))
      // A host with an access token closes the connection after a failed Hello itself; one without would keep it
      // open, but the editor treats every failed Hello alike
      if (this.socket === socket) this.closeSocket(error)
      throw error
    }
  }

  /**
   * Opens a socket, replacing any current one; resolves once it has connected. With a fingerprint the socket is TLS,
   * and counts as connected only once the host's certificate has that fingerprint.
   */
  private open(host: string, port: number, fingerprint?: string): Promise<net.Socket> {
    // Nothing from a previous connection (a partial response, requests it never answered) may leak into this one
    this.closeSocket(new Error("Reconnected"))

    return new Promise((resolve, reject) => {
      const onConnect = (): void => {
        if (this.pendingConnect?.socket === socket) this.pendingConnect = null
        resolve(socket)
      }
      const socket =
        fingerprint === undefined
          ? this.createSocket({ host, port }, onConnect)
          : this.createTlsSocket({ host, port, fingerprint }, onConnect)
      this.socket = socket
      this.pendingConnect = { socket, reject }

      // Each handler only acts while its socket is the current one: an old socket's events can arrive after a reconnect
      socket.on("data", (chunk: Buffer) => {
        if (this.socket !== socket) return
        this.onData(chunk)
      })

      socket.on("error", (err: Error) => {
        if (this.socket === socket) {
          this.rejectPending(err)
        }
        this.failConnect(socket, err)
      })

      socket.on("close", () => {
        // Before the early return: a socket closed before it connected must still settle its connect()
        this.failConnect(socket, new Error("Connection closed before it opened"))
        if (this.socket !== socket) return
        this.socket = null
        this.session = null
        this.reader.reset()
        this.rejectPending(new Error("Connection closed"))
        this.emitClose()
      })
    })
  }

  /**
   * Asks the server to shut down and closes the connection. The connection is over for this client at once
   * (pending requests are rejected), but the socket is only ended, so the Shutdown request is still delivered; it
   * is destroyed on the reply, or after ShutdownGraceMilliseconds.
   */
  disconnect(): void {
    const socket = this.socket
    if (!socket) return
    if (this.session === null) {
      // Still saying Hello: a host with an access token would refuse Shutdown (and one without a token wasn't asked
      // for anything yet), so just close
      this.close()
      return
    }
    this.detach(new Error("Disconnected"))

    const timer = setTimeout(() => socket.destroy(), ShutdownGraceMilliseconds)
    timer.unref?.()
    socket.once("close", () => clearTimeout(timer))
    socket.on("data", () => socket.destroy()) // the reply
    try {
      socket.write(encodeFrame(Commands.Shutdown.command, Commands.Shutdown.encode({})))
      socket.end()
    } catch {
      socket.destroy()
    }
  }

  /** Closes the connection without asking the server to shut down */
  close(): void {
    this.closeSocket(new Error("Disconnected"))
  }

  /**
   * Sends one command and decodes its response. An Error response rejects with an EngineError carrying the
   * server's message, and an ErrorCoded one (Hello asks for them) with the same plus its code; any other unexpected
   * type rejects with a mismatch error.
   */
  async send<Request, Response>(spec: CommandSpec<Request, Response>, request: Request): Promise<Response> {
    const frame = await this.sendRaw(spec.command, spec.encode(request))
    if (frame.type === ResponseType.Error) {
      const message = decodeError(frame.payload)
      throw new EngineError(message || `${spec.name} failed`, spec.name)
    }
    if (frame.type === ResponseType.ErrorCoded) {
      const coded = decodeErrorCodedResponse(frame.payload)
      throw new EngineError(coded.message || `${spec.name} failed`, spec.name, coded.code || undefined)
    }
    if (frame.type !== spec.response) {
      throw new Error(`${spec.name}: expected response type ${spec.response}, got ${frame.type}`)
    }
    return spec.decode(frame.payload)
  }

  /**
   * Sends a frame and resolves with the next response frame (FIFO). Until the connection's Hello has succeeded,
   * only Hello itself is sent. Payloads over MaxRequestPayloadBytes (MaxPayloadBytesBeforeHello before Hello) are
   * refused here, since the engine would drop the connection.
   */
  sendRaw(type: number, payload: Uint8Array): Promise<Frame> {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error("Not connected"))
        return
      }
      const beforeHello = this.session === null
      if (beforeHello && type !== CommandType.Hello) {
        reject(new Error("Not connected (the connection's Hello hasn't completed)"))
        return
      }
      const limit = beforeHello ? MaxPayloadBytesBeforeHello : MaxRequestPayloadBytes
      if (payload.length > limit) {
        reject(new Error(`Request payload too large (${payload.length} bytes, the limit is ${limit})`))
        return
      }
      // Encode first: the request joins the queue only once its frame exists, so a throw can't desync the FIFO
      const frame = encodeFrame(type, payload)
      this.requestQueue.push({ resolve, reject })
      this.socket.write(frame)
    })
  }

  // ==================== Rendering ====================

  renderFrame(): Promise<FrameDataResponse> {
    return this.send(Commands.RenderFrame, {})
  }

  setViewportSize(width: number, height: number): Promise<void> {
    return this.send(Commands.SetViewportSize, { width, height })
  }

  /** Protocol 1.7.0: the editor view's frame only when it changed since sinceRevision (0: whenever) */
  renderFrameIfChanged(sinceRevision: number): Promise<FrameUpdateResponse> {
    return this.send(Commands.RenderFrameIfChanged, { sinceRevision })
  }

  /** Protocol 1.7.0: the viewpoint of renderFrameIfChanged's frames (the game's main camera is separate) */
  setEditorCamera(
    position: Vec3,
    rotation: Quat,
    fovY: number,
    orthographic: boolean,
    orthoSize: number,
    nearPlane: number,
    farPlane: number
  ): Promise<void> {
    return this.send(Commands.SetEditorCamera, { position, rotation, fovY, orthographic, orthoSize, nearPlane, farPlane })
  }

  /**
   * Protocol 1.17.0: whether the editor view draws wireframe. View-only: no scene, history or save change; a play host refuses.
   * Since 1.46.0 also whether it draws the game's screen-space UI in the world, laid out for uiWidth x uiHeight (0 x 0: the
   * viewport's size). A host from before 1.46.0 refuses the longer request, so it gets the wireframe flag alone, and asking
   * it for the UI is refused here.
   */
  setEditorViewOptions(wireframe: boolean, ui = false, uiWidth = 0, uiHeight = 0): Promise<void> {
    if (!isUIScreenSize(uiWidth, uiHeight)) {
      return Promise.reject(new Error(`The UI size ${uiWidth} x ${uiHeight} is not one the host takes`))
    }
    if (hostHasEditorViewUI(this.serverInfo?.protocolVersion)) {
      return this.send(Commands.SetEditorViewOptions, { wireframe, ui, uiWidth, uiHeight })
    }
    if (ui) {
      return Promise.reject(new Error("The editor host can't draw the game's UI in the editor view (it needs protocol 1.46.0)"))
    }
    // The 1.17.0 request: the wireframe flag alone
    return this.send({ ...Commands.SetEditorViewOptions, encode: () => Uint8Array.of(wireframe ? 1 : 0) }, { wireframe, ui, uiWidth, uiHeight })
  }

  /** Protocol 1.17.0: compiles Lua text on the host without running it; the answer is validated */
  async checkLuaSyntax(text: string, chunkName: string): Promise<LuaSyntaxResult> {
    return parseLuaSyntax(await this.send(Commands.CheckLuaSyntax, { text, chunkName }))
  }

  /**
   * Protocol 1.17.0: a preview of a top-level asset (uuid or res:// path): a texture's RGBA pixels (longest edge at most
   * maxSize, 1..256) or an audio clip's peaks. The answer is validated against maxSize.
   */
  async getAssetPreview(uuidOrPath: string, maxSize: number): Promise<AssetPreview> {
    checkPreviewSize(maxSize)
    return parseAssetPreview(await this.send(Commands.GetAssetPreview, { uuidOrPath, maxSize }), maxSize)
  }

  getEditorCamera(): Promise<EditorCameraResponse> {
    return this.send(Commands.GetEditorCamera, {})
  }

  /**
   * Protocol 1.8.0: the object under the pixel (x, y) of the editor view (frame pixels, top-left origin; fractions are
   * kept). entityId is "" for a miss, and a point outside the viewport is one.
   */
  pickEntity(x: number, y: number, includeInactive: boolean): Promise<PickResultResponse> {
    return this.send(Commands.PickEntity, { x, y, includeInactive })
  }

  /**
   * Protocol 1.47.0: every object under the pixel (x, y) of the editor view, nearest first, each once at its nearest hit
   * (ties of distance in hierarchy order; every graphic of a canvas topmost first), at most maxHits (1..64). Empty for a
   * miss. Refused here for a host before 1.47.0 (it has no PickEntities); the answer is validated.
   */
  async pickEntities(x: number, y: number, includeInactive: boolean, maxHits: number): Promise<PickHitInfo[]> {
    checkMaxHits(maxHits)
    if (!hostHasPickAll(this.serverInfo?.protocolVersion)) {
      throw new Error("The editor host can't list everything under a point (PickEntities needs protocol 1.47.0)")
    }
    const response = await this.send(Commands.PickEntities, { x, y, includeInactive, maxHits })
    return parsePickHits(response.hits, maxHits)
  }

  /**
   * Protocol 1.8.0: the world-space boxes of the objects (a group's is the union over it and its active descendants), at
   * most 4096 ids. An id the host can't measure (unknown, no transform, an overlay UI element) has no entry.
   */
  getEntityBounds(entityIds: string[]): Promise<BoundsResponse> {
    return this.send(Commands.GetEntityBounds, { entityIds })
  }

  // ==================== Audio ====================

  /**
   * Everything the server mixed since the previous GetAudio (at most 250 ms of it), with the samples converted to
   * float32. Null when the server has no audio stream (audio isn't running on a loopback device, see GetEngineHealth).
   */
  async getAudio(): Promise<AudioSamples | null> {
    try {
      return await this.send(Commands.GetAudio, {})
    } catch (e) {
      if (e instanceof EngineError && e.message.startsWith("No audio stream")) {
        return null
      }
      throw e
    }
  }

  // ==================== Camera ====================

  setCameraPosition(x: number, y: number, z: number): Promise<void> {
    return this.send(Commands.SetCameraPosition, { x, y, z })
  }

  getCameraPosition(): Promise<CameraPositionResponse> {
    return this.send(Commands.GetCameraPosition, {})
  }

  // ==================== Scene Management ====================

  /** Creates a new empty scene in the engine */
  createScene(name: string): Promise<SceneDataResponse> {
    return this.send(Commands.CreateScene, { name })
  }

  /** Loads a scene from JSON (the client reads the file and sends its contents) */
  loadScene(sceneJson: string): Promise<void> {
    return this.send(Commands.LoadScene, { sceneJson })
  }

  /** The current scene as JSON (the client writes it to a file) */
  saveScene(): Promise<SceneDataResponse> {
    return this.send(Commands.SaveScene, {})
  }

  /** Deletes a scene from the engine's scene list by name */
  deleteScene(sceneName: string): Promise<void> {
    return this.send(Commands.DeleteScene, { sceneName })
  }

  /** The currently loaded scene, or null when none is */
  async getCurrentScene(): Promise<SceneDataResponse | null> {
    try {
      return await this.send(Commands.GetCurrentScene, {})
    } catch (e) {
      if (e instanceof EngineError) return null // no scene loaded
      throw e
    }
  }

  // ==================== Scenes of the project (protocol 1.3) ====================

  /**
   * Opens a scene file of the project (res:// then a path inside assets/, ending in .scene) as the loaded scene,
   * replacing the loaded one: unsaved changes are lost, so the editor asks first
   */
  openScene(path: string): Promise<SceneInfoResponse> {
    return this.send(Commands.OpenScene, { path })
  }

  /** Writes the loaded scene to a scene file; an empty path saves it to its own file (an error when it has none) */
  saveSceneToFile(path: string): Promise<SceneInfoResponse> {
    return this.send(Commands.SaveSceneToFile, { path })
  }

  /** Makes an empty scene the loaded one; with a path it is written there first (an existing file is an error) */
  newScene(path: string, name: string): Promise<SceneInfoResponse> {
    return this.send(Commands.NewScene, { path, name })
  }

  /** The loaded scene's file, name, uuid and revisions (it has unsaved changes when revision != savedRevision) */
  getOpenScene(): Promise<SceneInfoResponse> {
    return this.send(Commands.GetOpenScene, {})
  }

  // ==================== Project (protocol 1.3) ====================

  /** The project the host opened: its folders and its project.n2proj as saved */
  getProjectInfo(): Promise<ProjectInfoResponse> {
    return this.send(Commands.GetProjectInfo, {})
  }

  /** Changes the project's settings with a JSON merge patch (RFC 7386: null removes a key); answers the project saved */
  setProjectSettings(settings: unknown): Promise<ProjectInfoResponse> {
    return this.send(Commands.SetProjectSettings, { settings })
  }

  /**
   * Protocol 1.30.0 (buildSettings capability): changes the project's build-wide settings (project.n2proj's build block)
   * with a JSON merge patch; the only key is strictFp (true or false sets it, null removes it: automatic). Answers the project saved.
   */
  setBuildSettings(settings: unknown): Promise<ProjectInfoResponse> {
    return this.send(Commands.SetBuildSettings, { settings })
  }

  /** Sets the scene the host opens first (an existing scene file, or empty for none); answers the project saved */
  setStartupScene(path: string): Promise<ProjectInfoResponse> {
    return this.send(Commands.SetStartupScene, { path })
  }

  // ==================== Build targets (protocol 1.29.0) ====================

  /**
   * Changes project.n2proj's build.targets with a JSON merge patch (RFC 7386); answers the project saved. A Write command
   * (buildTargets capability): a viewer gets forbidden, a --read-only host readOnly, and a secret-looking key is refused.
   */
  setBuildTargets(targets: unknown): Promise<ProjectInfoResponse> {
    return this.send(Commands.SetBuildTargets, { targets })
  }

  // ==================== Physics backend (protocol 1.20.0) ====================

  /** The 3D physics backends the host was built with, what each declares, and which one the project uses (a Read command; physicsBackends capability) */
  async getPhysicsBackends(): Promise<PhysicsBackendsInfo> {
    return validatePhysicsBackendsInfo((await this.send(Commands.GetPhysicsBackends, {})).info)
  }

  /**
   * Sets the project's physics.backend ("physx" or "jolt") and answers the new description. Takes effect at the next play
   * session or host start. A Write command: a play host and a read-only host refuse it, a viewer is forbidden, and the host
   * refuses an unknown or not compiled-in backend (and, under the Deterministic preset, one that is not deterministicSelectable).
   */
  async setPhysicsBackend(backend: string): Promise<PhysicsBackendsInfo> {
    return validatePhysicsBackendsInfo((await this.send(Commands.SetPhysicsBackend, { backend })).info)
  }

  // ==================== Shaders (protocol 1.32.0) ====================

  /** A Shader asset's header, parameters and cook state, by UUID or res:// path (a Read command; shaders capability) */
  async getShaderInfo(uuidOrPath: string): Promise<ShaderInfo> {
    const info = (await this.send(Commands.GetShaderInfo, { uuidOrPath })).info as ShaderInfo
    if (!info || typeof info !== "object" || !Array.isArray(info.params)) throw new Error("The shader info has no params list")
    for (const param of info.params) {
      if (!param || typeof param !== "object" || typeof param.name !== "string" || param.name === "" || typeof param.type !== "string") {
        throw new Error("The shader info has a parameter without a name or a type")
      }
    }
    return info
  }

  // ==================== Native plugins (protocol 1.37.0) ====================

  /**
   * What the host did about the project's native plugins when it started: whether it was allowed any, its gate and, per
   * listed plugin, whether it loaded and why not (a Read command; plugins capability). No command changes it.
   */
  async getPlugins(): Promise<PluginsInfo> {
    return validatePluginsInfo((await this.send(Commands.GetPlugins, {})).info)
  }

  // ==================== Building on the host (protocol 1.38.0) ====================
  // Admin commands, answered only by a host started with --allow-builds (every answer carries the host's gate; the
  // remoteBuild capability says the commands exist). Not forwarded to the page: build-ipc.ts calls them from the main
  // process, after its own checks, so the page never names anything but a target and a configuration.

  /** n2build list on the host's machine: BuildInfo.events are n2build's JSON lines (waited for on the host, up to a minute) */
  async buildList(): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.BuildList, {})).info)
  }

  /** n2build doctor for a target, for the host's open project */
  async buildDoctor(target: string): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.BuildDoctor, { target })).info)
  }

  /**
   * Starts building the host's open project for one target; the answer is the state at once (config: "" is the project's own).
   * serve (protocol 1.42.0, the buildServe capability; web target only, never with an archive) has the host serve the package
   * on its loopback once built: BuildState.serving and servePort say where.
   */
  async buildStart(target: string, config: string, archive = "", serve = false): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.BuildStart, { target, config, archive, serve })).info)
  }

  /**
   * One chunk of the archive the host's last build made (protocol 1.40.0, the buildArtifacts capability): buildId 0 is the
   * last build, any other must be it. The answer says what the bytes are, or why there are none (info.ok false).
   */
  async buildArtifact(buildId: number, offset: number, maxBytes: number): Promise<{ info: BuildArtifactInfo; data: Uint8Array }> {
    const answer = await this.send(Commands.BuildArtifact, { buildId, offset, maxBytes })
    return { info: validateBuildArtifactInfo(answer.info), data: answer.data }
  }

  /**
   * Opens a stream to the game the host's running build serves (protocol 1.43.0, the portForward capability). The host
   * picks the port; info.ok false says why there is no stream.
   */
  async portOpen(target: "build" | "play" = "build"): Promise<PortInfo> {
    // The target is a trailing field since 1.44.0; empty is the served build, which is all an older host reaches
    return validatePortInfo((await this.send(Commands.PortOpen, { target: target === "play" ? "play" : "" })).info)
  }

  // ==================== Remote Play (protocol 1.44.0) ====================

  /** Plays a scene of the host's project ("": the open one) in a child of the host that streams it */
  async remotePlayStart(
    scenePath: string,
    settings: { codec: string; width: number; height: number; fps: number; bitrateKbps: number }
  ): Promise<RemotePlayInfo> {
    const { codec, width, height, fps, bitrateKbps } = settings
    const request = { scenePath, codec, width, height, fps, bitrateKbps }
    return validateRemotePlayInfo((await this.send(Commands.RemotePlayStart, request)).info)
  }

  async remotePlayStop(): Promise<RemotePlayInfo> {
    return validateRemotePlayInfo((await this.send(Commands.RemotePlayStop, {})).info)
  }

  async getRemotePlay(): Promise<RemotePlayInfo> {
    return validateRemotePlayInfo((await this.send(Commands.GetRemotePlay, {})).info)
  }

  /**
   * Gives the game `data` on one stream and takes up to maxBytes of what it sent (protocol 1.43.0). Stream 0 moves
   * nothing and answers which streams are ready.
   */
  async portData(stream: number, maxBytes: number, data: Uint8Array): Promise<{ info: PortInfo; data: Uint8Array }> {
    const answer = await this.send(Commands.PortData, { stream, maxBytes, data })
    return { info: validatePortInfo(answer.info), data: answer.data }
  }

  /** Ends a stream (protocol 1.43.0); ok also for one that is already gone */
  async portClose(stream: number): Promise<PortInfo> {
    return validatePortInfo((await this.send(Commands.PortClose, { stream })).info)
  }

  /** What the host's builds left under the project's .n2/out (protocol 1.41.0, the buildFiles capability) */
  async buildFiles(): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.BuildFiles, {})).info)
  }

  /** Deletes the entries of buildFiles that have these ids; the host names no path and takes none (protocol 1.41.0) */
  async buildDelete(ids: string[]): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.BuildDelete, { ids })).info)
  }

  /** Starts one run of the host's n2build plugins (protocol 1.53.0, the pluginStore capability): a name and a version, never an address */
  async pluginStoreStart(action: string, name: string, version: string): Promise<PluginStoreInfo> {
    return validatePluginStoreInfo((await this.send(Commands.PluginStoreStart, { action, name, version })).info)
  }

  /** How the last run of the plugin store goes (protocol 1.53.0) */
  async getPluginStore(): Promise<PluginStoreInfo> {
    return validatePluginStoreInfo((await this.send(Commands.GetPluginStore, {})).info)
  }

  /** Ends the running build and everything it started */
  async buildCancel(): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.BuildCancel, {})).info)
  }

  /** The last build's state and the log lines after afterSeq (0: every line the host holds) */
  async getBuildState(afterSeq: number): Promise<BuildInfo> {
    return validateBuildInfo((await this.send(Commands.GetBuildState, { afterSeq })).info)
  }

  // ==================== Network panel (protocol 1.21.0) ====================

  /** The project's network preset, the three preset bundles row by row, the customisation and the nudge (a Read command; networkPanel capability) */
  async getNetworkSettings(): Promise<NetworkSettingsInfo> {
    return validateNetworkSettingsInfo((await this.send(Commands.GetNetworkSettings, {})).info)
  }

  /**
   * Sets the project's network preset (empty keeps it) and its tunable network settings (a JSON merge patch of the network
   * block) and answers the new description. Takes effect at the next play session or host start. A Write command: a play host
   * and a read-only host refuse it, a viewer is forbidden, and the host refuses an unknown preset, a setting that is not
   * tunable, a value out of its range, and Deterministic when the physics backend can not carry it.
   */
  async setNetworkSettings(preset: string, settings: unknown): Promise<NetworkSettingsInfo> {
    return validateNetworkSettingsInfo((await this.send(Commands.SetNetworkSettings, { preset, settings })).info)
  }

  /** The startup checks of a preset ("none", "authoritative", "deterministic", or empty for the project's own) run without starting anything (a Read command) */
  async getNetworkValidation(preset: string): Promise<NetworkValidationReport> {
    return validateNetworkValidationReport((await this.send(Commands.GetNetworkValidation, { preset })).report)
  }

  // ==================== Entity Management ====================

  async createEntity(name: string): Promise<string> {
    return (await this.send(Commands.CreateEntity, { name })).entityId
  }

  destroyEntity(entityId: string): Promise<void> {
    return this.send(Commands.DestroyEntity, { entityId })
  }

  async getAllEntities(): Promise<EntityInfo[]> {
    return (await this.send(Commands.GetAllEntities, {})).entities
  }

  setEntityTransform(entityId: string, position: Vec3, rotation: Vec3, scale: Vec3): Promise<void> {
    return this.send(Commands.SetEntityTransform, { entityId, position, rotation, scale })
  }

  getEntityTransform(entityId: string): Promise<{ position: Vec3; rotation: Vec3; scale: Vec3 }> {
    return this.send(Commands.GetEntityTransform, { entityId })
  }

  // ==================== Hierarchy (protocol 1.4) ====================

  /** The scene's objects as a flat depth-first list, and the revision it was read at */
  getHierarchy(): Promise<HierarchyResponse> {
    return this.send(Commands.GetHierarchy, {})
  }

  /** Makes an object with a transform and the preset's components; answers its id (see EngineCommands) */
  async createEntityEx(name: string, parentId: string, siblingIndex: number, preset: string): Promise<string> {
    return (await this.send(Commands.CreateEntityEx, { name, parentId, siblingIndex, preset })).entityId
  }

  setEntityParent(entityId: string, parentId: string, siblingIndex: number, keepWorldTransform: boolean): Promise<void> {
    return this.send(Commands.SetEntityParent, { entityId, parentId, siblingIndex, keepWorldTransform })
  }

  /** The properties are checked first (EntityPropertyKeys): an unknown key or a bad value is refused before sending */
  setEntityProperties(entityId: string, properties: unknown): Promise<void> {
    try {
      checkEntityProperties(properties)
    } catch (e) {
      return Promise.reject(e)
    }
    return this.send(Commands.SetEntityProperties, { entityId, properties })
  }

  async duplicateEntity(entityId: string): Promise<string> {
    return (await this.send(Commands.DuplicateEntity, { entityId })).entityId
  }

  /**
   * Protocol 1.18.0: the topmost of the objects with what is under them, in scene order, as an n2engine.entities
   * payload (entityClipboard capability). Read-only: allowed during play.
   */
  async serializeEntities(ids: string[]): Promise<ClipboardPayload> {
    return (await this.send(Commands.SerializeEntities, { ids })).clipboard
  }

  /**
   * Protocol 1.18.0: builds the payload's JSON text under parentId at siblingIndex (-1: last) as one undo step, with
   * fresh UUIDs; answers the new roots' ids. keepExternalRefs keeps references to objects outside the payload that
   * exist in the open scene; the host refuses a payload over its limits.
   */
  async instantiateEntities(
    clipboard: string,
    parentId: string,
    siblingIndex: number,
    keepExternalRefs: boolean
  ): Promise<string[]> {
    return (await this.send(Commands.InstantiateEntities, { clipboard, parentId, siblingIndex, keepExternalRefs })).ids
  }

  /**
   * Protocol 1.19.0 (prefabAssets capability): writes the object with what is under it as a .prefab file at path
   * (res://..., ends in .prefab) and links the object to it (one undo step). An existing file is refused unless
   * overwrite. Answers the file's path and UUID. A Write command: a play host refuses it.
   */
  async createPrefab(entityId: string, path: string, overwrite: boolean): Promise<{ path: string; uuid: string }> {
    const created = await this.send(Commands.CreatePrefab, { entityId, path, overwrite })
    if (typeof created.path !== "string" || typeof created.uuid !== "string") {
      throw new Error("The created prefab's path and uuid must be strings")
    }
    return { path: created.path, uuid: created.uuid }
  }

  /**
   * Protocol 1.19.0: builds a prefab file (by asset UUID or res:// path) under parentId at siblingIndex (-1: last) as
   * one undo step; answers the new root's id. With hasPosition the root is put at position in the world. The new
   * objects are a copy with a link to the prefab, not a live instance.
   */
  async instantiatePrefab(
    uuidOrPath: string,
    parentId: string,
    siblingIndex: number,
    hasPosition: boolean,
    position: Vec3
  ): Promise<string> {
    return (await this.send(Commands.InstantiatePrefab, { uuidOrPath, parentId, siblingIndex, hasPosition, position })).entityId
  }

  /** Protocol 1.19.0: overwrites the prefab file the object is linked to with the object. A play host refuses it. */
  applyPrefab(entityId: string): Promise<void> {
    return this.send(Commands.ApplyPrefab, { entityId })
  }

  /**
   * Protocol 1.19.0: clears the object's link to its prefab (one undo step); the object and the file are untouched.
   * completely (1.34.0, prefabOverridesApply) also unpacks every instance inside it; an older host ignores it.
   */
  unpackPrefab(entityId: string, completely = false): Promise<void> {
    return completely ? this.send(Commands.UnpackPrefab, { entityId, completely }) : this.send(UnpackPrefabByIdOnly, { entityId })
  }

  /**
   * Protocol 1.33.0 (prefabNesting): the changes of the prefab instance the object is in (its outermost link), as a save
   * would write them; 1.34.0 adds the link path, the levels each entry can be applied to and the scene ids it names
   */
  async getPrefabOverrides(entityId: string): Promise<PrefabOverridesInfo> {
    return (await this.send(Commands.GetPrefabOverrides, { entityId })).info
  }

  /** Protocol 1.33.0: reverts the named changes of that instance (targets as prefab-overrides.ts names them), one undo step */
  revertPrefabOverrides(entityId: string, targets: unknown[]): Promise<void> {
    return this.send(Commands.RevertPrefabOverrides, { entityId, targets })
  }

  /**
   * Protocol 1.34.0 (prefabOverridesApply): writes the named changes into the prefab at level of the link path (0 the
   * outermost instance's prefab, -1 the innermost that holds each); the scene's instances update as one undo step
   */
  applyPrefabOverrides(entityId: string, targets: unknown[], level: number): Promise<void> {
    return this.send(Commands.ApplyPrefabOverrides, { entityId, targets, level })
  }

  getEntity(entityId: string): Promise<EntityDataResponse> {
    return this.send(Commands.GetEntity, { entityId })
  }

  setLocalTransform(entityId: string, position: Vec3, rotation: Quat, scale: Vec3): Promise<void> {
    return this.send(Commands.SetLocalTransform, { entityId, position, rotation, scale })
  }

  // ==================== Components and the inspector (protocol 1.5) ====================

  /** Every component type the host can create, sorted by name; the answer is validated (parseComponentTypes) */
  async getComponentTypes(): Promise<ComponentSchema[]> {
    return parseComponentTypes((await this.send(Commands.GetComponentTypes, {})).types)
  }

  /** Adds a component of a listed type with its default values; answers its UUID and its values as GetComponent gives them */
  async addComponent(entityId: string, typeName: string): Promise<{ componentId: string; values: unknown }> {
    checkId(entityId, "entityId")
    checkId(typeName, "typeName")
    const added = await this.send(Commands.AddComponent, { entityId, typeName })
    if (typeof added.componentId !== "string" || added.componentId === "") {
      throw new Error("AddComponent: the host answered without the new component's UUID")
    }
    return added
  }

  async removeComponent(entityId: string, componentId: string): Promise<void> {
    checkId(entityId, "entityId")
    checkId(componentId, "componentId")
    return this.send(Commands.RemoveComponent, { entityId, componentId })
  }

  /** The values are checked to be a plain object first; the engine checks each against its field, all or nothing */
  async setComponentFields(entityId: string, componentId: string, values: unknown): Promise<unknown> {
    checkId(entityId, "entityId")
    checkId(componentId, "componentId")
    checkComponentValues(values)
    return (await this.send(Commands.SetComponentFields, { entityId, componentId, values })).values
  }

  async getComponent(entityId: string, componentId: string): Promise<unknown> {
    checkId(entityId, "entityId")
    checkId(componentId, "componentId")
    return (await this.send(Commands.GetComponent, { entityId, componentId })).values
  }

  /** A LuaComponent's fields as its script declares them; the answer is validated (parseComponentSchema) */
  async getLuaFields(entityId: string, componentId: string): Promise<ComponentSchema> {
    checkId(entityId, "entityId")
    checkId(componentId, "componentId")
    return parseComponentSchema((await this.send(Commands.GetLuaFields, { entityId, componentId })).schema, "Lua fields")
  }

  // ==================== Entities of the running scene's store (protocol 1.48.0) ====================

  /** The component types an entity can have, for an EntityObject's inspector; problems says what could not be read */
  async getEntityComponentTypes(): Promise<EntityComponentTypesInfo> {
    return parseEntityComponentTypes((await this.send(Commands.GetEntityComponentTypes, {})).info)
  }

  /** How many entities have which components, and the first maxEntities handles of those that have all of `components` */
  async listStoreEntities(components: string[], maxEntities: number): Promise<StoreEntityListInfo> {
    if (!Number.isInteger(maxEntities) || maxEntities < 0 || maxEntities > MaxListedEntities) {
      throw new Error(`maxEntities must be a whole number from 0 to ${MaxListedEntities}`)
    }
    return parseStoreEntityList((await this.send(Commands.ListStoreEntities, { components, maxEntities })).list)
  }

  /** Every component of these entities; one that is gone is left out */
  async getStoreEntities(entities: string[]): Promise<StoreEntityInfo[]> {
    if (entities.length > MaxReadEntities) throw new Error(`At most ${MaxReadEntities} entities are read at once`)
    entities.forEach(checkHandle)
    return parseStoreEntities((await this.send(Commands.GetStoreEntities, { entities })).entities)
  }

  /** Sets fields of one component in the running game, or adds it; all or nothing, and no edit (nothing to undo) */
  async setStoreEntityComponent(entity: string, component: string, value: unknown): Promise<StoreEntityInfo> {
    checkHandle(entity)
    const [set] = parseStoreEntities((await this.send(Commands.SetStoreEntityComponent, { entity, component, value })).entities)
    if (!set) throw new Error(`The host did not answer with entity ${entity}`)
    return set
  }

  /** The state machines and behaviour trees of a running script (protocol 1.50.0); none where scripts do not run */
  async getDecisions(entityId: string, componentId: string): Promise<DecisionInfo[]> {
    checkId(entityId, "entityId")
    checkId(componentId, "componentId")
    return parseDecisions((await this.send(Commands.GetDecisions, { entityId, componentId })).decisions)
  }

  // ==================== Animations (protocol 1.51.0) ====================

  /** The clips of an Animator, and which of them the editor view shows */
  async getAnimations(entityId: string, componentId: string): Promise<AnimationsInfo> {
    checkId(entityId, "entityId")
    checkId(componentId, "componentId")
    return parseAnimations((await this.send(Commands.GetAnimations, { entityId, componentId })).info)
  }

  /** Shows a clip at one moment (seconds) in the editor view, not in the scene; an empty clip ends that */
  async previewAnimation(entityId: string, componentId: string, clip: string, time: number): Promise<void> {
    if (!Number.isFinite(time)) throw new Error(`time must be a number of seconds, not ${time}`)
    await this.send(Commands.PreviewAnimation, { entityId, componentId, clip, time })
  }

  // ==================== Navigation meshes (protocol 1.49.0) ====================

  /**
   * Bakes a NavMeshSurface of the open scene to a .navmesh file and sets its field (one undo step; the file is none). An
   * empty path is the file it has, or a new one. A large scene takes seconds, in which the host answers nothing else.
   */
  async bakeNavMesh(entityId: string, componentId: string, path: string, overwrite: boolean): Promise<{ path: string; uuid: string }> {
    const made = await this.send(Commands.BakeNavMesh, { entityId, componentId, path, overwrite })
    return { path: made.path, uuid: made.uuid }
  }

  /** The ground of a NavMeshSurface, at most maxTriangles of it */
  async getNavMesh(entityId: string, componentId: string, maxTriangles: number): Promise<NavMeshGround> {
    checkMaxTriangles(maxTriangles)
    return parseNavMesh(await this.send(Commands.GetNavMesh, { entityId, componentId, maxTriangles }))
  }

  // ==================== Undo, redo and autosave (protocol 1.6) ====================

  /** Undoes the latest step that is done; the answer is validated (parseEditResult) */
  async undo(): Promise<EditResultResponse> {
    return parseEditResult(await this.send(Commands.Undo, {}))
  }

  /** Redoes the step undone last */
  async redo(): Promise<EditResultResponse> {
    return parseEditResult(await this.send(Commands.Redo, {}))
  }

  /** Starts an edit group: every edit until the matching endEditGroup is one undo step named label */
  beginEditGroup(label: string): Promise<void> {
    try {
      checkEditGroupLabel(label)
    } catch (e) {
      return Promise.reject(e)
    }
    return this.send(Commands.BeginEditGroup, { label })
  }

  /** Ends the innermost edit group (an Error when none is open) */
  endEditGroup(): Promise<void> {
    return this.send(Commands.EndEditGroup, {})
  }

  /** Every step of the history, oldest first, and the cursor; the answer is validated (parseHistory) */
  async getHistory(): Promise<HistoryResponse> {
    return parseHistory(await this.send(Commands.GetHistory, {}))
  }

  /** Whether the open scene has an autosave, and its file's path, size and time; validated (parseAutosaveInfo) */
  async getAutosave(): Promise<AutosaveInfo> {
    return parseAutosaveInfo((await this.send(Commands.GetAutosave, {})).info)
  }

  /** Replaces the open scene's content with its autosave, as one undoable step */
  restoreAutosave(): Promise<SceneInfoResponse> {
    return this.send(Commands.RestoreAutosave, {})
  }

  /**
   * Writes the open scene's unsaved changes to its autosave now, for a restart of the host (protocol 1.52.0). exists is
   * false when nothing is unsaved; rejects when the changes could not be kept.
   */
  async flushAutosave(): Promise<AutosaveInfo> {
    return parseAutosaveInfo((await this.send(Commands.FlushAutosave, {})).info)
  }

  /** Deletes the open scene's autosave (not an error when there is none) */
  discardAutosave(): Promise<void> {
    return this.send(Commands.DiscardAutosave, {})
  }

  // ==================== Assets ====================

  async createScript(name: string): Promise<string> {
    return (await this.send(Commands.CreateScript, { name })).scriptTemplate
  }

  rescanAssets(): Promise<void> {
    return this.send(Commands.RescanAssets, {})
  }

  /**
   * The assets of a folder (protocol 1.9.0; res://..., empty for the whole assets folder) and its subfolders, or with
   * recursive everything below; sorted by path, not paged. The answer is validated (parseAssetList).
   */
  async listAssets(folder: string, recursive: boolean): Promise<AssetListResponse> {
    return parseAssetList(await this.send(Commands.ListAssets, { folder, recursive }))
  }

  /** One asset by res:// path or UUID, with its import settings and whether the engine holds it; validated */
  async getAssetInfo(uuidOrPath: string): Promise<AssetDetails> {
    return parseAssetDetails((await this.send(Commands.GetAssetInfo, { uuidOrPath })).info)
  }

  /** Replaces an asset's import settings (a JSON object of at most 64 KiB; the host checks) and saves its .meta */
  setImportSettings(path: string, customData: unknown): Promise<void> {
    return this.send(Commands.SetImportSettings, { path, customData })
  }

  /** A text file of the project (a script, a scene, JSON, ...; at most 4 MiB of UTF-8), exactly as it is on disk */
  async readTextAsset(path: string): Promise<string> {
    const text = (await this.send(Commands.ReadTextAsset, { path })).text
    if (typeof text !== "string") throw new Error("The text asset's text must be a string")
    return text
  }

  /** Writes a text file (made when it doesn't exist, in a folder that does); a loaded script is reloaded */
  writeTextAsset(path: string, text: string): Promise<void> {
    return this.send(Commands.WriteTextAsset, { path, text })
  }

  /** Makes a .lua file from the behaviour-script template (and the folders above it); answers its path and UUID */
  async createScriptAsset(path: string, className: string): Promise<{ path: string; uuid: string }> {
    const created = await this.send(Commands.CreateScriptAsset, { path, className })
    if (typeof created.path !== "string" || typeof created.uuid !== "string") {
      throw new Error("The created script's path and uuid must be strings")
    }
    return { path: created.path, uuid: created.uuid }
  }

  /** Makes a folder and those above it that are missing (Ok when it exists) */
  createFolder(path: string): Promise<void> {
    return this.send(Commands.CreateFolder, { path })
  }

  /**
   * Moves (and renames) assets and folders (protocol 1.24.0, 1..256 {from, to}: `to` is the new full path). All or
   * nothing: the host refuses the whole call for a collision, a path outside the assets or the open scene's file. An
   * asset keeps its UUID, so what refers to it by UUID keeps working. The answer lists what moved and the host's
   * warnings (a script that names the old path).
   */
  async moveAssets(moves: AssetMove[]): Promise<AssetsMovedResult> {
    return parseAssetsMoved((await this.send(Commands.MoveAsset, { moves })).result)
  }

  // ==================== Prefab stage (protocol 1.26.0) ====================

  /**
   * Opens a prefab (asset UUID or res:// path) for editing: the host parks the open scene and loads the prefab's tree as
   * the loaded scene. mode "context" shows it inside the parked scene at anchorEntityId (an instance; "" for the first).
   * Refused (stageOpen) while a stage is open. Answers the stage.
   */
  async openPrefabStage(uuidOrPath: string, mode: PrefabStageMode, anchorEntityId: string): Promise<PrefabStage | null> {
    return parsePrefabStageInfo((await this.send(Commands.OpenPrefabStage, { uuidOrPath, mode, anchorEntityId })).info)
  }

  /** Switches the open stage between Isolated and In Scene (not an edit) */
  async setPrefabStageMode(mode: PrefabStageMode): Promise<PrefabStage | null> {
    return parsePrefabStageInfo((await this.send(Commands.SetPrefabStageMode, { mode })).info)
  }

  /** Writes the stage to its .prefab file */
  async savePrefabStage(): Promise<PrefabStage | null> {
    return parsePrefabStageInfo((await this.send(Commands.SavePrefabStage, {})).info)
  }

  /** Closes the stage and gets the parked scene back; refused (unsavedChanges) with unsaved changes unless discard */
  async closePrefabStage(discard: boolean): Promise<PrefabStage | null> {
    return parsePrefabStageInfo((await this.send(Commands.ClosePrefabStage, { discard })).info)
  }

  /** The open stage, or null (a Read command) */
  async getPrefabStage(): Promise<PrefabStage | null> {
    return parsePrefabStageInfo((await this.send(Commands.GetPrefabStage, {})).info)
  }

  // ==================== Events ====================

  /**
   * The host's events (its log lines, for now) after afterSeq in epoch: see EventPump for the epoch rule. Pass 0, 0
   * for everything the host still keeps; maxEvents 0 skips to the newest seq.
   */
  pollEvents(epoch: number, afterSeq: number, maxEvents: number): Promise<EventsResponse> {
    return this.send(Commands.PollEvents, { epoch, afterSeq, maxEvents })
  }

  // ==================== Play mode (protocol 1.10.0) ====================

  /**
   * Edit host: writes a snapshot file and answers its absolute path. scenePath "" is the open scene as it is in memory
   * (unsaved edits included); a res:// scene path is that file as it is on disk. Saves nothing, moves no revision.
   */
  async writePlaySnapshot(scenePath: string): Promise<string> {
    return (await this.send(Commands.WritePlaySnapshot, { scenePath })).file
  }

  /** Play host: pauses or resumes the game */
  setPaused(paused: boolean): Promise<void> {
    return this.send(Commands.SetPaused, { paused })
  }

  /** Play host, paused: runs 1 to 1000 fixed-timestep frames now, without drawing */
  step(frames: number): Promise<void> {
    return this.send(Commands.Step, { frames })
  }

  /** Both hosts: Edit (an edit host), Playing or Paused, with the game's frame count and time in seconds */
  getPlayState(): Promise<PlayStateResponse> {
    return this.send(Commands.GetPlayState, {})
  }

  /** Play host: key, mouse button, pointer and scroll events, at most 1024, applied in order or not at all */
  sendInput(events: InputEvent[]): Promise<void> {
    return this.send(Commands.SendInput, { events })
  }

  // ==================== Editor extensions (protocol 1.14.0, running items since 1.15.0) ====================

  /** Whether the connected host's Hello answer lists the capability (false when not connected) */
  hasCapability(name: string): boolean {
    return hasCapability(this.serverInfo?.capabilities, name)
  }

  /**
   * The host's Lua editor extensions: a ListEditorExtensions answer, validated. "unsupported", without sending
   * anything, when the host lacks the editorExtensions capability (a host before 1.14.0). A host without
   * --editor-extensions answers ok with enabled false. Never throws: a refusal or a bad answer is an error result.
   */
  listEditorExtensions(): Promise<ExtensionsResult<ExtensionsInfo>> {
    return this.extensionCommand(Commands.ListEditorExtensions, (r) => parseExtensionsInfo(r.info))
  }

  /** The menu items the extensions declared (the captured UI, no Lua runs); like listEditorExtensions otherwise */
  getEditorUi(): Promise<ExtensionsResult<ExtensionsUi>> {
    return this.extensionCommand(Commands.GetEditorUi, (r) => parseExtensionsUi(r.ui))
  }

  /**
   * Loads every extension file again (an Admin command: another role gets the forbidden kind, a read-only host the
   * readOnly one, a host without --editor-extensions the disabled one); like listEditorExtensions otherwise
   */
  reloadEditorExtensions(): Promise<ExtensionsResult<ExtensionsInfo>> {
    return this.extensionCommand(Commands.ReloadEditorExtensions, (r) => parseExtensionsInfo(r.info))
  }

  /**
   * Runs one menu item of an extension (protocol 1.15.0; a Write command, edit-only) as one undo step. selection is the
   * UUIDs of the selected objects (at most 4096), params the item's form values ({} for none), uiRevision the one of
   * the GetEditorUi the request was built from. The caller settles its pending edits and closes its edit groups first.
   * "unsupported", without sending anything, when the host lacks the editorExtensions capability or speaks a protocol
   * before 1.15 (a 1.14 host has the capability but not the command). Arguments of the wrong shape are an "invalid"
   * error, also unsent. The host's refusals are kinds of their own: staleUi (fetch GetEditorUi again), editGroupOpen,
   * disabled, failed (its changes were taken back), faulted, forbidden, readOnly. Never throws.
   */
  invokeMenuItem(
    itemId: string,
    selection: string[],
    params: Record<string, unknown>,
    uiRevision: number
  ): Promise<ExtensionsResult<InvokeResult>> {
    if (!supportsInvokeMenuItem(this.serverInfo?.capabilities, this.serverInfo?.protocolVersion)) {
      return Promise.resolve({ status: "unsupported" })
    }
    const problem = checkInvokeArguments(itemId, selection, params, uiRevision)
    if (problem !== null) {
      return Promise.resolve({ status: "error", kind: "invalid", message: `InvokeMenuItem: ${problem}` })
    }
    return this.extensionCommand(Commands.InvokeMenuItem, (r) => parseInvokeResult(r), {
      itemId,
      selection,
      params,
      uiRevision,
    })
  }

  /**
   * Runs one button of an inspector section on one component (protocol 1.16.0; a Write command, edit-only), exactly as
   * invokeMenuItem runs an item: one undo step, the same result and the same error kinds. componentId is the UUID of the
   * component the inspector shows, actionId the button's id, params the button's form values ({} for none), uiRevision
   * the one of the GetEditorUi the button came from. The caller settles its pending edits and closes its edit groups
   * first. "unsupported", without sending anything, when the host lacks the editorExtensions capability or speaks a
   * protocol before 1.16 (a 1.14 or 1.15 host has the capability but not the command). Arguments of the wrong shape are
   * an "invalid" error, also unsent. Never throws.
   */
  invokeInspectorAction(
    componentId: string,
    actionId: string,
    params: Record<string, unknown>,
    uiRevision: number
  ): Promise<ExtensionsResult<InvokeResult>> {
    if (!supportsInvokeInspectorAction(this.serverInfo?.capabilities, this.serverInfo?.protocolVersion)) {
      return Promise.resolve({ status: "unsupported" })
    }
    const problem = checkInspectorArguments(componentId, actionId, params, uiRevision)
    if (problem !== null) {
      return Promise.resolve({ status: "error", kind: "invalid", message: `InvokeInspectorAction: ${problem}` })
    }
    return this.extensionCommand(Commands.InvokeInspectorAction, (r) => parseInvokeResult(r), {
      componentId,
      actionId,
      params,
      uiRevision,
    })
  }

  private async extensionCommand<Request, Response, T>(
    spec: CommandSpec<Request, Response>,
    parse: (response: Response) => T | null,
    request: Request = {} as Request
  ): Promise<ExtensionsResult<T>> {
    if (!this.hasCapability(EditorExtensionsCapability)) return { status: "unsupported" }
    try {
      const value = parse(await this.send(spec, request))
      if (value === null) return { status: "error", kind: "malformed", message: `${spec.name}: the answer is not valid` }
      return { status: "ok", value }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (e instanceof EngineError) {
        const code = e.code
        return code === undefined
          ? { status: "error", kind: "other", message }
          : { status: "error", kind: extensionErrorKindOf(code), message, code }
      }
      return { status: "error", kind: "other", message }
    }
  }

  // ==================== Engine Health ====================

  /** Per-subsystem status (window, renderer, audio, ...); healthy is false when any of them failed */
  getEngineHealth(): Promise<EngineHealthResponse> {
    return this.send(Commands.GetEngineHealth, {})
  }

  /**
   * Protocol 1.28.0 (engineStats capability): the host's frame records after sinceFrame (it keeps the last 240; 0 for all
   * of them), a summary, the last rendered frame's counters, and the scene, Lua, physics and process figures it has.
   * A Read command that never logs; the first call turns the host's frame timers on, and 10 s without one turns them off.
   */
  async getEngineStats(sinceFrame: number): Promise<EngineStats> {
    return validateEngineStats((await this.send(Commands.GetEngineStats, { sinceFrame })).stats)
  }

  /**
   * Protocol 1.54.0 (profiler capability), play host only: begins a recording of the game's frames, and forgets the last.
   * info.ok false says why not.
   */
  async startProfile(options: ProfileOptions): Promise<ProfileInfo> {
    return validateProfileInfo((await this.send(Commands.StartProfile, { options })).info)
  }

  /** Ends the recording that runs; its capture can then be read */
  async stopProfile(): Promise<ProfileInfo> {
    return validateProfileInfo((await this.send(Commands.StopProfile, {})).info)
  }

  /** The state of the host's recording, for polling */
  async getProfileInfo(): Promise<ProfileInfo> {
    return validateProfileInfo((await this.send(Commands.GetProfile, { id: 0, offset: 0, maxBytes: 0 })).info)
  }

  /** The finished capture's bytes: what readCapture (src/protocol/profile.ts) reads */
  async downloadProfile(): Promise<Uint8Array> {
    const info = await this.getProfileInfo()
    if (info.state !== "ready" || info.size === undefined) throw new Error("There is no finished profile to read")
    if (info.size > MaxProfileBytes) throw new Error("The profile is too large to read")
    const bytes = new Uint8Array(info.size)
    let at = 0
    while (at < bytes.length) {
      const answer = await this.send(Commands.GetProfile, { id: info.id, offset: at, maxBytes: ProfileChunkBytes })
      const chunk = validateProfileInfo(answer.info)
      if (!chunk.ok) throw new Error(chunk.error ?? "The host did not give the profile")
      if (chunk.offset !== at || answer.data.length === 0 || at + answer.data.length > bytes.length) throw new Error("The host's answer is not the part of the profile that was asked for")
      bytes.set(answer.data, at)
      at += answer.data.length
    }
    return bytes
  }

  // ==================== Internals ====================

  /** Says Hello on the socket that just connected, and opens the session when the host accepts it */
  private async hello(socket: net.Socket, options: ConnectOptions): Promise<ServerInfoResponse> {
    const request = {
      clientName: options.clientName ?? DefaultClientName,
      protocolVersion: PROTOCOL_VERSION,
      token: options.token ?? "",
      // Protocol 1.11: a refused command is answered with ErrorCoded (message and code); a 1.10 host ignores the flag
      errorCodes: true,
      // Protocol 1.12: the user; an empty one is encoded as an empty string, which a host reads as none
      user: options.user ?? "",
      // Protocol 1.22: an agent yields to people; a human session never sets it
      yield: options.yield === true,
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HelloError(`The editor host didn't answer Hello within ${HelloTimeoutMilliseconds} ms`)),
        HelloTimeoutMilliseconds
      )
    })
    let info: ServerInfoResponse
    try {
      info = await Promise.race([this.send(helloSpec, request), timeout])
    } catch (e) {
      if (e instanceof EngineError && e.code === BusyCode) throw new HostBusyError(busyHolderRole(e.message))
      if (e instanceof EngineError) throw new HelloError(`The editor host refused Hello: ${e.message}`)
      throw e
    } finally {
      clearTimeout(timer)
    }

    if (!isProtocolCompatible(info.protocolVersion)) {
      throw new HelloError(
        `The editor host speaks protocol ${info.protocolVersion}, this editor ${PROTOCOL_VERSION} ` +
          "(the major versions must match)"
      )
    }
    if (parseProtocolVersion(info.protocolVersion)?.minor !== parseProtocolVersion(PROTOCOL_VERSION)?.minor) {
      console.warn(
        `The editor host speaks protocol ${info.protocolVersion}, this editor ${PROTOCOL_VERSION}: ` +
          "commands only one of them knows will fail"
      )
    }
    // A reconnect or close while waiting rejects the Hello request, but one can come between its answer and here
    if (this.socket !== socket) throw new Error("Connection closed")
    this.session = info
    return info
  }

  private onData(chunk: Buffer): void {
    let frames: Frame[]
    try {
      frames = this.reader.push(chunk)
    } catch (e) {
      // A corrupt stream can't be resynchronised
      console.error("Closing the engine connection:", e)
      this.closeSocket(e instanceof Error ? e : new Error(String(e)))
      return
    }

    for (const frame of frames) {
      if (isEventType(frame.type)) {
        this.eventListener?.(frame)
        continue
      }
      const pending = this.requestQueue.shift()
      if (pending) {
        pending.resolve(frame)
      } else {
        console.warn("Received a response with no pending request:", frame.type)
      }
    }
  }

  /** Destroys the current socket (if any), drops any partial response and rejects every pending request */
  private closeSocket(error: Error): void {
    const socket = this.detach(error)
    socket?.destroy()
  }

  /**
   * Ends the current connection for this client without touching the socket: the socket stops being current, a
   * connect() still waiting on it and every pending request are rejected, and close listeners are told
   */
  private detach(error: Error): net.Socket | null {
    const socket = this.socket
    this.socket = null
    this.session = null
    this.reader.reset()
    if (socket) this.failConnect(socket, error)
    this.rejectPending(error)
    if (socket) {
      this.emitClose()
    }
    return socket
  }

  /** Rejects the connect() waiting on socket, if any */
  private failConnect(socket: net.Socket, error: Error): void {
    if (this.pendingConnect?.socket !== socket) return
    const { reject } = this.pendingConnect
    this.pendingConnect = null
    reject(error)
  }

  private rejectPending(error: Error): void {
    const pending = this.requestQueue
    this.requestQueue = []
    pending.forEach((req) => req.reject(error))
  }

  private emitClose(): void {
    this.closeListeners.forEach((listener) => {
      try {
        listener()
      } catch (e) {
        console.error("Engine close listener failed:", e)
      }
    })
  }
}
