// The profiler (protocol 1.54.0: StartProfile, StopProfile, GetProfile; the engine's docs/profiler.html). A play host records
// and hands over the capture as it is; what it means is worked out here, by the engine's own module, which n2build uses too
// (profile-analysis.generated.ts, copied by scripts/sync-protocol.js). This file gives that module its types. No DOM.
import * as analysis from "./profile-analysis.generated"
import type { ProfileInfo } from "./protocol.generated"

/** The Hello capability of a host that answers the three commands */
export const ProfilerCapability = "profiler"
/** What is asked for in one GetProfile (the host gives at most 4 MiB) */
export const ProfileChunkBytes = 4 * 1024 * 1024
/** The largest capture read from a host */
export const MaxProfileBytes = 1024 * 1024 * 1024
/** The largest capture file the editor opens: reading one takes several times its size in memory */
export const MaxProfileFileBytes = 512 * 1024 * 1024

export interface ProfileFrame {
  number: number
  /** Milliseconds since the recording began */
  beginMs: number
  endMs: number
  workMs: number
  intervalMs: number
}

export interface ProfileLane {
  name: string
  kind: "main" | "thread" | "gpu"
}

/** An opened capture: the module's own, of which these parts are for reading */
export interface ProfileCapture {
  header: { game?: { name?: string; scene?: string; host?: string }; recording: { level: string; endedBy: string; frames: number } }
  frames: ProfileFrame[]
  lanes: ProfileLane[]
}

export interface ProfileObject {
  id: string
  name: string
}

/** One scope of a report: averages per frame, in milliseconds */
export interface ProfileScope {
  name: string
  scope: string
  category: string
  /** res:// path, with a line for some; null for the engine's own */
  source: string | null
  thread: "main" | "threads" | "gpu"
  selfMs: number
  totalMs: number
  callsPerFrame: number
  maxFrameMs: number
  maxFrame: number | null
  longestCallMs: number
  longestCallObject: ProfileObject | null
  allocatedBytes: number
  framesPresent: number
}

export interface Distribution {
  avg: number
  p50: number
  p95: number
  p99: number
  min: number
  max: number
}

/** What is recorded: every scope, samples of the Lua functions too (protocol 1.55.0), or a frame's sections alone */
export type ProfileLevel = "detailed" | "functions" | "summary"

/** A Lua function found by the samples of the level "functions", with its share of the callback it ran in */
export interface ProfileFunction {
  name: string
  source: string | null
  line: number
  callback: string
  callbackSource: string | null
  selfMs: number
  share: number
  samples: number
  /** The line most of its samples were at */
  hotLine: number | null
  hotLineShare: number
}

export interface ProfileReport {
  schema: string
  version: number
  frames: { count: number; first: number; last: number; workMs: Distribution; intervalMs: Distribution | null; fps: number | null; unnamedMs: number }
  bottleneck: { bound: string; cpuMs: number; gpuMs: number | null; why: string }
  scopes: ProfileScope[]
  scopesInAll: number
  /** Only of a capture of the level "functions" */
  functions?: ProfileFunction[]
  worstFrames: Array<{ frame: number; workMs: number; timesAverage: number; different: Array<{ name: string; source: string | null; extraMs: number }> }>
  counters: Array<{ name: string; category: string; avg: number; min: number; max: number; last: number }>
  warnings: string[]
}

export interface ProfileCounterSeries {
  name: string
  category: string
  avg: number
  min: number
  max: number
  last: number
  /** [frame index, value] */
  series: Array<[number, number]>
}

export interface ProfileChange {
  beforeMs: number
  afterMs: number
  changeMs: number
  /** null: there was none before */
  changePercent: number | null
  noiseMs: number
  significant: boolean
}

export interface ProfileComparison {
  schema: string
  version: number
  noiseFrom: "runs" | "frames"
  frame: ProfileChange
  scopes: Array<{ name: string; scope: string; category: string; source: string | null; thread: string; status: "both" | "new" | "gone"; self: ProfileChange; total: ProfileChange; callsBefore: number; callsAfter: number }>
  scopesInAll: number
  changed: number
  failOver: number | null
  failed: Array<{ name: string; source?: string | null; changePercent: number | null; changeMs: number }>
  warnings: string[]
}

export interface ProfileFrameScope {
  name: string
  scope: string
  category: string
  source: string | null
  object: ProfileObject | null
  /** Milliseconds from the frame's begin */
  beginMs: number
  totalMs: number
  selfMs: number
  calls: number
  allocatedBytes: number
  depth: number
}

export interface ProfileFrameTree {
  frame: number
  workMs: number
  tree: ProfileTreeNode
  leftOut: number
}

export interface ProfileTreeNode {
  name: string
  category: string
  source: string | null
  totalMs: number
  selfMs: number
  calls: number
  children: ProfileTreeNode[]
}

export type ProfileSort = "self" | "total" | "calls" | "allocated" | "max"
/** Frame indices, both included */
export interface FrameRange {
  first: number
  last: number
}

/** A file that is no capture, a damaged one, or one of a newer format: its message is for the user */
export const CaptureError = analysis.CaptureError as unknown as new (message: string) => Error
export const readCapture = analysis.readCapture as unknown as (bytes: Uint8Array) => ProfileCapture
export const reportOf = analysis.report as unknown as (
  capture: ProfileCapture,
  options?: { limit?: number; sort?: ProfileSort; script?: string | null; worst?: number; range?: FrameRange }
) => ProfileReport
export const compareCaptures = analysis.compare as unknown as (
  before: ProfileCapture | ProfileCapture[],
  after: ProfileCapture | ProfileCapture[],
  options?: { limit?: number; failOver?: number | null }
) => ProfileComparison
/** The index of the frame with this number, or -1 */
export const frameIndex = analysis.frameIndex as unknown as (capture: ProfileCapture, number: number) => number
export const frameScopes = analysis.frameScopes as unknown as (capture: ProfileCapture, index: number) => Array<ProfileLane & { scopes: ProfileFrameScope[] }>
export const frameTree = analysis.frameTree as unknown as (capture: ProfileCapture, index: number, options?: { leastMs?: number; limit?: number }) => ProfileFrameTree
export const counterSeries = (capture: ProfileCapture, range?: FrameRange): ProfileCounterSeries[] =>
  (analysis.counters as unknown as (capture: ProfileCapture, range: FrameRange | undefined, series: boolean) => ProfileCounterSeries[])(capture, range, true)

/** The generated decoder only parses the JSON: this checks its shape */
export function validateProfileInfo(value: unknown): ProfileInfo {
  const info = value as ProfileInfo | null
  const number = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0
  if (
    typeof info !== "object" ||
    info === null ||
    typeof info.available !== "boolean" ||
    typeof info.ok !== "boolean" ||
    typeof info.state !== "string" ||
    !number(info.id) ||
    !number(info.frames) ||
    (info.size !== undefined && !number(info.size)) ||
    (info.offset !== undefined && !number(info.offset)) ||
    (info.error !== undefined && typeof info.error !== "string")
  ) {
    throw new Error("The profiler's answer has an unexpected shape")
  }
  return info
}
