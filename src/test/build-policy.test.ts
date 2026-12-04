import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { BuildPolicy } from "../main/build-policy"
import type { BuildPolicyState } from "../shared/api"

describe("the owner's build policy", () => {
  test("by default an agent's build is asked about", () => {
    assert.equal(new BuildPolicy().decide(), "ask")
  })

  test("admins may build turns the question off; revoking stands over it; restoring brings it back", () => {
    const p = new BuildPolicy()
    p.apply({ adminsMayBuild: true })
    assert.equal(p.decide(), "allow")
    p.revoke()
    assert.equal(p.decide(), "refuse")
    p.apply({ revoked: false })
    assert.equal(p.decide(), "allow")
  })

  test("turning the setting on is the owner restoring what was revoked; turning it off asks again", () => {
    const p = new BuildPolicy()
    p.revoke()
    p.apply({ adminsMayBuild: true })
    assert.deepEqual(p.state, { adminsMayBuild: true, revoked: false })
    p.apply({ adminsMayBuild: false })
    assert.equal(p.decide(), "ask")
  })

  test("a revocation lasts until the editor's connection to the host ends", () => {
    const p = new BuildPolicy()
    p.revoke()
    assert.equal(p.decide(), "refuse")
    p.endSession()
    assert.equal(p.decide(), "ask")
  })

  test("the page cannot revoke, and bad values are refused", () => {
    const p = new BuildPolicy()
    assert.throws(() => p.apply({ revoked: true as unknown as false }))
    assert.throws(() => p.apply({ adminsMayBuild: "yes" as unknown as boolean }))
    assert.equal(p.decide(), "ask")
  })

  test("the setting is kept between sessions; a revocation is not", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n2policy-"))
    try {
      const file = path.join(dir, "sub", "build-policy.json")
      const a = new BuildPolicy(file)
      a.apply({ adminsMayBuild: true })
      a.revoke()
      const b = new BuildPolicy(file)
      assert.deepEqual(b.state, { adminsMayBuild: true, revoked: false })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a damaged file means asking each time, and says so", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n2policy-"))
    try {
      const file = path.join(dir, "build-policy.json")
      fs.writeFileSync(file, "{nope")
      const logs: string[] = []
      assert.equal(new BuildPolicy(file, (m) => logs.push(m)).decide(), "ask")
      assert.equal(logs.length, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("listeners hear real changes only", () => {
    const p = new BuildPolicy()
    const seen: BuildPolicyState[] = []
    p.onChange((s) => seen.push(s))
    p.apply({ adminsMayBuild: false })
    p.revoke()
    p.revoke()
    p.endSession()
    assert.deepEqual(seen, [
      { adminsMayBuild: false, revoked: true },
      { adminsMayBuild: false, revoked: false },
    ])
  })
})
