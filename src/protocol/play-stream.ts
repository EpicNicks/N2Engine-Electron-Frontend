// Remote Play's stream (frontend #105), the viewer's side of the engine's editor-server/PlayStream.hpp. Both ways:
// u32 length (little-endian, of what follows), u8 type, length - 1 bytes of body. No Node or DOM: the main process
// moves the packets and the page decodes what they hold.

export const PlayStreamPacket = {
  Config: 0x01,
  Video: 0x02,
  Audio: 0x03,
  Hello: 0x10,
  Input: 0x11,
  KeyframeRequest: 0x12,
} as const

/** The largest packet accepted from the host: far above a keyframe at the highest bit rate */
export const MaxPlayStreamPacket = 8 * 1024 * 1024
/** The most the host reads from a viewer in one packet (type and body) */
export const MaxPlayStreamInput = 64 * 1024

export interface PlayStreamAudioConfig {
  sampleRate: number
  channels: number
}

/** The Config packet: what the Video and Audio packets hold */
export interface PlayStreamConfig {
  codec: string
  width: number
  height: number
  fps: number
  bitrateKbps: number
  renderer: string
  audio: PlayStreamAudioConfig | null
}

export interface PlayStreamVideo {
  keyframe: boolean
  /** Microseconds, from the host's clock */
  timestamp: number
  data: Uint8Array
}

export interface PlayStreamAudio {
  timestamp: number
  data: Uint8Array
}

export function encodePlayStreamPacket(type: number, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  const packet = new Uint8Array(5 + body.length)
  new DataView(packet.buffer).setUint32(0, body.length + 1, true)
  packet[4] = type
  packet.set(body, 5)
  return packet
}

/** Cuts the host's bytes into packets, however they arrive */
export class PlayStreamParser {
  private chunks: Uint8Array[] = []
  private length = 0

  /** The packets completed by these bytes. Throws on a length no packet has, after which the stream is of no use. */
  push(bytes: Uint8Array): Array<{ type: number; body: Uint8Array }> {
    this.chunks.push(bytes)
    this.length += bytes.length
    const packets: Array<{ type: number; body: Uint8Array }> = []
    while (this.length >= 4) {
      const header = this.peek(4)
      const size = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, true)
      if (size < 1 || size > MaxPlayStreamPacket) throw new Error(`The stream sent a packet of ${size} bytes`)
      if (this.length < 4 + size) break
      const packet = this.take(4 + size)
      packets.push({ type: packet[4], body: packet.slice(5) })
    }
    return packets
  }

  /** The first count bytes as one array (the chunks are joined only as far as needed) */
  private peek(count: number): Uint8Array {
    while (this.chunks[0].length < count) {
      const [first, second] = this.chunks
      const joined = new Uint8Array(first.length + second.length)
      joined.set(first)
      joined.set(second, first.length)
      this.chunks.splice(0, 2, joined)
    }
    return this.chunks[0].subarray(0, count)
  }

  private take(count: number): Uint8Array {
    const out = new Uint8Array(count)
    let filled = 0
    while (filled < count) {
      const chunk = this.chunks[0]
      const part = chunk.subarray(0, count - filled)
      out.set(part, filled)
      filled += part.length
      if (part.length === chunk.length) this.chunks.shift()
      else this.chunks[0] = chunk.subarray(part.length)
    }
    this.length -= count
    return out
  }
}

const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max

export function parsePlayStreamConfig(body: Uint8Array): PlayStreamConfig {
  const v = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown> | null
  if (typeof v !== "object" || v === null) throw new Error("The stream's config is not an object")
  if (v.version !== 1) throw new Error(`The stream speaks version ${String(v.version)}; this editor reads version 1`)
  const { codec, width, height, fps, bitrateKbps, renderer } = v
  if (codec !== "vp9" && codec !== "h264" && codec !== "av1") throw new Error(`Unknown video codec ${String(codec)}`)
  if (!isWhole(width, 1, 8192) || !isWhole(height, 1, 8192)) throw new Error("The stream's size is not valid")
  if (!isWhole(fps, 1, 240) || !isWhole(bitrateKbps, 1, 1_000_000)) throw new Error("The stream's rates are not valid")
  let audio: PlayStreamAudioConfig | null = null
  if (v.audio !== null && v.audio !== undefined) {
    const a = v.audio as Record<string, unknown>
    if (a.codec !== "opus" || !isWhole(a.sampleRate, 8000, 192000) || !isWhole(a.channels, 1, 8)) {
      throw new Error("The stream's audio format is not valid")
    }
    audio = { sampleRate: a.sampleRate, channels: a.channels }
  }
  return { codec, width, height, fps, bitrateKbps, renderer: typeof renderer === "string" ? renderer : "", audio }
}

const timestampAt = (body: Uint8Array, offset: number): number =>
  Number(new DataView(body.buffer, body.byteOffset + offset, 8).getBigUint64(0, true))

export function parsePlayStreamVideo(body: Uint8Array): PlayStreamVideo {
  if (body.length < 10) throw new Error("The stream sent an empty video packet")
  return { keyframe: (body[0] & 1) !== 0, timestamp: timestampAt(body, 1), data: body.subarray(9) }
}

export function parsePlayStreamAudio(body: Uint8Array): PlayStreamAudio {
  if (body.length < 9) throw new Error("The stream sent an empty audio packet")
  return { timestamp: timestampAt(body, 0), data: body.subarray(8) }
}

/** The "avc1.PPCCLL" of an H.264 keyframe in Annex B form, from its sequence parameter set; null when it has none */
export function h264CodecString(data: Uint8Array): string | null {
  for (let i = 0; i + 6 < data.length; i++) {
    // A start code, then a NAL unit of type 7 (SPS): profile, constraints and level are its next three bytes
    if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1 || (data[i + 3] & 0x1f) !== 7) continue
    const hex = (b: number): string => b.toString(16).padStart(2, "0")
    return `avc1.${hex(data[i + 4])}${hex(data[i + 5])}${hex(data[i + 6])}`
  }
  return null
}

/** What WebCodecs' VideoDecoder is configured with; null for H.264 until a keyframe says its profile */
export function videoCodecString(config: PlayStreamConfig, keyframe: Uint8Array): string | null {
  if (config.codec === "h264") return h264CodecString(keyframe)
  if (config.codec === "vp9") return "vp09.00.10.08"
  // AV1 level 3.0 holds 960x540; larger pictures need 3.1
  return config.width * config.height <= 665856 ? "av01.0.04M.08" : "av01.0.05M.08"
}
