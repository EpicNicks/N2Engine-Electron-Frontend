// The Build Settings panel (build targets stage 3) over a fake n2build and host: the target list with doctor marks and
// fixes, editing and applying settings, Build with its progress and log, Cancel, a failed build's log kept, a viewer, and
// a remote host (no Build button, and why).
import "./setup"
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { cleanup, act, render, screen, within } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals"
import { BuildSettingsView } from "../renderer/build-settings-panel"
import { BuildSettingsModel } from "../renderer/build-settings-state"
import { PrefsStore, type KeyValueStore } from "../renderer/prefs"
import { ContextMenu, showContextMenu } from "../renderer/ui"
import type { ProjectInfoResponse } from "../protocol/protocol.generated"
import type { BuildApi, BuildRequest, BuildState, BuildTargetList, BuildUpdate, DoctorReport, GameForwardState, JsonObject } from "../shared/api"
import { InitialBuildState, InitialGameForwardState } from "../shared/api"
import type { HostRole } from "../renderer/store"
import type { GameReach } from "../protocol/remote-build"

const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function info(targets: JsonObject): ProjectInfoResponse {
  const project = { formatVersion: 1, name: "Tri", projectId: "id", engineVersion: "", startupScene: "", scenes: [], settings: {}, build: { targets } }
  return { rootPath: "/p", userDataPath: "/u", project: project as unknown as ProjectInfoResponse["project"] }
}

const webDoctor: DoctorReport = {
  target: "web",
  displayName: "Web",
  ok: false,
  checks: [
    { id: "cmake", title: "CMake", required: true, ok: true, version: "3.30.1", detail: "", fix: null },
    { id: "emsdk", title: "Emscripten SDK", required: true, ok: false, version: null, detail: "emsdk was not found", fix: "git clone https://github.com/emscripten-core/emsdk" },
  ],
}

function harness(options: { role?: HostRole; remote?: boolean; remoteBuilds?: boolean; remoteServe?: boolean; remoteDirect?: boolean; remotePortForward?: boolean; startRefusal?: string; list?: BuildTargetList; targets?: JsonObject; stored?: Map<string, string>; images?: string[]; iconSupported?: boolean; fontAtlasesSupported?: boolean; settingsRefusal?: string } = {}) {
  const stored = options.stored ?? new Map<string, string>()
  const storage: KeyValueStore = {
    get: (key) => stored.get(key) ?? null,
    set: (key, value) => void stored.set(key, value),
    remove: (key) => void stored.delete(key),
  }
  let project = info(options.targets ?? { windows: { displayName: "Tri" } })
  const patches: JsonObject[] = []
  const starts: BuildRequest[] = []
  const settingsPatches: JsonObject[] = []
  let cancels = 0
  let listener: ((u: BuildUpdate) => void) | null = null
  let gameListener: ((s: GameForwardState) => void) | null = null
  const gameCalls: string[] = []
  let reach: GameReach | null = null
  const reaches: GameReach[] = []
  const build: Pick<
    BuildApi,
    "state" | "onUpdate" | "list" | "doctor" | "start" | "cancel" | "game" | "onGame" | "openGame" | "copyGameAddress" | "reconnectGame" | "gameReach" | "setGameReach"
  > = {
    // As the main process: the remembered choice, else the one the remote starts with
    gameReach: async () => reach ?? (options.remoteDirect && options.remotePortForward ? "editor" : "ssh"),
    setGameReach: async (chosen) => {
      reaches.push(chosen)
      reach = chosen
      return chosen
    },
    game: async () => InitialGameForwardState,
    onGame: (l) => (gameListener = l),
    openGame: async () => void gameCalls.push("open"),
    copyGameAddress: async () => void gameCalls.push("copy"),
    reconnectGame: async () => {
      gameCalls.push("reconnect")
      return { status: "connecting", url: null, message: null }
    },
    state: () => InitialBuildState,
    onUpdate: (l) => (listener = l),
    list: async () =>
      options.list ?? {
      location: { path: "/eng/tools/n2build/n2build.mjs", source: "host", problem: null },
      targets: [
        { name: "web", displayName: "Web", hostSystems: ["win32"], buildableHere: true, source: "targets/" },
        { name: "windows", displayName: "Windows", hostSystems: ["win32"], buildableHere: true, source: "targets/" },
      ],
      },
    doctor: async (target) => (target === "web" ? webDoctor : { target, displayName: target, ok: true, checks: [] }),
    start: async (request) => {
      if (options.startRefusal) throw new Error(options.startRefusal)
      starts.push(request)
      return { ...InitialBuildState, status: "running", id: starts.length, request }
    },
    cancel: async () => {
      cancels++
      return { ...InitialBuildState, status: "running", id: starts.length }
    },
  }
  const model = new BuildSettingsModel({
    build,
    getProjectInfo: async () => project,
    setBuildTargets: async (patch) => {
      patches.push(patch)
      const name = Object.keys(patch)[0]
      const current = ((project.project as unknown as { build: { targets: JsonObject } }).build.targets[name] ?? {}) as JsonObject
      project = info({ ...(project.project as unknown as { build: { targets: JsonObject } }).build.targets, [name]: { ...current, ...(patch[name] as JsonObject) } })
      return project
    },
    setBuildSettings: async (patch) => {
      if (options.settingsRefusal) throw new Error(options.settingsRefusal)
      settingsPatches.push(patch)
      const next = info((project.project as unknown as { build: { targets: JsonObject } }).build.targets)
      const build = (next.project as unknown as { build: JsonObject }).build
      if (typeof patch.icon === "string") build.icon = patch.icon
      if (typeof patch.fontAtlases === "boolean") build.fontAtlases = patch.fontAtlases
      project = next
      return project
    },
    connected: signal(true),
    readOnlyReason: signal<string | null>(null),
    role: signal<HostRole | null>(options.role ?? "admin"),
    projectChangeCount: signal(0),
    remote: signal(options.remote ?? false),
    remoteBuilds: signal(options.remoteBuilds ?? false),
    remoteServe: signal(options.remoteServe ?? false),
    remoteDirect: signal(options.remoteDirect ?? false),
    remotePortForward: signal(options.remotePortForward ?? false),
    supported: signal(true),
    iconSupported: signal(options.iconSupported ?? true),
    fontAtlasesSupported: signal(options.fontAtlasesSupported ?? true),
    prefs: new PrefsStore(storage).user,
    ...(options.images
      ? { listImages: async () => options.images!.map((path) => ({ uuid: path, path, type: "Texture", size: 1, modified: 1 })) }
      : {}),
  })
  const push = (state: Partial<BuildState>, events: BuildUpdate["events"] = []) =>
    act(() => listener?.({ state: { ...InitialBuildState, ...state }, events }))
  const pushGame = (state: GameForwardState) => act(() => gameListener?.(state))
  return { model, patches, settingsPatches, starts, stored, cancels: () => cancels, push, pushGame, gameCalls, reaches }
}

async function show(model: BuildSettingsModel) {
  showContextMenu(0, 0, []) // no menu left open by the test before
  render(
    <>
      <BuildSettingsView model={model} />
      <ContextMenu />
    </>
  )
  await act(async () => {
    await turn()
    await turn()
  })
}

describe("the Build Settings panel", () => {
  test("lists the targets and shows the selected one's doctor report with the fix", async () => {
    const h = harness()
    await show(h.model)
    const list = within(screen.getByRole("navigation", { name: "Build targets" }))
    assert.ok(list.getByRole("button", { name: /Web/ }))
    assert.ok(list.getByRole("button", { name: /Windows/ }))
    assert.ok(await screen.findByText("Not ready to build"))
    assert.ok(screen.getByText(/Fix: git clone https:\/\/github\.com\/emscripten-core\/emsdk/))
    assert.ok(screen.getByText("emsdk was not found"))
  })

  test("edits a target's settings and applies the minimal patch", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    const name = screen.getByLabelText("Name on this platform") as HTMLInputElement
    assert.equal(name.value, "Tri")
    await user.clear(name)
    await user.type(name, "Triangle-Like")
    await user.selectOptions(screen.getByLabelText("3D physics"), "jolt")
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Apply" }))
      await turn()
    })
    assert.deepEqual(h.patches, [{ windows: { displayName: "Triangle-Like", modules: { physics3d: "jolt" } } }])
  })

  test("the icon is picked from the project's pictures, and a saved path that is gone stays shown", async () => {
    const h = harness({ targets: { windows: { icon: "res://old.png" } }, images: ["res://art/icon.png"] })
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    const picker = screen.getByLabelText("Icon") as HTMLSelectElement
    assert.equal(picker.value, "res://old.png")
    assert.ok(within(picker).getByText("res://old.png (not in the assets)"))
    await user.selectOptions(picker, "res://art/icon.png")
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Apply" }))
      await turn()
    })
    assert.deepEqual(h.patches, [{ windows: { icon: "res://art/icon.png" } }])
  })

  test("the application icon is saved as it is picked, and a target's empty icon says it uses it", async () => {
    const h = harness({ images: ["res://art/icon.png"] })
    await show(h.model)
    const user = userEvent.setup()
    const picker = screen.getByLabelText("Application icon") as HTMLSelectElement
    assert.equal(picker.value, "")
    assert.ok(within(screen.getByLabelText("Icon")).getByText("(the application icon)"))
    await act(async () => {
      await user.selectOptions(picker, "res://art/icon.png")
      await turn()
    })
    assert.deepEqual(h.settingsPatches, [{ icon: "res://art/icon.png" }])
    assert.equal(picker.value, "res://art/icon.png")
    assert.deepEqual(h.patches, [])
  })

  test("on a host without an application icon its picker is off and says why", async () => {
    const h = harness({ images: ["res://art/icon.png"], iconSupported: false })
    await show(h.model)
    assert.equal((screen.getByLabelText("Application icon") as HTMLSelectElement).disabled, true)
    assert.ok(screen.getByText(/older than protocol 1\.36\.0/))
    assert.ok(within(screen.getByLabelText("Icon")).getByText("(not set)"))
  })

  test("the stored font atlases are a checkbox, saved at once", async () => {
    const h = harness()
    await show(h.model)
    const box = screen.getByLabelText("Stored font atlases") as HTMLInputElement
    assert.equal(box.checked, true)
    await act(async () => {
      await userEvent.setup().click(box)
      await turn()
    })
    assert.deepEqual(h.settingsPatches, [{ fontAtlases: false }])
    assert.equal(box.checked, false)
    assert.ok(within(screen.getByLabelText("Font atlases in the package")).getByText("(the project's setting)"))
  })

  test("the box goes back when the host refuses, and is off with the reason on an older host", async () => {
    const h = harness({ settingsRefusal: "SetBuildSettings: no" })
    await show(h.model)
    const box = screen.getByLabelText("Stored font atlases") as HTMLInputElement
    await act(async () => {
      await userEvent.setup().click(box)
      await turn()
    })
    assert.equal(box.checked, true)
    assert.ok(screen.getByText("SetBuildSettings: no"))
    cleanup()
    await show(harness({ fontAtlasesSupported: false }).model)
    assert.equal((screen.getByLabelText("Stored font atlases") as HTMLInputElement).disabled, true)
    assert.ok(screen.getByText(/older than protocol 1\.56\.0/))
  })

  test("a field the host would refuse is marked and Apply stays off", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText("Version"), "1.0")
    assert.ok(screen.getByText("major.minor.patch, each part 1 to 5 digits", { selector: ".ps-field-error" }))
    assert.equal((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled, true)
  })

  test("Build shows the progress and the log; Cancel asks the main process; a failed build's log stays", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    await user.selectOptions(screen.getByLabelText("Configuration"), "debug")
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Build" }))
      await turn()
    })
    assert.deepEqual(h.starts, [{ target: "windows", run: false, config: "debug", openFolder: true }])
    await h.push({ status: "running", id: 1, request: h.starts[0], step: { id: "compile", title: "Building n2player" } }, [
      { type: "step", id: "compile", title: "Building n2player" },
      { type: "log", stream: "stderr", text: "error C2065: 'x': undeclared identifier" },
    ])
    assert.ok(screen.getByText("windows: Building n2player"))
    assert.equal((screen.getByRole("button", { name: "Build" }) as HTMLButtonElement).disabled, true, "one build at a time")
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Cancel" }))
      await turn()
    })
    assert.equal(h.cancels(), 1)
    await h.push({ status: "failed", id: 1, result: { type: "result", ok: false, error: "The windows build failed" }, message: "The windows build failed" }, [
      { type: "result", ok: false, error: "The windows build failed" },
    ])
    const log = screen.getByLabelText("Build log")
    assert.match(log.textContent ?? "", /error C2065/)
    assert.match(log.textContent ?? "", /Failed: The windows build failed/)
    assert.ok(screen.getByText("Build failed"))
  })

  const optionsButton = () => screen.getByRole("button", { name: "Build options" }) as HTMLButtonElement
  const toggle = () => screen.getByRole("menuitemcheckbox", { name: "Open containing folder after build" })

  test("the dropdown beside Build has the folder toggle, ticked by default; unticked, Build no longer asks", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    assert.equal(optionsButton().getAttribute("aria-haspopup"), "menu")
    assert.equal(screen.queryByRole("menu"), null)
    await user.click(optionsButton())
    assert.equal(toggle().getAttribute("aria-checked"), "true")
    assert.match(toggle().textContent ?? "", /^✓/)
    await user.click(toggle())
    assert.equal(screen.queryByRole("menu"), null, "choosing closes the menu")
    assert.equal(h.model.openFolder.value, false)
    assert.deepEqual(JSON.parse(h.stored.get("n2.prefs.user.build.openFolder") ?? "null"), { version: 1, value: false })
    await user.click(optionsButton())
    assert.equal(toggle().getAttribute("aria-checked"), "false")
    assert.doesNotMatch(toggle().textContent ?? "", /✓/)
    await user.keyboard("{Escape}")
    assert.equal(screen.queryByRole("menu"), null)
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Build" }))
      await turn()
    })
    assert.deepEqual(h.starts, [{ target: "windows", run: false }])
  })

  test("Rebuild engine in the dropdown arms the next build, says so, and is used up by it", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    const rebuild = () => screen.getByRole("menuitemcheckbox", { name: "Rebuild engine on the next build" })
    await user.click(optionsButton())
    assert.equal(rebuild().getAttribute("aria-checked"), "false")
    await user.click(rebuild())
    assert.ok(screen.getByText(/The next build compiles the engine again/))
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Build" }))
      await turn()
    })
    assert.deepEqual(h.starts, [{ target: "windows", run: false, openFolder: true, rebuildEngine: true }])
    assert.equal(screen.queryByText(/The next build compiles the engine again/), null)
    await h.push({ status: "succeeded", id: 1, result: { type: "result", ok: true, output: "/out/G", player: "compiled" } }, [
      { type: "result", ok: true, output: "/out/G", player: "compiled" },
    ])
    assert.match(screen.getByLabelText("Build log").textContent ?? "", /Done: \/out\/G \(player compiled\)/)
    await user.click(optionsButton())
    assert.equal(rebuild().getAttribute("aria-checked"), "false", "one build only")
  })

  test("Don't disarms Rebuild engine before the build", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    act(() => h.model.setRebuildEngine(true))
    await user.click(screen.getByRole("button", { name: "Don't" }))
    assert.equal(h.model.rebuildEngine.value, false)
    assert.equal(screen.queryByText(/The next build compiles the engine again/), null)
  })

  test("a remembered off is shown unticked", async () => {
    const h = harness({ stored: new Map([["n2.prefs.user.build.openFolder", '{"version":1,"value":false}']]) })
    await show(h.model)
    await userEvent.setup().click(optionsButton())
    assert.equal(toggle().getAttribute("aria-checked"), "false")
  })

  test("the toggle works from the keyboard, and the focus goes back to the arrow", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    optionsButton().focus()
    for (const [key, expected] of [["{Enter}", false], [" ", true]] as const) {
      await user.keyboard("{Enter}")
      assert.ok(document.activeElement === screen.getByRole("menu"), "the menu takes the focus")
      assert.ok(toggle().classList.contains("marked"))
      await user.keyboard(key)
      assert.equal(screen.queryByRole("menu"), null)
      assert.equal(h.model.openFolder.value, expected)
      assert.ok(document.activeElement === optionsButton())
    }
  })

  test("Build and Run does not ask for the folder, and the dropdown is off while a build runs", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Build and Run" }))
      await turn()
    })
    assert.deepEqual(h.starts, [{ target: "windows", run: true }])
    assert.equal(optionsButton().disabled, true)
    await h.push({ status: "succeeded", id: 1, result: { type: "result", ok: true, output: "/out" } })
    assert.equal(optionsButton().disabled, false)
  })

  test("a viewer sees the settings but cannot change them", async () => {
    const h = harness({ role: "viewer" })
    await show(h.model)
    assert.ok(screen.getByText(/a viewer cannot change the project/))
    assert.equal((screen.getByLabelText("Name on this platform") as HTMLInputElement).disabled, true)
    assert.equal((screen.getByRole("checkbox", { name: "Offered in the build list" }) as HTMLInputElement).disabled, true)
  })

  test("orientations: all ticked by default; a side unticked is applied as the list, its group half ticked", async () => {
    const h = harness()
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement
    for (const name of ["Landscape", "Landscape: Left", "Landscape: Right", "Portrait", "Portrait: Upright", "Portrait: Upside down"]) {
      assert.equal(box(name).checked, true, name)
    }
    await user.click(box("Portrait: Upside down"))
    assert.equal(box("Portrait").checked, false)
    assert.equal(box("Portrait").indeterminate, true)
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Apply" }))
      await turn()
    })
    assert.deepEqual(h.patches, [{ windows: { orientations: ["portrait", "landscape-left", "landscape-right"] } }])
  })

  test("orientations: a group's box ticks and unticks both sides, and nothing ticked cannot be applied", async () => {
    const h = harness({ targets: { windows: { orientation: "landscape" } } })
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement
    assert.equal(box("Landscape").checked, true)
    assert.equal(box("Portrait: Upright").checked, false)
    await user.click(box("Landscape"))
    assert.ok(screen.getByText("Allow at least one orientation"))
    assert.equal((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled, true)
    await user.click(box("Portrait"))
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Apply" }))
      await turn()
    })
    assert.deepEqual(h.patches, [{ windows: { orientation: "portrait" } }])
  })

  test("a remote host: the targets and settings, no Build button, and why", async () => {
    const h = harness({ remote: true })
    await show(h.model)
    assert.ok(screen.getByText(/Builds run on this machine, from the project folder on its disk/))
    assert.equal(screen.queryByRole("button", { name: "Build" }), null)
    assert.equal(screen.queryByRole("button", { name: "Build and Run" }), null)
    assert.equal(screen.queryByRole("button", { name: "Build options" }), null)
    assert.ok(screen.getByLabelText("Name on this platform"))
  })

  test("a remote host that builds: Build and Cancel, no archive, no folder option, and where it builds; Build and Run says why not", async () => {
    const h = harness({ remote: true, remoteBuilds: true })
    await show(h.model)
    assert.ok(screen.getByText(/Builds run on the remote host, from its copy of the project/))
    assert.equal(screen.queryByText(/Builds run on this machine/), null)
    assert.ok(screen.getByRole("button", { name: "Build" }))
    assert.ok(screen.getByRole("button", { name: "Cancel" }))
    assert.ok(screen.getByLabelText("Configuration"))
    assert.equal(screen.queryByLabelText("Archive"), null)
    assert.equal(screen.queryByRole("button", { name: "Build options" }), null)
    // A host before protocol 1.42.0 serves nothing
    assert.equal((screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement).disabled, true)
    assert.ok(screen.getByText(/lacks the buildServe capability/))
  })

  test("a host that serves: Build and Run of the web target asks to serve; a native target is not offered, with the reason", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true })
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^Web/ }))
    const run = screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement
    assert.equal(run.disabled, false)
    await act(async () => {
      await user.click(run)
      await turn()
    })
    assert.deepEqual(h.starts, [{ target: "web", run: true }])
    await h.push({ status: "idle" })
    await user.click(screen.getByRole("button", { name: /Windows/ }))
    assert.equal((screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement).disabled, true)
    assert.ok(screen.getByText(/web target only/))
  })

  test("an editor connected at the host's own address (no ssh) is not offered Build and Run, and is told why", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true, remoteDirect: true })
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^Web/ }))
    assert.equal((screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement).disabled, true)
    assert.ok(screen.getByText(/without ssh/))
  })

  test("Reach the game: a host that carries the game offers Through the editor at a direct address, and the choice is kept", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true, remoteDirect: true, remotePortForward: true })
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^Web/ }))
    const select = screen.getByRole("combobox", { name: "Reach the game" }) as HTMLSelectElement
    assert.equal(select.value, "editor")
    assert.ok(screen.getByText(/Separate connection \(recommended\) opens a second ssh forward/))
    assert.equal((screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement).disabled, false)

    await act(async () => {
      await user.selectOptions(select, "ssh")
      await turn()
    })
    assert.deepEqual(h.reaches, ["ssh"])
    assert.equal((screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement).disabled, true)
    assert.ok(screen.getByText(/choose Through the editor/))
  })

  test("Reach the game: through ssh it starts with Separate connection; a host without portForward marks the other unavailable", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true })
    await show(h.model)
    const select = screen.getByRole("combobox", { name: "Reach the game" }) as HTMLSelectElement
    assert.equal(select.value, "ssh")
    assert.ok(screen.getByRole("option", { name: "Through the editor (unavailable)" }))
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^Web/ }))
    await act(async () => {
      await user.selectOptions(select, "editor")
      await turn()
    })
    assert.equal((screen.getByRole("button", { name: "Build and Run" }) as HTMLButtonElement).disabled, true)
    assert.ok(screen.getByText(/lacks the portForward capability/))
  })

  test("a host that only builds offers no Reach the game", async () => {
    const h = harness({ remote: true, remoteBuilds: true })
    await show(h.model)
    assert.equal(screen.queryByRole("combobox", { name: "Reach the game" }), null)
  })

  test("the served game: connecting, then its address with Open, Copy and Stop; the host's own address is not shown", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true })
    await show(h.model)
    await h.push(
      { status: "running", id: 1, request: { target: "web", run: true }, serving: true, result: { type: "result", ok: true, output: "/srv/p/.n2/out/web", url: "http://127.0.0.1:41234/", serving: true } }
    )
    assert.ok(screen.getByRole("button", { name: "Stop" }), "the bar's Cancel stops the game")
    await h.pushGame({ status: "connecting", url: null, message: null })
    assert.ok(screen.getByText("Connecting to the game..."))
    await h.pushGame({ status: "open", url: "http://127.0.0.1:50123/", message: null })
    assert.ok(screen.getByText("http://127.0.0.1:50123/"))
    assert.equal(screen.queryByText(/41234/), null, "the host's loopback address means nothing here")
    const game = within(screen.getByLabelText("Served game"))
    const user = userEvent.setup()
    await act(async () => {
      await user.click(game.getByRole("button", { name: "Open" }))
      await user.click(game.getByRole("button", { name: "Copy" }))
      await turn()
    })
    assert.deepEqual(h.gameCalls, ["open", "copy"])
    assert.ok(game.getByRole("button", { name: "Copied" }))
    await act(async () => {
      await user.click(game.getByRole("button", { name: "Stop" }))
      await turn()
    })
    assert.equal(h.cancels(), 1)
  })

  test("a lost forward says so, with ssh's words, and Reconnect asks for it again", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true })
    await show(h.model)
    await h.push({ status: "running", id: 1, request: { target: "web", run: true }, serving: true })
    await h.pushGame({ status: "lost", url: null, message: "ssh exited with code 255: Connection closed by remote host." })
    assert.ok(screen.getByText(/Lost the connection to the game: ssh exited with code 255/))
    const user = userEvent.setup()
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Reconnect" }))
      await turn()
    })
    assert.deepEqual(h.gameCalls, ["reconnect"])
    assert.ok(screen.getByText("Connecting to the game..."))
  })

  test("a refusal of Build and Run is said in the host's words", async () => {
    const h = harness({ remote: true, remoteBuilds: true, remoteServe: true, startRefusal: "serve is for the web target only, and never with an archive" })
    await show(h.model)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /^Web/ }))
    await act(async () => {
      await user.click(screen.getByRole("button", { name: "Build and Run" }))
      await turn()
    })
    assert.ok(screen.getByText(/serve is for the web target only, and never with an archive/))
  })

  test("a remote host that builds but has its gate closed says why instead of building", async () => {
    const h = harness({
      remote: true,
      remoteBuilds: true,
      list: { location: { path: null, source: null, problem: "this host was started without --allow-builds, so it builds nothing" }, targets: [] },
    })
    await show(h.model)
    assert.ok(screen.getAllByText(/started without --allow-builds/).length > 0)
    assert.equal((screen.getByRole("button", { name: "Build" }) as HTMLButtonElement).disabled, true)
  })

  test("a turned-off target is hidden until asked for", async () => {
    const h = harness({ targets: { web: { enabled: false } } })
    await show(h.model)
    const list = within(screen.getByRole("navigation", { name: "Build targets" }))
    assert.equal(list.queryByRole("button", { name: /Web/ }), null)
    const user = userEvent.setup()
    await user.click(screen.getByLabelText(/Show turned-off targets \(1\)/))
    assert.ok(list.getByRole("button", { name: /Web/ }))
  })
})
