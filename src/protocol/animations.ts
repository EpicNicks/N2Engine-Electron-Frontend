// The clips of an Animator and their preview in the editor view (protocol 1.51.0: GetAnimations and PreviewAnimation). The
// preview is the host's: one for every client, only in the picture, never in the scene. The answer is checked here. No DOM.
import type { AnimationsInfo } from "./protocol.generated"

/** The protocol minor that added them */
export const AnimationsMinMinor = 51

export const AnimatorType = "Animator"

/** Whether a host speaking this protocol version has the commands (never throws) */
export function hostHasAnimations(protocolVersion: unknown): boolean {
  const match = typeof protocolVersion === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(protocolVersion) : null
  if (!match) return false
  const major = Number(match[1])
  return major > 1 || (major === 1 && Number(match[2]) >= AnimationsMinMinor)
}

/** GetAnimations' answer; throws when it is not one */
export function parseAnimations(value: unknown): AnimationsInfo {
  const info = value as Partial<AnimationsInfo> | null
  const isTime = (time: unknown): time is number => typeof time === "number" && Number.isFinite(time) && time >= 0
  if (typeof info !== "object" || info === null || !Array.isArray(info.clips) || typeof info.clip !== "string" || !isTime(info.time)) {
    throw new Error("The host's answer about an Animator has no valid clips")
  }
  const clips = info.clips.map((clip) => {
    if (typeof clip !== "object" || clip === null || typeof clip.name !== "string" || !isTime(clip.duration)) {
      throw new Error("A clip of an Animator must have a name and a duration")
    }
    return { name: clip.name, duration: clip.duration }
  })
  return { clips, clip: info.clip, time: info.time }
}

/** The moment `passed` seconds after `time` in a clip that goes round */
export function nextMoment(time: number, passed: number, duration: number): number {
  return duration > 0 ? (time + Math.max(passed, 0)) % duration : 0
}
