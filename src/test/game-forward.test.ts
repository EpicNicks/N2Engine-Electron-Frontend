// Reaching a web game the remote host serves (protocol 1.42.0, frontend #105/#106): GameForward keeps one ssh forward
// to the port the host reported, and no ssh outlives what it was for. Its ssh is a scripted fake, and for the orphan
// cases the real SshTunnel.open over a fake spawned process.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { EventEmitter } from "events"
import { PassThrough } from "stream"
import type { ChildProcess } from "child_process"
import { GameForward, NoSshReason, type ForwardHandle } from "../main/game-forward"
import { SshTunnel, type RemoteSettings, type SpawnFunction, type TunnelOptions } from "../main/ssh-tunnel"
import type { HostExit } from "../main/host-launcher"
import type { GameForwardState } from "../shared/api"

const remote: RemoteSettings = { target: "dev@cloud.example.com", hostPort: 7777, sshPort: 2222 }
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** A forward the test opens, fails or ends */
class FakeForward implements ForwardHandle {
  exit: HostExit | null = null
  killed = 0
  lastOutput = ""
  private listeners: Array<(exit: HostExit) => void> = []
  constructor(readonly localPort: number) {}
  onExit(listener: (exit: HostExit) => void): void {
    if (this.exit) listener(this.exit)
    else this.listeners.push(listener)
  }
  kill(): void {
    this.killed++
    this.end({ code: null, signal: "SIGTERM" })
  }
  end(exit: HostExit, output = ""): void {
    if (this.exit) return
    this.lastOutput = output
    this.exit = exit
    this.listeners.splice(0).forEach((l) => l(exit))
  }
}

interface Opening {
  options: TunnelOptions
  resolve(handle: FakeForward): void
  reject(error: Error): void
  /** What onSpawned was given: the kill of the ssh being opened */
  spawnedKilled: number
}

function setup(ssh: RemoteSettings | null = remote) {
  const states: GameForwardState[] = []
  const openings: Opening[] = []
  let current: RemoteSettings | null = ssh
  const forward = new GameForward({
    remote: () => current,
    publish: (s) => states.push(s),
    open: (options) =>
      new Promise<ForwardHandle>((resolve, reject) => {
        const opening: Opening = { options, resolve, reject, spawnedKilled: 0 }
        openings.push(opening)
        options.onSpawned?.(() => opening.spawnedKilled++)
      }),
  })
  return { forward, states, openings, setRemote: (r: RemoteSettings | null) => (current = r), statuses: () => states.map((s) => s.status) }
}

describe("GameForward", () => {
  test("a port the host reports is forwarded with the editor's own ssh settings, and the address is this machine's", async () => {
    const t = setup()
    t.forward.follow(41234)
    assert.equal(t.openings.length, 1)
    assert.equal(t.openings[0].options.remotePort, 41234)
    assert.deepEqual(t.openings[0].options.settings, remote)
    assert.equal(t.forward.state.status, "connecting")
    assert.throws(() => t.forward.address(), /not reachable/)
    t.openings[0].resolve(new FakeForward(50123))
    await settle()
    assert.deepEqual(t.forward.state, { status: "open", url: "http://127.0.0.1:50123/", message: null })
    assert.equal(t.forward.address(), "http://127.0.0.1:50123/")
    assert.deepEqual(t.statuses(), ["connecting", "open"])
  })

  test("the same port again changes nothing; one forward at a time", async () => {
    const t = setup()
    t.forward.follow(41234)
    t.forward.follow(41234)
    assert.equal(t.openings.length, 1)
  })

  test("the host no longer serving ends the forward", async () => {
    const t = setup()
    t.forward.follow(41234)
    const handle = new FakeForward(50123)
    t.openings[0].resolve(handle)
    await settle()
    t.forward.follow(null)
    assert.equal(handle.killed, 1)
    assert.deepEqual(t.forward.state, { status: "idle", url: null, message: null })
    assert.deepEqual(t.statuses(), ["connecting", "open", "idle"], "the kill is expected: not reported as lost")
  })

  test("another port replaces the forward: the old ssh is killed before the new one opens", async () => {
    const t = setup()
    t.forward.follow(41234)
    const first = new FakeForward(50123)
    t.openings[0].resolve(first)
    await settle()
    t.forward.follow(41300)
    assert.equal(first.killed, 1)
    assert.equal(t.openings.length, 2)
    assert.equal(t.openings[1].options.remotePort, 41300)
  })

  test("Stop while ssh is still connecting kills it, and an ssh that connects after that is killed too (no orphan)", async () => {
    const t = setup()
    t.forward.follow(41234)
    t.forward.stop()
    assert.equal(t.openings[0].spawnedKilled, 1, "the ssh being opened is killed at once")
    const late = new FakeForward(50123)
    t.openings[0].resolve(late)
    await settle()
    assert.equal(late.killed, 1, "the forward that came up afterwards is nobody's")
    assert.equal(t.forward.state.status, "idle")
  })

  test("a failure to open is said, and a stale one is not", async () => {
    const t = setup()
    t.forward.follow(41234)
    t.openings[0].reject(new Error("ssh exited with code 255 before the tunnel was up:\nchannel_setup_fwd_listener: cannot listen"))
    await settle()
    assert.equal(t.forward.state.status, "lost")
    assert.match(t.forward.state.message ?? "", /cannot listen/)

    const u = setup()
    u.forward.follow(41234)
    u.forward.follow(null)
    u.openings[0].reject(new Error("Cancelled"))
    await settle()
    assert.equal(u.forward.state.status, "idle")
  })

  test("a forward that dies on its own is lost, with ssh's words, until Reconnect", async () => {
    const t = setup()
    t.forward.follow(41234)
    const handle = new FakeForward(50123)
    t.openings[0].resolve(handle)
    await settle()
    handle.end({ code: 255, signal: null }, ":\nConnection to cloud.example.com closed by remote host.")
    assert.equal(t.forward.state.status, "lost")
    assert.match(t.forward.state.message ?? "", /closed by remote host/)
    t.forward.follow(41234)
    assert.equal(t.openings.length, 1, "the same port does not reopen it by itself")
    t.forward.reconnect()
    assert.equal(t.openings.length, 2)
    assert.equal(t.openings[1].options.remotePort, 41234)
    t.openings[1].resolve(new FakeForward(50200))
    await settle()
    assert.equal(t.forward.address(), "http://127.0.0.1:50200/")
  })

  test("Reconnect with nothing served is refused, and with an open forward changes nothing", async () => {
    const t = setup()
    assert.throws(() => t.forward.reconnect(), /No game/)
    t.forward.follow(41234)
    t.openings[0].resolve(new FakeForward(50123))
    await settle()
    t.forward.reconnect()
    assert.equal(t.openings.length, 1)
  })

  test("an editor not connected through ssh opens nothing and says why", () => {
    const t = setup(null)
    t.forward.follow(41234)
    assert.equal(t.openings.length, 0)
    assert.deepEqual(t.forward.state, { status: "lost", url: null, message: NoSshReason })
  })
})

describe("GameForward over SshTunnel.open (a fake ssh process)", () => {
  class FakeSsh extends EventEmitter {
    stdout = null
    stdin = null
    stderr = new PassThrough()
    pid = 4242
    killed = 0
    private closed = false
    kill(): boolean {
      this.killed++
      setImmediate(() => this.exit(null, "SIGTERM"))
      return true
    }
    exit(code: number | null, signal: NodeJS.Signals | null = null): void {
      if (this.closed) return
      this.closed = true
      this.stderr.end()
      this.emit("exit", code, signal)
      setImmediate(() => this.emit("close", code, signal))
    }
  }

  function real(signal?: AbortSignal) {
    const children: Array<{ args: readonly string[]; child: FakeSsh }> = []
    const spawn: SpawnFunction = (_command, args) => {
      const child = new FakeSsh()
      children.push({ args, child })
      return child as unknown as ChildProcess
    }
    const forward = new GameForward({
      remote: () => remote,
      publish: () => undefined,
      signal,
      open: (options) => SshTunnel.open({ ...options, spawn, sshPath: "ssh", env: {}, pickPort: async () => 50123 }),
    })
    return { forward, children }
  }

  test("ssh forwards the host's port, with the editor's ssh port, and is killed when the game stops", async () => {
    const t = real()
    t.forward.follow(41234)
    await settle()
    const [{ args, child }] = t.children
    assert.equal(args[args.indexOf("-L") + 1], "127.0.0.1:50123:127.0.0.1:41234")
    assert.equal(args[args.indexOf("-p") + 1], "2222")
    child.stderr.write("debug1: Local forwarding listening on 127.0.0.1 port 50123.\ndebug1: Entering interactive session.\n")
    await settle()
    assert.equal(t.forward.address(), "http://127.0.0.1:50123/")
    t.forward.follow(null)
    assert.equal(child.killed, 1)
  })

  test("a stop while ssh is still authenticating kills the spawned ssh (no orphan)", async () => {
    const t = real()
    t.forward.follow(41234)
    await settle()
    t.forward.stop()
    assert.equal(t.children[0].child.killed, 1)
    await settle()
    assert.equal(t.forward.state.status, "idle")
  })

  test("quitting (the abort signal) kills an ssh still opening", async () => {
    const quit = new AbortController()
    const t = real(quit.signal)
    t.forward.follow(41234)
    await settle()
    quit.abort()
    t.forward.stop()
    await settle()
    assert.equal(t.children[0].child.killed >= 1, true)
  })

  test("ssh dying while the game is open is reported as lost", async () => {
    const t = real()
    t.forward.follow(41234)
    await settle()
    const { child } = t.children[0]
    child.stderr.write("debug1: Local forwarding listening on 127.0.0.1 port 50123.\ndebug1: Entering interactive session.\n")
    await settle()
    child.stderr.write("Connection to cloud.example.com closed by remote host.\n")
    child.exit(255)
    await settle()
    assert.equal(t.forward.state.status, "lost")
    assert.match(t.forward.state.message ?? "", /255[\s\S]*closed by remote host/)
  })
})
