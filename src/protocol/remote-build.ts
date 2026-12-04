// Building on the host (protocol 1.38.0: BuildList, BuildDoctor, BuildStart, BuildCancel, GetBuildState). A host
// started with --allow-builds lets an admin run n2build on its own machine; every answer is one BuildInfo with the
// host's gate, so a closed host says why. The host owns the build, not the session. This holds the capability name,
// the gate words and the shape check for the answer (the generated decoder only parses the JSON).
import type { BuildArtifactInfo, BuildInfo, BuildLine, BuildState } from "./protocol.generated"

/** The Hello capability of a host that has the build commands (whether it builds is the gate) */
export const RemoteBuildCapability = "remoteBuild"

/** The Hello capability of a host whose BuildStart takes an archive and that has BuildArtifact (protocol 1.40.0) */
export const BuildArtifactsCapability = "buildArtifacts"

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

/** Why a host does not build, in words for the panel: its own reason, with what to set when it names it */
export function closedBuildReason(info: BuildInfo): string {
  const reason = info.reason !== "" ? info.reason : "this host does not build"
  return info.detail !== undefined && info.detail !== "" ? `${reason}: ${info.detail}` : reason
}
