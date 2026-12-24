// The answer of GetAnimations (protocol 1.51.0): what is taken and what is refused
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { hostHasAnimations, nextMoment, parseAnimations } from "../protocol/animations"

describe("GetAnimations' answer", () => {
  test("clips with their lengths, and the preview", () => {
    const info = { clips: [{ name: "Walk", duration: 1.5 }, { name: "Pose", duration: 0 }], clip: "Walk", time: 0.5 }
    assert.deepEqual(parseAnimations(info), info)
    assert.deepEqual(parseAnimations({ clips: [], clip: "", time: 0 }).clips, [])
  })

  test("anything else is refused", () => {
    const wrong: unknown[] = [
      null,
      [],
      { clips: {}, clip: "", time: 0 },
      { clips: [], time: 0 },
      { clips: [], clip: "", time: -1 },
      { clips: [null], clip: "", time: 0 },
      { clips: [{ name: "Walk" }], clip: "", time: 0 },
      { clips: [{ name: "Walk", duration: Infinity }], clip: "", time: 0 },
      { clips: [{ name: 3, duration: 1 }], clip: "", time: 0 },
    ]
    for (const value of wrong) assert.throws(() => parseAnimations(value), Error, JSON.stringify(value))
  })

  test("a host has it from 1.51.0 on", () => {
    for (const version of ["1.51.0", "1.60.2", "2.0.0"]) assert.equal(hostHasAnimations(version), true, version)
    for (const version of ["1.50.9", "0.99.0", "1.51", undefined]) assert.equal(hostHasAnimations(version), false, String(version))
  })

  test("a playing preview goes round", () => {
    assert.equal(nextMoment(0.5, 0.25, 2), 0.75)
    assert.equal(nextMoment(1.75, 0.5, 2), 0.25)
    assert.equal(nextMoment(0.5, -1, 2), 0.5)
    assert.equal(nextMoment(0, 1, 0), 0)
  })
})
