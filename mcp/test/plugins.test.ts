// Native plugins and the bridge: --allow-plugins is the operator's command line option for the hosts a --launch bridge
// starts, and nothing else turns it on (no environment variable, no tool argument, not a connected host).
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { SpawnFunction } from "../../src/main/host-launcher"
import { CliError, Usage, parseArgs } from "../src/cli"
import { launchConnector } from "../src/host"
import { Scrubber } from "../src/scrub"
import { FakeHost, ProjectRoot } from "./fake-host"
import { textOf } from "./harness"
import { gameSpawner, installGame, startPlayHarness } from "./play-host"

const launch = ["--launch", "/proj", "--host-path", "/bin/host"]
const fingerprint = "ab".repeat(32)

describe("the command line", () => {
  const allowed = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const cli = parseArgs(args, env)
    assert.ok(cli.mode === "launch")
    return cli.mode === "launch" && cli.allowPlugins
  }

  test("off by default; --allow-plugins turns it on for --launch", () => {
    assert.equal(allowed(launch), false)
    assert.equal(allowed([...launch, "--allow-plugins"]), true)
    // No other option implies it
    assert.equal(allowed([...launch, "--allow-irreversible", "--allow-admin"]), false)
  })

  test("no environment variable turns it on, and it takes no value", () => {
    const env = { N2_ALLOW_PLUGINS: "1", ALLOW_PLUGINS: "true", N2ENGINE_ALLOW_PLUGINS: "1" }
    assert.equal(allowed(launch, env), false)
    assert.throws(() => parseArgs([...launch, "--allow-plugins=true"], {}), CliError)
    assert.throws(() => parseArgs([...launch, "--allow-plugins", "true"], {}), CliError)
  })

  test("refused for a host the bridge doesn't start", () => {
    for (const args of [
      ["--connect", "h:9", "--fingerprint", fingerprint, "--token-env", "T", "--allow-plugins"],
      ["--electron", "--allow-plugins"],
      ["--allow-plugins"],
    ]) {
      assert.throws(() => parseArgs(args, {}), (e) => e instanceof CliError && /--allow-plugins|give --launch/.test(e.message), args.join(" "))
    }
  })

  test("the help names it as the operator's decision", () => {
    assert.match(Usage, /--allow-plugins/)
    assert.match(Usage, /nothing an agent sends turns it on/)
  })
})

/** A child that prints a ready line for `host` */
function spawner(host: FakeHost) {
  const calls: Array<readonly string[]> = []
  const spawn: SpawnFunction = (_command, args) => {
    calls.push(args)
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 1,
      kill: () => true,
    })
    setImmediate(() => child.stdout.write(`N2EditorHost ready port=${host.port}\n`))
    return child as unknown as ChildProcess
  }
  return { calls, spawn }
}

describe("the hosts of a --launch bridge", () => {
  test("the edit host gets the flag only with the operator's option", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "n2-mcp-plugins-"))
    const host = await new FakeHost().start()
    try {
      for (const allowPlugins of [undefined, false, true]) {
        const { calls, spawn } = spawner(host)
        const connector = launchConnector({ hostPath: "host", projectPath: "proj", scrubber: new Scrubber(), spawn, tempRoot, allowPlugins })
        const { client } = await connector.connect()
        assert.equal(calls[0].includes("--allow-plugins"), allowPlugins === true, String(allowPlugins))
        client.close()
        connector.dispose()
      }
    } finally {
      await host.stop()
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test("a game gets no flag without the operator's option, whatever the agent adds to the call", async () => {
    const h = await startPlayHarness()
    // Refused or ignored: either way no game is started with the flag
    await h.call("n2_play_start", { allowPlugins: true, allow_plugins: true, args: ["--allow-plugins"] })
    await h.call("n2_play_stop")
    const started = await h.call("n2_play_start")
    assert.ok(!started.isError, textOf(started))
    assert.ok(h.spawned.length >= 1)
    for (const child of h.spawned) assert.ok(!child.args.includes("--allow-plugins"), child.args.join(" "))
    await h.close()
  })

  test("with the operator's option the game is started with the flag", async () => {
    const game = await new FakeHost().start()
    installGame(game)
    const { spawn, spawned } = gameSpawner(game)
    const h = await startPlayHarness({
      bridge: {
        play: {
          hostPath: "N2EditorHost",
          projectPath: ProjectRoot,
          spawn,
          allowPlugins: true,
          stopGraceMs: 50,
          requestTimeoutMs: 2000,
        },
      },
    })
    const started = await h.call("n2_play_start")
    assert.ok(!started.isError, textOf(started))
    assert.equal(spawned.length, 1)
    assert.ok(spawned[0].args.includes("--allow-plugins") && spawned[0].args.includes("--play"))
    await h.close()
    await game.stop()
  })

  test("no tool takes an argument about plugins", async () => {
    const h = await startPlayHarness()
    const { tools } = await h.client.listTools()
    assert.ok(tools.length > 10)
    for (const tool of tools) {
      const properties = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {})
      assert.ok(!properties.some((p) => /plugin/i.test(p)), tool.name)
    }
    await h.close()
  })
})
