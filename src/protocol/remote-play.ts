// Remote Play (frontend #105; protocol 1.44.0): a scene played on the remote host and streamed to the editor. What a
// session is started with, what each choice costs (measured: engine orchestrator/proposals/remote-play-105.md), and the
// check of the host's answers.
import type { RemotePlayInfo } from "./protocol.generated"

/** The Hello capability of a host that plays and streams (a Linux build with the encoders, protocol 1.44.0) */
export const RemotePlayCapability = "remotePlay"

export type RemotePlayCodec = "vp9" | "h264" | "av1"

export interface RemotePlaySettings {
  codec: RemotePlayCodec
  width: number
  height: number
  fps: number
  bitrateKbps: number
}

export const DefaultRemotePlaySettings: RemotePlaySettings = {
  codec: "vp9",
  width: 960,
  height: 540,
  fps: 30,
  bitrateKbps: 3000,
}

export const RemotePlayCodecs: ReadonlyArray<{ value: RemotePlayCodec; label: string; cost: string }> = [
  { value: "vp9", label: "VP9", cost: "The default: royalty-free, and a good picture for the host's CPU." },
  {
    value: "h264",
    label: "H.264",
    cost: "OpenH264. Decoded by the most hardware; its patent licence covers only Cisco's own binaries, which these are not.",
  },
  { value: "av1", label: "AV1", cost: "The smallest stream for its picture, at about twice VP9's CPU on the host." },
]

export const RemotePlaySizes: ReadonlyArray<{ width: number; height: number; cost: string }> = [
  { width: 960, height: 540, cost: "about 1.5 to 2 of the host's cores" },
  { width: 1280, height: 720, cost: "about 2 to 3 of the host's cores" },
]

export const RemotePlayBitrates: readonly number[] = [1500, 3000, 4000, 6000, 8000]

/** Settings from the page, as a fresh object: only the choices the panel offers */
export function checkRemotePlaySettings(value: unknown): RemotePlaySettings {
  if (typeof value !== "object" || value === null) throw new Error("Remote Play takes its settings as an object")
  const v = value as Record<string, unknown>
  const codec = RemotePlayCodecs.find((c) => c.value === v.codec)?.value
  if (!codec) throw new Error("The codec is VP9, H.264 or AV1")
  const size = RemotePlaySizes.find((s) => s.width === v.width && s.height === v.height)
  if (!size) throw new Error("The size is 960x540 or 1280x720")
  const { fps, bitrateKbps } = v
  if (typeof fps !== "number" || !Number.isInteger(fps) || fps < 1 || fps > 60) throw new Error("The frame rate is 1 to 60")
  if (typeof bitrateKbps !== "number" || !RemotePlayBitrates.includes(bitrateKbps)) {
    throw new Error("The bit rate is one of the offered ones")
  }
  return { codec, width: size.width, height: size.height, fps, bitrateKbps }
}

export function validateRemotePlayInfo(value: unknown): RemotePlayInfo {
  if (typeof value !== "object" || value === null) throw new Error("The remote play answer must be an object")
  const v = value as Record<string, unknown>
  if (typeof v.allowed !== "boolean" || typeof v.ok !== "boolean") {
    throw new Error("The remote play answer's allowed and ok must be booleans")
  }
  for (const key of ["gate", "reason", "status"]) {
    if (typeof v[key] !== "string") throw new Error(`The remote play answer's ${key} must be a string`)
  }
  for (const key of ["detail", "owner", "error", "codec", "renderer", "token", "note"]) {
    if (v[key] !== undefined && typeof v[key] !== "string") throw new Error(`The remote play answer's ${key} must be a string`)
  }
  for (const key of ["id", "width", "height", "fps", "bitrateKbps", "port"]) {
    if (v[key] !== undefined && typeof v[key] !== "number") throw new Error(`The remote play answer's ${key} must be a number`)
  }
  return value as RemotePlayInfo
}
