// Every object under a point of the editor view (protocol 1.47.0: PickEntities, answered by PickResults): nearest first,
// each object once at its nearest hit, ties of distance in hierarchy order, every graphic of a canvas topmost first. The
// viewport's click cycles through this list (ViewportController.click).
import type { PickHitInfo } from "./protocol.generated"

/** The protocol minor that added PickEntities */
export const PickAllMinMinor = 47

/** The most hits a host lists for one PickEntities */
export const MaxPickHits = 64

/** Whether a host speaking this protocol version has PickEntities (never throws) */
export function hostHasPickAll(protocolVersion: unknown): boolean {
  const match = typeof protocolVersion === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(protocolVersion) : null
  if (!match) return false
  const major = Number(match[1])
  return major > 1 || (major === 1 && Number(match[2]) >= PickAllMinMinor)
}

/** Throws unless maxHits is one a host takes: a whole number from 1 to MaxPickHits */
export function checkMaxHits(maxHits: unknown): asserts maxHits is number {
  if (typeof maxHits !== "number" || !Number.isInteger(maxHits) || maxHits < 1 || maxHits > MaxPickHits) {
    throw new Error(`maxHits must be a whole number from 1 to ${MaxPickHits}, not ${String(maxHits)}`)
  }
}

const isVec3 = (v: unknown): boolean =>
  typeof v === "object" && v !== null && ["x", "y", "z"].every((k) => typeof (v as Record<string, unknown>)[k] === "number")

/**
 * PickResults' hits, checked: an array of at most maxHits entries, each with a non-empty entityId, a numeric distance and
 * point and normal vectors. Throws on anything else (the payload is JSON from the host).
 */
export function parsePickHits(hits: unknown, maxHits: number): PickHitInfo[] {
  if (!Array.isArray(hits)) throw new Error("PickResults' hits is not an array")
  if (hits.length > maxHits) throw new Error(`PickResults listed ${hits.length} hits, more than the ${maxHits} asked for`)
  return hits.map((hit, i) => {
    const h = hit as Record<string, unknown>
    if (typeof hit !== "object" || hit === null || typeof h.entityId !== "string" || h.entityId === "") {
      throw new Error(`PickResults' hit ${i} has no entityId`)
    }
    if (typeof h.distance !== "number" || !isVec3(h.point) || !isVec3(h.normal)) {
      throw new Error(`PickResults' hit ${i} is malformed`)
    }
    return hit as PickHitInfo
  })
}
