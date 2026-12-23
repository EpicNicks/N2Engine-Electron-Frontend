// The answer of GetDecisions (protocol 1.50.0): what is taken and what is refused
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { hostHasDecisions, nodeDepths, parseDecisions } from "../protocol/decisions"

const tree = {
  kind: "behaviourTree",
  nodes: [
    { type: "selector", parent: 0, status: "running" },
    { type: "sequence", parent: 1, status: "failure" },
    { type: "check", name: "SeesPlayer", parent: 2, status: "failure" },
    { type: "run", name: "Wander", parent: 1, status: "running" },
  ],
}

describe("GetDecisions", () => {
  test("a machine with a tree inside is taken as it is", () => {
    const all = [
      {
        kind: "stateMachine",
        field: "mind",
        state: "work",
        seconds: 2.5,
        states: [
          { name: "rest", active: false, go: ["work"], ends: "success" },
          { name: "work", active: true, inner: tree },
        ],
      },
    ]
    assert.deepEqual(parseDecisions(structuredClone(all)), all)
    assert.deepEqual(parseDecisions([]), [])
  })

  test("a node is as deep as the one it is under, and one", () => {
    const [one] = parseDecisions([tree])
    assert.deepEqual(nodeDepths(one.nodes!), [0, 1, 2, 1])
  })

  test("what is no decision is refused", () => {
    const wrong: unknown[] = [
      null,
      {},
      [5],
      [{ kind: "tree", nodes: [] }],
      [{ kind: "stateMachine" }],
      [{ kind: "stateMachine", state: 5, states: [] }],
      [{ kind: "stateMachine", states: [{ name: "a" }] }],
      [{ kind: "stateMachine", states: [{ name: "a", active: true, go: [1] }] }],
      [{ kind: "stateMachine", states: [{ name: "a", active: true, inner: {} }] }],
      [{ kind: "behaviourTree", nodes: [{ type: "run", parent: 1, status: "idle" }] }],
      [{ kind: "behaviourTree", nodes: [tree.nodes[0], { type: "run", parent: 2, status: "idle" }] }],
      [{ kind: "behaviourTree", nodes: [tree.nodes[0], { type: "run", parent: 0, status: "idle" }] }],
      [{ kind: "behaviourTree", nodes: [{ type: "run", parent: 0 }] }],
    ]
    for (const value of wrong) assert.throws(() => parseDecisions(value), JSON.stringify(value))
    let deep: Record<string, unknown> = { kind: "stateMachine", states: [] }
    for (let i = 0; i < 50; i++) deep = { kind: "stateMachine", states: [{ name: "a", active: true, inner: deep }] }
    assert.throws(() => parseDecisions([deep]), /too deep/)
  })

  test("a host has it from 1.50.0 on", () => {
    for (const version of ["1.50.0", "1.51.2", "2.0.0"]) assert.equal(hostHasDecisions(version), true, version)
    for (const version of ["1.49.9", "0.90.0", "", undefined, 5]) assert.equal(hostHasDecisions(version), false, String(version))
  })
})
