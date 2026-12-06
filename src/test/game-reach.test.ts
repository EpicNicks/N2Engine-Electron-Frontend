// Reach the game (frontend #106): the choice kept for each remote, the way a served game is followed with it, and
// when Build and Run is refused for it.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { GameReachStore, MaxRememberedReaches, ReachingForward, reachKey, type ReachForward } from "../main/game-reach"
import {
  DirectServeChooseEditorReason,
  DirectServeReason,
  NoPortForwardReason,
  NoServeCapabilityReason,
  type GameReach,
  defaultGameReach,
  serveRefusal,
  validatePortInfo,
} from "../protocol/remote-build"
import type { GameForwardState } from "../shared/api"

const tempFile = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "n2-reach-")), "game-reach.json")

describe("GameReachStore", () => {
  test("remembers a choice per remote, and nothing for a missing or malformed file", () => {
    const file = tempFile()
    const store = new GameReachStore(file)
    assert.equal(store.get("ssh:dev@a:7777"), null)
    store.set("ssh:dev@a:7777", "editor")
    store.set("direct:b:7000", "ssh")
    assert.equal(new GameReachStore(file).get("ssh:dev@a:7777"), "editor")
    assert.equal(new GameReachStore(file).get("direct:b:7000"), "ssh")
    fs.writeFileSync(file, "[1,2]")
    assert.equal(store.get("ssh:dev@a:7777"), null)
    fs.writeFileSync(file, JSON.stringify({ "ssh:x": "carrier pigeon", "ssh:y": "editor" }))
    assert.equal(store.get("ssh:x"), null, "an unknown word is no choice")
    assert.equal(store.get("ssh:y"), "editor")
    assert.throws(() => store.set("ssh:z", "pigeon" as GameReach), /Separate connection or Through the editor/)
  })

  test("keeps the newest choices", () => {
    const store = new GameReachStore(tempFile())
    for (let i = 0; i < MaxRememberedReaches + 5; i++) store.set(`ssh:r${i}`, "editor")
    assert.equal(store.get("ssh:r0"), null)
    assert.equal(store.get(`ssh:r${MaxRememberedReaches + 4}`), "editor")
  })

  test("a remote is named by how it is connected and its name; a local host has none", () => {
    assert.equal(reachKey({ mode: "remote", direct: false, projectPath: "dev@a:7777" }), "ssh:dev@a:7777")
    assert.equal(reachKey({ mode: "remote", direct: true, projectPath: "a:7000" }), "direct:a:7000")
    assert.equal(reachKey({ mode: "local", projectPath: "C:/game" }), null)
    assert.equal(reachKey({ mode: "remote", projectPath: null }), null)
  })
})

class FakeWay implements ReachForward {
  state: GameForwardState = { status: "idle", url: null, message: null }
  followed: Array<number | null> = []
  stops = 0
  follow(port: number | null): void {
    this.followed.push(port)
    this.state = port === null ? { status: "idle", url: null, message: null } : { status: "open", url: `http://127.0.0.1:${port}/`, message: null }
  }
  reconnect(): GameForwardState {
    return this.state
  }
  address(): string {
    if (this.state.url === null) throw new Error("not reachable")
    return this.state.url
  }
  stop(): void {
    this.stops++
    this.state = { status: "idle", url: null, message: null }
  }
}

describe("ReachingForward", () => {
  test("follows the served port with the chosen way only, and moves the game when the choice changes", () => {
    const ssh = new FakeWay()
    const editor = new FakeWay()
    let reach: GameReach = "ssh"
    const forward = new ReachingForward({ ssh, editor }, () => reach)
    forward.follow(5000)
    assert.deepEqual(ssh.followed, [5000])
    assert.deepEqual(editor.followed, [])
    assert.equal(forward.address(), "http://127.0.0.1:5000/")
    forward.follow(5000)
    assert.deepEqual(ssh.followed, [5000], "the same port and way change nothing")

    reach = "editor"
    forward.reachChanged()
    assert.deepEqual(editor.followed, [5000])
    assert.equal(ssh.state.status, "idle", "the other way is stopped")
    assert.equal(forward.reachInUse, "editor")

    forward.follow(null)
    assert.equal(editor.state.status, "idle")
    reach = "ssh"
    forward.reachChanged()
    assert.deepEqual(ssh.followed, [5000], "nothing is served: nothing to move")
  })

  test("stop ends both ways", () => {
    const ssh = new FakeWay()
    const editor = new FakeWay()
    const forward = new ReachingForward({ ssh, editor }, () => "editor")
    forward.follow(1)
    forward.stop()
    assert.equal(ssh.stops > 0 && editor.stops > 0, true)
    assert.throws(() => forward.address())
  })
})

describe("Reach the game's rules", () => {
  test("a remote starts with Separate connection where there is ssh, else Through the editor when the host can", () => {
    assert.equal(defaultGameReach({ ssh: true, portForward: true }), "ssh")
    assert.equal(defaultGameReach({ ssh: false, portForward: true }), "editor")
    assert.equal(defaultGameReach({ ssh: false, portForward: false }), "ssh")
  })

  test("Build and Run is refused when the chosen way cannot work, with what to do", () => {
    assert.equal(serveRefusal({ buildServe: false, ssh: true, portForward: true, reach: "editor" }), NoServeCapabilityReason)
    assert.equal(serveRefusal({ buildServe: true, ssh: true, reach: "ssh" }), null)
    assert.equal(serveRefusal({ buildServe: true, ssh: false }), DirectServeReason)
    assert.equal(serveRefusal({ buildServe: true, ssh: false, portForward: true, reach: "ssh" }), DirectServeChooseEditorReason)
    assert.equal(serveRefusal({ buildServe: true, ssh: false, portForward: true, reach: "editor" }), null)
    assert.equal(serveRefusal({ buildServe: true, ssh: true, portForward: false, reach: "editor" }), NoPortForwardReason)
  })

  test("a Port answer is checked", () => {
    const ok = { allowed: true, gate: "open", reason: "", ok: true, stream: 3, ready: [3], streams: 1, closed: false }
    assert.equal(validatePortInfo(ok), ok)
    assert.throws(() => validatePortInfo({ ...ok, ok: "yes" }), /booleans/)
    assert.throws(() => validatePortInfo({ ...ok, ready: [0] }), /stream ids/)
    assert.throws(() => validatePortInfo({ ...ok, accepted: -1 }), /accepted/)
    assert.throws(() => validatePortInfo(null), /object/)
  })
})
