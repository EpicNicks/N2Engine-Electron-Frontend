// What a running script decides with (protocol 1.50.0, EpicNicks/N2Engine#563: GetDecisions): its StateMachines and
// BehaviourTrees, with the shape of each definition and what runs in it now. The host's answer is checked here. No DOM.
import type { DecisionInfo, DecisionNode, DecisionState } from "./protocol.generated"

/** The protocol minor that added the command */
export const DecisionsMinMinor = 50

export type NodeStatus = "running" | "success" | "failure" | "idle"

/** A host refuses definitions that are deeper than this */
const MaxDepth = 40

/** Whether a host speaking this protocol version has the command (never throws) */
export function hostHasDecisions(protocolVersion: unknown): boolean {
  const match = typeof protocolVersion === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(protocolVersion) : null
  if (!match) return false
  const major = Number(match[1])
  return major > 1 || (major === 1 && Number(match[2]) >= DecisionsMinMinor)
}

type JsonObject = Record<string, unknown>
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)
const isMaybe = (v: unknown, type: "string" | "number"): boolean => v === undefined || typeof v === type

function parseNode(value: unknown, index: number): DecisionNode {
  if (!isObject(value) || typeof value.type !== "string" || typeof value.status !== "string" || !isMaybe(value.name, "string")) {
    throw new Error(`Node ${index + 1} of a behaviour tree must have a type and a status`)
  }
  // A node comes after the one it is under
  const parent = value.parent
  if (typeof parent !== "number" || !Number.isInteger(parent) || parent < 0 || parent > index || (parent === 0) !== (index === 0)) {
    throw new Error(`Node ${index + 1} of a behaviour tree is under no node before it`)
  }
  return value as unknown as DecisionNode
}

function parseState(value: unknown, depth: number): DecisionState {
  if (!isObject(value) || typeof value.name !== "string" || typeof value.active !== "boolean" || !isMaybe(value.ends, "string")) {
    throw new Error("A state must have a name and say whether it is active")
  }
  if (value.go !== undefined && !(Array.isArray(value.go) && value.go.every((to) => typeof to === "string"))) {
    throw new Error(`State ${value.name}: go must be names`)
  }
  if (value.inner !== undefined) parseOne(value.inner, depth + 1)
  return value as unknown as DecisionState
}

function parseOne(value: unknown, depth: number): DecisionInfo {
  if (depth > MaxDepth) throw new Error("The decisions are nested too deep")
  if (!isObject(value) || !isMaybe(value.field, "string") || !isMaybe(value.state, "string") || !isMaybe(value.seconds, "number")) {
    throw new Error("A script's decisions must be state machines and behaviour trees")
  }
  if (value.kind === "stateMachine" && Array.isArray(value.states)) value.states.forEach((state) => parseState(state, depth))
  else if (value.kind === "behaviourTree" && Array.isArray(value.nodes)) value.nodes.forEach(parseNode)
  else throw new Error("A script's decisions must be state machines and behaviour trees")
  return value as unknown as DecisionInfo
}

/** GetDecisions' answer, or an Error naming what is wrong */
export function parseDecisions(value: unknown): DecisionInfo[] {
  if (!Array.isArray(value)) throw new Error("A script's decisions must be a list")
  return value.map((one) => parseOne(one, 1))
}

/** How deep each node of a tree is: 0 for the first */
export function nodeDepths(nodes: readonly DecisionNode[]): number[] {
  const depths: number[] = []
  for (const node of nodes) depths.push(node.parent === 0 ? 0 : depths[node.parent - 1] + 1)
  return depths
}
