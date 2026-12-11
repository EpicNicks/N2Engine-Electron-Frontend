// Building on the host (protocol 1.38.0: BuildList, BuildDoctor, BuildStart, BuildCancel, GetBuildState). A host
// started with --allow-builds lets an admin run n2build on its own machine; every answer is one BuildInfo with the
// host's gate, so a closed host says why. The host owns the build, not the session. This holds the capability name,
// the gate words and the shape check for the answer (the generated decoder only parses the JSON).
import type { BuildArtifactInfo, BuildInfo, BuildLine, BuildState, PortInfo } from "./protocol.generated"

/** The Hello capability of a host that has the build commands (whether it builds is the gate) */
export const RemoteBuildCapability = "remoteBuild"

/** The Hello capability of a host whose BuildStart takes an archive and that has BuildArtifact (protocol 1.40.0) */
export const BuildArtifactsCapability = "buildArtifacts"

/** The Hello capability of a host that lists and deletes what its builds left (protocol 1.41.0) */
export const BuildFilesCapability = "buildFiles"

/** The Hello capability of a host whose BuildStart takes serve: it serves the built web game on its loopback (protocol 1.42.0) */
export const BuildServeCapability = "buildServe"

/**
 * Why a remote host's build can't be told to rebuild the engine: BuildStart has no field for n2build's --rebuild-engine,
 * so the host's n2build uses its own player cache (docs/build-targets.html#player-cache in the engine repo)
 */
export const RemoteRebuildEngineReason =
  "Rebuild engine is for builds on this machine: a remote host's BuildStart has no field for it, so the host's n2build uses its own player cache"

/** The one target a host serves (protocol 1.42.0) */
export const ServedTarget = "web"

/** Why a native target is not built and run on a remote host */
export const NativeRunReason =
  "Build and Run on a remote host is offered for the web target only: a desktop game would open on the host's machine, where you cannot see it"

/** Why a host without the buildServe capability does not build and run */
export const NoServeCapabilityReason = "This host cannot serve the game: it lacks the buildServe capability (protocol 1.42.0)"

/**
 * The Hello capability of a host that carries a served game's traffic over the editor's own connection (protocol 1.43.0:
 * PortOpen, PortData, PortClose)
 */
export const PortForwardCapability = "portForward"

/**
 * How the editor reaches a web game the remote host serves (frontend #106): "ssh" a separate connection, a second ssh
 * forward to the game's port (recommended); "editor" through the editor's own connection to the host (portForward)
 */
export type GameReach = "ssh" | "editor"

export const isGameReach = (value: unknown): value is GameReach => value === "ssh" || value === "editor"

/** Why Build and Run is refused to an editor connected at the host's own address, with Separate connection chosen */
export const DirectServeReason =
  "The web game is reached through a second ssh forward, and this editor is connected to the host at its own address, without ssh: connect through ssh to build and run it"

/** The same, when the host could carry the game itself: the other choice works */
export const DirectServeChooseEditorReason =
  "Separate connection needs an ssh connection, and this editor is connected to the host at its own address: choose Through the editor under Reach the game, or connect through ssh"

/** Why Through the editor is refused by a host without the portForward capability */
export const NoPortForwardReason =
  "This host cannot carry the game through the editor: it lacks the portForward capability (protocol 1.43.0). Choose Separate connection under Reach the game"

/** The choice a remote starts with: Separate connection where there is ssh, else the one that can work */
export function defaultGameReach(host: { ssh: boolean; portForward: boolean }): GameReach {
  return host.ssh || !host.portForward ? "ssh" : "editor"
}

/** Why Build and Run of the web target is not offered on a remote host, or null when it is */
export function serveRefusal(host: { buildServe: boolean; ssh: boolean; portForward?: boolean; reach?: GameReach }): string | null {
  if (!host.buildServe) return NoServeCapabilityReason
  if (host.reach === "editor") return host.portForward === true ? null : NoPortForwardReason
  if (!host.ssh) return host.portForward === true ? DirectServeChooseEditorReason : DirectServeReason
  return null
}

/** The gate a host that builds reports; every other word, one this editor does not know included, is a closed gate */
export const OpenBuildGate = "open"

const isString = (v: unknown): v is string => typeof v === "string"
const isBool = (v: unknown): v is boolean => typeof v === "boolean"
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

function isLine(v: unknown): v is BuildLine {
  if (typeof v !== "object" || v === null) return false
  const l = v as Record<string, unknown>
  return isNumber(l.seq) && isString(l.text)
}

function validateState(value: unknown): BuildState {
  if (typeof value !== "object" || value === null) throw new Error("The build answer's state must be an object")
  const s = value as Record<string, unknown>
  if (!isNumber(s.id) || !isString(s.status) || !isString(s.target) || !isString(s.config) || !isNumber(s.startedAtMs)) {
    throw new Error("The build state's id, status, target, config and startedAtMs are wrong")
  }
  if (!isNumber(s.firstSeq) || !isNumber(s.nextSeq)) throw new Error("The build state's firstSeq and nextSeq must be numbers")
  if (
    (s.endedAtMs !== undefined && !isNumber(s.endedAtMs)) ||
    (s.exitCode !== undefined && !isNumber(s.exitCode)) ||
    (s.error !== undefined && !isString(s.error))
  ) {
    throw new Error("The build state's endedAtMs, exitCode and error are wrong")
  }
  if ((s.serving !== undefined && !isBool(s.serving)) || (s.servePort !== undefined && !isNumber(s.servePort))) {
    throw new Error("The build state's serving and servePort are wrong")
  }
  if (!Array.isArray(s.lines) || !s.lines.every(isLine)) throw new Error("The build state's lines must be a list of {seq, text}")
  return value as BuildState
}

/** Returns the answer when it has the documented shape; throws an Error naming the problem otherwise */
export function validateBuildInfo(value: unknown): BuildInfo {
  if (typeof value !== "object" || value === null) throw new Error("The build answer must be an object")
  const v = value as Record<string, unknown>
  if (!isBool(v.allowed) || !isBool(v.ok)) throw new Error("The build answer's allowed and ok must be booleans")
  if (!isString(v.gate) || !isString(v.reason)) throw new Error("The build answer's gate and reason must be strings")
  if ((v.detail !== undefined && !isString(v.detail)) || (v.error !== undefined && !isString(v.error))) {
    throw new Error("The build answer's detail and error must be strings")
  }
  if (v.events !== undefined && !Array.isArray(v.events)) throw new Error("The build answer's events must be a list")
  if (v.state !== undefined) validateState(v.state)
  if (v.owner !== undefined && !isString(v.owner)) throw new Error("The build answer's owner must be a string")
  if (v.totalBytes !== undefined && !isNumber(v.totalBytes)) throw new Error("The build answer's totalBytes must be a number")
  if (v.files !== undefined) {
    if (!Array.isArray(v.files)) throw new Error("The build answer's files must be an array")
    for (const f of v.files as unknown[]) {
      const file = f as Record<string, unknown> | null
      if (
        typeof file !== "object" || file === null || !isString(file.id) || !isString(file.name) || !isString(file.group) ||
        !isString(file.kind) || !isNumber(file.size) || !isNumber(file.modifiedMs) || !isBool(file.current)
      ) {
        throw new Error("A build file in the answer is missing its id, name, group, kind, size, modifiedMs or current")
      }
    }
  }
  if (v.deleted !== undefined && (!Array.isArray(v.deleted) || !(v.deleted as unknown[]).every(isString))) {
    throw new Error("The build answer's deleted must be an array of strings")
  }
  if (v.failed !== undefined) {
    if (!Array.isArray(v.failed)) throw new Error("The build answer's failed must be an array")
    for (const f of v.failed as unknown[]) {
      const failure = f as Record<string, unknown> | null
      if (typeof failure !== "object" || failure === null || !isString(failure.id) || !isString(failure.error)) {
        throw new Error("A failure in the build answer is missing its id or error")
      }
    }
  }
  return value as BuildInfo
}

/** Returns BuildArtifact's info when it has the documented shape; throws an Error naming the problem otherwise */
export function validateBuildArtifactInfo(value: unknown): BuildArtifactInfo {
  if (typeof value !== "object" || value === null) throw new Error("The artifact answer must be an object")
  const v = value as Record<string, unknown>
  if (!isBool(v.allowed) || !isBool(v.ok)) throw new Error("The artifact answer's allowed and ok must be booleans")
  if (!isString(v.gate) || !isString(v.reason)) throw new Error("The artifact answer's gate and reason must be strings")
  for (const key of ["detail", "owner", "error", "name"]) {
    if (v[key] !== undefined && !isString(v[key])) throw new Error(`The artifact answer's ${key} must be a string`)
  }
  for (const key of ["size", "buildId", "offset"]) {
    if (v[key] !== undefined && (!isNumber(v[key]) || (v[key] as number) < 0)) throw new Error(`The artifact answer's ${key} must be a number`)
  }
  return value as BuildArtifactInfo
}

/** Checks a Port answer (protocol 1.43.0): the gate, ok, and what a stream did */
export function validatePortInfo(value: unknown): PortInfo {
  if (typeof value !== "object" || value === null) throw new Error("The port answer must be an object")
  const v = value as Record<string, unknown>
  if (!isBool(v.allowed) || !isBool(v.ok)) throw new Error("The port answer's allowed and ok must be booleans")
  if (!isString(v.gate) || !isString(v.reason)) throw new Error("The port answer's gate and reason must be strings")
  for (const key of ["detail", "owner", "error"]) {
    if (v[key] !== undefined && !isString(v[key])) throw new Error(`The port answer's ${key} must be a string`)
  }
  for (const key of ["stream", "accepted", "window", "streams"]) {
    if (v[key] !== undefined && (!isNumber(v[key]) || (v[key] as number) < 0)) throw new Error(`The port answer's ${key} must be a number`)
  }
  if (v.closed !== undefined && !isBool(v.closed)) throw new Error("The port answer's closed must be a boolean")
  if (v.ready !== undefined && (!Array.isArray(v.ready) || !v.ready.every((id) => isNumber(id) && id > 0))) {
    throw new Error("The port answer's ready must be stream ids")
  }
  return value as PortInfo
}

/** Why a host does not build, in words for the panel: its own reason, with what to set when it names it */
export function closedBuildReason(info: BuildInfo): string {
  const reason = info.reason !== "" ? info.reason : "this host does not build"
  return info.detail !== undefined && info.detail !== "" ? `${reason}: ${info.detail}` : reason
}
