// The Build Settings panel's logic (build targets stage 3): the minimal SetBuildTargets patch and its field rules, the
// target list (turned-off targets hidden), who may change the settings, when a target can be built, and the build log.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { signal } from "@preact/signals-core"
import type { ProjectInfoResponse } from "../protocol/protocol.generated"
import type { BuildPolicyState, BuildApi, BuildRequest, BuildState, BuildTargetList, BuildUpdate, DoctorReport, HostBuildDeleteResult, HostBuildFile, HostBuildFiles, JsonObject } from "../shared/api"
import { InitialBuildState } from "../shared/api"
import { iconCandidates,
  BuildSettingsModel,
  type BuildField,
  MaxLogLines,
  OldHostFontAtlasesNote,
  OldHostIconNote,
  OldHostNote,
  RemoteBuildNote,
  UnappliedNote,
  BuildFields,
  Choices,
  buildPatch,
  fieldError,
  savedText,
  targetsOf,
  directionsOf,
  directionsText,
  logLineOf,
  playerText,
} from "../renderer/build-settings-state"
import { PrefsStore, type KeyValueStore } from "../renderer/prefs"
import type { HostRole } from "../renderer/store"

const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function info(targets?: JsonObject, id = "00000000-0000-0000-0000-000000000001"): ProjectInfoResponse {
  const project: Record<string, unknown> = { formatVersion: 1, name: "Tri", projectId: id, engineVersion: "", startupScene: "", scenes: [], settings: {} }
  if (targets) project.build = { modules: { physics3d: "none" }, targets }
  return { rootPath: "/p", userDataPath: "/u", project: project as unknown as ProjectInfoResponse["project"] }
}

/** A preference store over a map: what one harness remembers, the next can be given */
function prefsOver(stored = new Map<string, string>()): PrefsStore {
  const storage: KeyValueStore = {
    get: (key) => stored.get(key) ?? null,
    set: (key, value) => void stored.set(key, value),
    remove: (key) => void stored.delete(key),
  }
  return new PrefsStore(storage)
}

const list: BuildTargetList = {
  location: { path: "/eng/tools/n2build/n2build.mjs", source: "host", problem: null },
  targets: [
    { name: "linux", displayName: "Linux", hostSystems: ["linux"], buildableHere: false, source: "targets/" },
    { name: "web", displayName: "Web", hostSystems: ["win32", "linux"], buildableHere: true, source: "targets/" },
    { name: "windows", displayName: "Windows", hostSystems: ["win32"], buildableHere: true, source: "targets/" },
  ],
}

function setup(
  options: { targets?: JsonObject; role?: HostRole; readOnly?: string | null; remote?: boolean; remoteBuilds?: boolean; remoteArtifacts?: boolean; remoteFiles?: boolean; filesAnswer?: HostBuildFiles | Error; deleteAnswer?: HostBuildDeleteResult | Error; downloadAnswer?: { saved: string | null; bytes: number } | Error; noPolicy?: boolean; supported?: boolean; iconSupported?: boolean; fontAtlasesSupported?: boolean; list?: BuildTargetList; stored?: Map<string, string>; startRefused?: { message: string | null } } = {}
) {
  let project = info(options.targets ?? {})
  const patches: JsonObject[] = []
  const settingsPatches: JsonObject[] = []
  const starts: BuildRequest[] = []
  let listener: ((u: BuildUpdate) => void) | null = null
  let refuse: string | null = null
  const downloads: number[] = []
  const deletes: string[][] = []
  const build: Pick<BuildApi, "state" | "onUpdate" | "list" | "doctor" | "start" | "cancel" | "download" | "files" | "deleteFiles"> = {
    files: async () => {
      const answer = options.filesAnswer ?? { files: [], totalBytes: 0 }
      if (answer instanceof Error) throw answer
      return answer
    },
    deleteFiles: async (ids) => {
      deletes.push(ids)
      const answer = options.deleteAnswer ?? { deleted: ids, failed: [], list: { files: [], totalBytes: 0 } }
      if (answer instanceof Error) throw answer
      return answer
    },
    download: async () => {
      downloads.push(1)
      const answer = options.downloadAnswer ?? { saved: "/home/me/game.zip", bytes: 6 }
      if (answer instanceof Error) throw answer
      return answer
    },
    state: () => InitialBuildState,
    onUpdate: (l) => (listener = l),
    list: async () => options.list ?? list,
    doctor: async (target): Promise<DoctorReport> => ({ target, displayName: target, ok: target !== "web", checks: [] }),
    start: async (request) => {
      if (options.startRefused?.message) throw new Error(options.startRefused.message)
      starts.push(request)
      return { ...InitialBuildState, status: "running", id: 1, request }
    },
    cancel: async () => InitialBuildState,
  }
  let policy: BuildPolicyState = { adminsMayBuild: false, revoked: false }
  let policyListener: ((s: BuildPolicyState) => void) | null = null
  const model = new BuildSettingsModel({
    build,
    policy: options.noPolicy
      ? undefined
      : {
          policy: async () => policy,
          setPolicy: async (patch) => {
            if (refuse) throw new Error(refuse)
            policy = { adminsMayBuild: patch.adminsMayBuild ?? policy.adminsMayBuild, revoked: patch.revoked === false || patch.adminsMayBuild === true ? false : policy.revoked }
            return policy
          },
          onPolicy: (l) => (policyListener = l),
        },
    getProjectInfo: async () => project,
    setBuildTargets: async (patch) => {
      if (refuse) throw new Error(refuse)
      patches.push(patch)
      // The host's merge patch, one level per target as the tests need
      const current = targetsOf(project)
      const next: JsonObject = { ...current }
      for (const [name, p] of Object.entries(patch)) {
        const merged: JsonObject = { ...((current[name] as JsonObject) ?? {}) }
        for (const [k, v] of Object.entries(p as JsonObject)) {
          if (v === null) delete merged[k]
          else merged[k] = v
        }
        next[name] = merged
      }
      project = info(next)
      return project
    },
    setBuildSettings: async (patch) => {
      if (refuse) throw new Error(refuse)
      settingsPatches.push(patch)
      const next = info(targetsOf(project))
      const build = (next.project as unknown as { build: JsonObject }).build
      if (typeof patch.icon === "string") build.icon = patch.icon
      if (typeof patch.fontAtlases === "boolean") build.fontAtlases = patch.fontAtlases
      project = next
      return project
    },
    connected: signal(true),
    readOnlyReason: signal(options.readOnly ?? null),
    role: signal<HostRole | null>(options.role ?? "admin"),
    projectChangeCount: signal(0),
    remote: signal(options.remote ?? false),
    remoteBuilds: signal(options.remoteBuilds ?? false),
    remoteArtifacts: signal(options.remoteArtifacts ?? false),
    remoteFiles: signal(options.remoteFiles ?? false),
    supported: signal(options.supported ?? true),
    iconSupported: signal(options.iconSupported ?? true),
    fontAtlasesSupported: signal(options.fontAtlasesSupported ?? true),
    prefs: prefsOver(options.stored).user,
  })
  return {
    model,
    patches,
    settingsPatches,
    starts,
    downloads,
    deletes,
    refuse: (message: string | null) => (refuse = message),
    push: (u: BuildUpdate) => listener?.(u),
    revokeFromMain: () => policyListener?.((policy = { ...policy, revoked: true })),
  }
}

describe("the SetBuildTargets patch", () => {
  test("only what changed; an emptied field removes its key; modules and signing nest", () => {
    const saved = { displayName: "Tri", version: "1.0.0", modules: { physics3d: "jolt" }, signing: { profile: "release" } }
    assert.deepEqual(buildPatch(saved, {}), { patch: null, changed: [], errors: {} })
    assert.deepEqual(buildPatch(saved, { displayName: "Tri" }).patch, null, "the same text is no change")
    const built = buildPatch(saved, {
      displayName: "Triangle-Like",
      version: "",
      buildNumber: "42",
      enabled: "false",
      "modules.physics3d": "",
      "modules.physics2d": "true",
      "signing.profile": "",
    })
    assert.deepEqual(built.patch, {
      enabled: false,
      displayName: "Triangle-Like",
      version: null,
      buildNumber: 42,
      modules: { physics3d: null, physics2d: true },
      signing: null,
    })
    assert.deepEqual(buildPatch({}, { "signing.profile": "store" }).patch, { signing: { profile: "store" } })
  })

  test("the host's rules are checked before sending", () => {
    assert.equal(fieldError("version", "1.2.3"), null)
    assert.match(fieldError("version", "1.2") ?? "", /major\.minor\.patch/)
    assert.match(fieldError("buildNumber", "0") ?? "", /1 to 2100000000/)
    assert.match(fieldError("buildNumber", "2100000001") ?? "", /1 to 2100000000/)
    assert.equal(fieldError("appId", "com.example.tri_like"), null)
    assert.ok(fieldError("appId", "example"))
    assert.ok(fieldError("appId", "com.1example"))
    assert.ok(fieldError("displayName", "a\nb"))
    assert.ok(fieldError("icon", "assets/icon.png"))
    assert.equal(fieldError("icon", "res://icons/app.png"), null)
    assert.ok(fieldError("renderer", "metal"))
    assert.equal(fieldError("pack", "7z"), null)
    assert.ok(fieldError("pack", "rar"), "a pack is zip, stored, 7z or folder")
    assert.ok(fieldError("signing.profile", "-----BEGIN PRIVATE KEY-----"), "a key is not a profile name")
    assert.deepEqual(Object.keys(buildPatch({}, { version: "x" }).errors), ["version"])
  })

  test("the boolean module keys are true/false toggles that send real booleans", () => {
    for (const k of ["navigation", "animation", "textshaping", "audio", "ui", "network", "scripting", "vulkan", "webgpu"]) {
      const f = `modules.${k}` as BuildField
      assert.ok(BuildFields.includes(f), `${f} is a field`)
      assert.deepEqual(Choices[f], ["true", "false"])
      assert.equal(fieldError(f, "maybe") !== null, true)
      assert.deepEqual(buildPatch({}, { [f]: "false" }).patch, { modules: { [k]: false } })
      assert.deepEqual(buildPatch({ modules: { [k]: false } }, { [f]: "" }).patch, { modules: { [k]: null } })
      assert.equal(savedText({ modules: { [k]: false } }, f), "false")
    }
  })

  test("saved values as the form's text", () => {
    assert.equal(savedText({ buildNumber: 3, enabled: false, modules: { physics2d: true } }, "buildNumber"), "3")
    assert.equal(savedText({ enabled: false }, "enabled"), "false")
    assert.equal(savedText({ modules: { physics2d: true } }, "modules.physics2d"), "true")
    assert.equal(savedText({}, "modules.physics3d"), "")
  })
})

describe("the target list", () => {
  test("n2build's targets, then the project's own; turned-off ones hidden until asked", async () => {
    const { model } = setup({ targets: { windows: { enabled: false }, switch: { displayName: "Console" } } })
    model.start()
    await turn()
    assert.deepEqual(model.rows.value.map((r) => [r.name, r.known, r.enabled]), [
      ["linux", true, true],
      ["web", true, true],
      ["windows", true, false],
      ["switch", false, true],
    ])
    assert.deepEqual(model.visibleRows.value.map((r) => r.name), ["linux", "web", "switch"])
    assert.equal(model.hiddenCount.value, 1)
    model.showDisabled.value = true
    assert.equal(model.visibleRows.value.length, 4)
  })

  test("turning a target back on removes the key (on is the default)", async () => {
    const { model, patches } = setup({ targets: { windows: { enabled: false } } })
    model.start()
    await turn()
    assert.equal(await model.setEnabled("windows", true), true)
    assert.deepEqual(patches, [{ windows: { enabled: null } }])
    assert.equal(model.rows.value.find((r) => r.name === "windows")?.enabled, true)
    await model.setEnabled("web", false)
    assert.deepEqual(patches[1], { web: { enabled: false } })
  })
})

describe("changing the settings", () => {
  test("Apply sends the target's minimal patch and clears its edits; a refusal keeps them", async () => {
    const { model, patches, refuse } = setup({ targets: { web: { displayName: "Tri" } } })
    model.start()
    await turn()
    model.setEdit("web", "displayName", "Tri Web")
    model.setEdit("web", "version", "1.0.0")
    assert.equal(model.isDirty("web"), true)
    refuse("build.targets.web.signing: a key that looks like a secret")
    assert.equal(await model.apply("web"), false)
    assert.match(model.applyError.value ?? "", /looks like a secret/)
    assert.equal(model.textOf("web", "displayName"), "Tri Web", "the edits are kept")
    refuse(null)
    assert.equal(await model.apply("web"), true)
    assert.deepEqual(patches, [{ web: { displayName: "Tri Web", version: "1.0.0" } }])
    assert.equal(model.isDirty("web"), false)
    assert.equal(model.textOf("web", "version"), "1.0.0")
  })

  test("an invalid field is not sent", async () => {
    const { model, patches } = setup()
    model.start()
    await turn()
    model.setEdit("web", "buildNumber", "0")
    assert.equal(await model.apply("web"), false)
    assert.deepEqual(patches, [])
  })

  test("a viewer, a read-only host and a host before 1.29.0 cannot change them", async () => {
    for (const [options, expected] of [
      [{ role: "viewer" as HostRole }, /viewer/],
      [{ readOnly: "a play session is running" }, /Read-only: a play session/],
      [{ supported: false }, new RegExp(OldHostNote.slice(0, 30))],
    ] as const) {
      const { model, patches } = setup(options)
      model.start()
      await turn()
      assert.match(model.settingsLockedReason.value ?? "", expected)
      model.setEdit("web", "displayName", "X")
      assert.equal(await model.apply("web"), false)
      assert.equal(await model.setEnabled("web", false), false)
      assert.deepEqual(patches, [])
    }
  })
})

describe("building", () => {
  test("Build and Build and Run send n2build's request; the configuration and archive are optional", async () => {
    const { model, starts, push } = setup()
    model.start()
    await turn()
    assert.equal(model.buildBlockedReason("web"), null)
    // Each build ends before the next (one at a time)
    const end = (id: number) => push({ state: { ...InitialBuildState, status: "succeeded", id }, events: [] })
    await model.build("web", false)
    end(1)
    model.config.value = "debug"
    model.archive.value = "zip"
    await model.build("windows", false)
    end(2)
    await model.build("windows", true)
    assert.deepEqual(starts, [
      { target: "web", run: false, openFolder: true },
      { target: "windows", run: false, config: "debug", archive: "zip", openFolder: true },
      { target: "windows", run: true, config: "debug" },
    ])
  })

  test("opening the folder after a build is on by default; turned off it is not asked for, and the choice is remembered", async () => {
    const stored = new Map<string, string>()
    const first = setup({ stored })
    assert.equal(first.model.openFolder.value, true)
    first.model.setOpenFolder(false)
    first.model.start()
    await turn()
    await first.model.build("web", false)
    assert.deepEqual(first.starts, [{ target: "web", run: false }])
    assert.deepEqual(JSON.parse(stored.get("n2.prefs.user.build.openFolder") ?? "null"), { version: 1, value: false }, "written at once")

    // The panel opened again (or the editor started again)
    const second = setup({ stored })
    assert.equal(second.model.openFolder.value, false)
    second.model.setOpenFolder(true)
    assert.equal(setup({ stored }).model.openFolder.value, true)
  })

  test("Rebuild engine goes with the next build only, is kept when the start is refused, and is never remembered", async () => {
    const stored = new Map<string, string>()
    const refused = { message: "A build is already running" as string | null }
    const { model, starts, push } = setup({ stored, startRefused: refused })
    model.start()
    await turn()
    assert.equal(model.offersRebuildEngine, true)
    model.setRebuildEngine(true)
    await model.build("windows", false)
    assert.deepEqual(starts, [])
    assert.equal(model.rebuildEngine.value, true, "a refused start leaves it for the next try")
    refused.message = null
    await model.build("windows", true)
    assert.deepEqual(starts, [{ target: "windows", run: true, rebuildEngine: true }])
    assert.equal(model.rebuildEngine.value, false, "used up by the build that took it")
    push({ state: { ...InitialBuildState, status: "succeeded", id: 1 }, events: [] })
    await model.build("windows", false)
    // deepEqual narrowed starts to the one request it compared
    assert.equal((starts as BuildRequest[])[1].rebuildEngine, undefined)
    assert.ok(![...stored.keys()].some((key) => /rebuild/i.test(key)), "not a preference")
  })

  test("Rebuild engine is not offered for a remote host, and can't be turned on there", () => {
    const { model } = setup({ remote: true, remoteBuilds: true })
    assert.equal(model.offersRebuildEngine, false)
    model.setRebuildEngine(true)
    assert.equal(model.rebuildEngine.value, false)
  })

  test("the log and the panel say where the player came from", () => {
    assert.equal(logLineOf({ type: "result", ok: true, output: "/out/G", player: "cached" })?.text, "Done: /out/G (player from the player cache, nothing compiled)")
    assert.equal(logLineOf({ type: "result", ok: true, output: "/out/G", player: "compiled" })?.text, "Done: /out/G (player compiled)")
    assert.equal(logLineOf({ type: "result", ok: true, output: "/out/G" })?.text, "Done: /out/G")
    assert.equal(playerText(undefined), "")
  })

  test("a stored choice that is not true or false is not used: on", () => {
    const stored = new Map([["n2.prefs.user.build.openFolder", '{"version":1,"value":"no"}']])
    assert.equal(setup({ stored }).model.openFolder.value, true)
  })

  test("what blocks a build: a remote host, no n2build, another system, unapplied edits, a running build", async () => {
    const remote = setup({ remote: true })
    remote.model.start()
    await turn()
    assert.equal(remote.model.buildBlockedReason("web"), RemoteBuildNote)
    await remote.model.build("web", false)
    assert.deepEqual(remote.starts, [])

    const missing = setup({ list: { location: { path: null, source: null, problem: "n2build was not found: set n2buildPath" }, targets: [] } })
    missing.model.start()
    await turn()
    assert.match(missing.model.buildBlockedReason("web") ?? "", /n2buildPath/)

    const { model, starts, push } = setup({ targets: { switch: {} } })
    model.start()
    await turn()
    assert.match(model.buildBlockedReason("linux") ?? "", /builds on linux only/)
    assert.match(model.buildBlockedReason("switch") ?? "", /no switch target/)
    model.setEdit("web", "version", "2.0.0")
    assert.equal(model.buildBlockedReason("web"), UnappliedNote)
    model.revert("web")
    push({ state: { ...InitialBuildState, status: "running", id: 1, request: { target: "windows", run: false } }, events: [] })
    assert.equal(model.buildBlockedReason("web"), "A build is running")
    await model.build("web", false)
    assert.deepEqual(starts, [])
  })

  test("a remote host that has the remoteBuild capability builds: its targets, its reason when it will not, no run", async () => {
    // The host's own list: buildableHere is the host machine's
    const open = setup({ remote: true, remoteBuilds: true })
    open.model.start()
    await turn()
    assert.equal(open.model.buildsOnHost, true)
    assert.equal(open.model.showsBuildControls, true)
    assert.equal(open.model.buildBlockedReason("web"), null)
    assert.match(open.model.buildBlockedReason("switch") ?? "", /on the host/)
    await open.model.build("web", false)
    assert.equal(open.starts.length, 1)

    // A closed host: its own words, from the location's problem, and nothing is sent
    const closed = setup({
      remote: true,
      remoteBuilds: true,
      list: { location: { path: null, source: null, problem: "this host was started without --allow-builds, so it builds nothing" }, targets: [] },
    })
    closed.model.start()
    await turn()
    assert.match(closed.model.buildBlockedReason("web") ?? "", /--allow-builds/)
    await closed.model.build("web", false)
    assert.deepEqual(closed.starts, [])

    // A remote host without the capability is blocked as before
    const old = setup({ remote: true, remoteBuilds: false })
    assert.equal(old.model.showsBuildControls, false)
    assert.equal(old.model.buildsOnHost, false)
    // The capability alone, on a local host, changes nothing
    assert.equal(setup({ remote: false, remoteBuilds: true }).model.buildsOnHost, false)
  })

  test("doctor is asked of a remote host that builds, and never of one that does not", async () => {
    const onHost = setup({ remote: true, remoteBuilds: true })
    onHost.model.start()
    await turn()
    await onHost.model.checkTarget("web")
    assert.equal(onHost.model.doctor.value.web?.ok, false)
  })

  test("doctor is asked per target, and never for a remote host", async () => {
    const { model } = setup()
    model.start()
    await turn()
    await model.checkTarget("web")
    assert.equal(model.doctor.value.web?.ok, false)
    const remote = setup({ remote: true })
    await remote.model.checkTarget("web")
    assert.deepEqual(remote.model.doctor.value, {})
  })
})

describe("the build log", () => {
  const state = (over: Partial<BuildState>): BuildState => ({ ...InitialBuildState, ...over })

  test("a new build starts a new log; steps, warnings, lines and the result are shown in order", async () => {
    const { model, push } = setup()
    model.start()
    push({ state: state({ status: "running", id: 1 }), events: [{ type: "step", id: "configure", title: "Configuring" }, { type: "log", stream: "stdout", text: "-- ok" }] })
    push({ state: state({ status: "running", id: 1 }), events: [{ type: "warning", text: "no Vulkan" }, { type: "log", stream: "stderr", text: "warn" }] })
    push({ state: state({ status: "succeeded", id: 1, result: { type: "result", ok: true, output: "/out/Tri" } }), events: [{ type: "result", ok: true, output: "/out/Tri" }] })
    assert.deepEqual(model.log.value.map((l) => [l.kind, l.text]), [
      ["step", "==> Configuring"],
      ["out", "-- ok"],
      ["warning", "warning: no Vulkan"],
      ["err", "warn"],
      ["result", "Done: /out/Tri"],
    ])
    push({ state: state({ status: "running", id: 2 }), events: [{ type: "step", id: "configure", title: "Again" }] })
    assert.deepEqual(model.log.value.map((l) => l.text), ["==> Again"])
  })

  test("a failed build keeps its log; a cancel or a crash is said once", async () => {
    const { model, push } = setup()
    model.start()
    push({ state: state({ status: "running", id: 1 }), events: [{ type: "log", stream: "stderr", text: "error C2065" }] })
    push({ state: state({ status: "failed", id: 1, message: "n2build exited with code 3" }), events: [] })
    push({ state: state({ status: "failed", id: 1, message: "n2build exited with code 3" }), events: [] })
    assert.deepEqual(model.log.value.map((l) => l.text), ["error C2065", "Failed: n2build exited with code 3"])
    push({ state: state({ status: "running", id: 2 }), events: [] })
    push({ state: state({ status: "cancelled", id: 2, message: "Cancelled" }), events: [] })
    assert.deepEqual(model.log.value.map((l) => l.text), ["Cancelled"])
  })

  test("the log keeps the newest lines", async () => {
    const { model, push } = setup()
    model.start()
    const events = Array.from({ length: MaxLogLines + 10 }, (_, i) => ({ type: "log" as const, stream: "stdout" as const, text: `line ${i}` }))
    push({ state: state({ status: "running", id: 1 }), events })
    assert.equal(model.log.value.length, MaxLogLines)
    assert.equal(model.log.value[0].text, "line 10")
  })
})

test("an icon candidate is a .png texture of its own, listed by path", () => {
  const asset = (path: string, type = "Texture") => ({ uuid: path, path, type, size: 1, modified: 1 })
  const found = iconCandidates([asset("res://b.PNG"), asset("res://a.png"), asset("res://c.jpg"), asset("res://m.glb#texture/t.png"), asset("res://d.png", "Material")])
  assert.deepEqual(found.map((a) => a.path), ["res://a.png", "res://b.PNG"])
})

test("orientations: every direction by default, saved as the coarse value where there is one, else as a list", () => {
  const all = ["portrait", "landscape-left", "portrait-upside-down", "landscape-right"]
  assert.deepEqual(directionsOf(savedText({}, "orientations")), all)
  assert.deepEqual(directionsOf(savedText({ orientation: "any" }, "orientations")), all)
  assert.equal(savedText({ orientations: all }, "orientations"), "", "all of them is the default")
  assert.equal(savedText({ orientation: "landscape" }, "orientations"), "landscape-left,landscape-right")
  assert.equal(savedText({ orientations: ["landscape-right", "portrait"] }, "orientations"), "portrait,landscape-right")
  assert.equal(directionsText(["landscape-right", "portrait"]), "portrait,landscape-right")

  const patch = (saved: JsonObject, directions: string[]) => buildPatch(saved, { orientations: directionsText(directions) }).patch
  assert.equal(patch({}, all), null, "no change")
  assert.equal(patch({ orientation: "any" }, all), null)
  assert.deepEqual(patch({}, ["landscape-left", "landscape-right"]), { orientation: "landscape" })
  assert.deepEqual(patch({}, ["portrait", "portrait-upside-down"]), { orientation: "portrait" })
  assert.deepEqual(patch({}, ["portrait", "landscape-left"]), { orientations: ["portrait", "landscape-left"] })
  // A project never holds both keys
  assert.deepEqual(patch({ orientation: "landscape" }, ["landscape-left"]), { orientation: null, orientations: ["landscape-left"] })
  assert.deepEqual(patch({ orientations: ["portrait"] }, ["landscape-left", "landscape-right"]), { orientation: "landscape", orientations: null })
  assert.deepEqual(patch({ orientations: ["portrait"] }, all), { orientations: null })
  assert.deepEqual(patch({ orientation: "landscape" }, all), { orientation: null })

  const none = buildPatch({}, { orientations: directionsText([]) })
  assert.match(none.errors.orientations ?? "", /at least one/)
})

describe("the application icon", () => {
  const loaded = async (options: Parameters<typeof setup>[0] = {}) => {
    const h = setup(options)
    h.model.start()
    await turn()
    return h
  }

  test("is saved with SetBuildSettings as it is picked, and an empty pick removes it", async () => {
    const { model, settingsPatches, patches } = await loaded()
    assert.equal(model.projectIcon.value, "")
    assert.equal(await model.setProjectIcon("res://art/icon.png"), true)
    assert.equal(model.projectIcon.value, "res://art/icon.png")
    assert.equal(await model.setProjectIcon(""), true)
    assert.equal(model.projectIcon.value, "")
    assert.deepEqual(settingsPatches, [{ icon: "res://art/icon.png" }, { icon: null }])
    assert.deepEqual(patches, [])
  })

  test("a path the host would refuse is not sent, and a refusal is said and keeps the saved icon", async () => {
    const h = await loaded()
    assert.equal(await h.model.setProjectIcon("icon.jpg"), false)
    assert.ok(h.model.iconError.value)
    assert.deepEqual(h.settingsPatches, [])
    h.refuse("SetBuildSettings: no")
    assert.equal(await h.model.setProjectIcon("res://art/icon.png"), false)
    assert.match(h.model.iconError.value ?? "", /SetBuildSettings: no/)
    assert.equal(h.model.projectIcon.value, "")
  })

  test("a host before 1.36.0, a viewer and a read-only host cannot change it; targets stay editable on the old host", async () => {
    const old = await loaded({ iconSupported: false })
    assert.equal(old.model.projectIconLockedReason.value, OldHostIconNote)
    assert.equal(old.model.settingsLockedReason.value, null)
    for (const h of [old, await loaded({ role: "viewer" }), await loaded({ readOnly: "play host" })]) {
      assert.equal(await h.model.setProjectIcon("res://art/icon.png"), false)
      assert.deepEqual(h.settingsPatches, [])
    }
  })
})

describe("the stored font atlases", () => {
  const loaded = async (options: Parameters<typeof setup>[0] = {}) => {
    const h = setup(options)
    h.model.start()
    await turn()
    return h
  }

  test("are on unless turned off, and are saved with SetBuildSettings at once", async () => {
    const { model, settingsPatches, patches } = await loaded()
    assert.equal(model.projectFontAtlases.value, true)
    assert.equal(await model.setProjectFontAtlases(false), true)
    assert.equal(model.projectFontAtlases.value, false)
    assert.equal(await model.setProjectFontAtlases(true), true)
    assert.equal(model.projectFontAtlases.value, true)
    assert.deepEqual(settingsPatches, [{ fontAtlases: false }, { fontAtlases: null }])
    assert.deepEqual(patches, [])
  })

  test("a refusal is said and keeps what is saved", async () => {
    const h = await loaded()
    h.refuse("SetBuildSettings: no")
    assert.equal(await h.model.setProjectFontAtlases(false), false)
    assert.match(h.model.fontAtlasesError.value ?? "", /SetBuildSettings: no/)
    assert.equal(h.model.projectFontAtlases.value, true)
  })

  test("a host before 1.56.0, a viewer and a read-only host cannot change the project's", async () => {
    const old = await loaded({ fontAtlasesSupported: false })
    assert.equal(old.model.fontAtlasesLockedReason.value, OldHostFontAtlasesNote)
    assert.equal(old.model.settingsLockedReason.value, null, "a target's own can still be set")
    for (const h of [old, await loaded({ role: "viewer" }), await loaded({ readOnly: "play host" })]) {
      assert.equal(await h.model.setProjectFontAtlases(false), false)
      assert.deepEqual(h.settingsPatches, [])
    }
  })

  test("a target's own is a boolean of its settings, and empty is the project's", () => {
    assert.deepEqual(buildPatch({}, { fontAtlases: "false" }).patch, { fontAtlases: false })
    assert.deepEqual(buildPatch({ fontAtlases: false }, { fontAtlases: "" }).patch, { fontAtlases: null })
    assert.equal(savedText({ fontAtlases: true }, "fontAtlases"), "true")
  })
})

describe("the owner's setting for an AI agent's builds", () => {
  test("shown on a remote host that builds, with the policy as the main process keeps it", async () => {
    const h = setup({ remote: true, remoteBuilds: true })
    h.model.start()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(h.model.showsAgentPolicy, true)
    assert.deepEqual(h.model.agentPolicy.value, { adminsMayBuild: false, revoked: false })
  })

  test("not shown for a local host, a remote host that cannot build, or an editor with no policy", () => {
    assert.equal(setup({ remote: false }).model.showsAgentPolicy, false)
    assert.equal(setup({ remote: true, remoteBuilds: false }).model.showsAgentPolicy, false)
    assert.equal(setup({ remote: true, remoteBuilds: true, noPolicy: true }).model.showsAgentPolicy, false)
  })

  test("the checkbox sets it; a revocation pushed by the main process shows, and Restore clears it", async () => {
    const h = setup({ remote: true, remoteBuilds: true })
    h.model.start()
    await new Promise((r) => setTimeout(r, 0))
    await h.model.setAgentsMayBuild(true)
    assert.equal(h.model.agentPolicy.value?.adminsMayBuild, true)
    h.revokeFromMain()
    assert.equal(h.model.agentPolicy.value?.revoked, true)
    await h.model.restoreAgentBuilds()
    assert.equal(h.model.agentPolicy.value?.revoked, false)
  })

  test("a refusal is shown and the setting stays as it was", async () => {
    const h = setup({ remote: true, remoteBuilds: true })
    h.model.start()
    await new Promise((r) => setTimeout(r, 0))
    h.refuse("disk full")
    await h.model.setAgentsMayBuild(true)
    assert.match(h.model.policyError.value ?? "", /disk full/)
    assert.equal(h.model.agentPolicy.value?.adminsMayBuild, false)
  })
})

describe("archives and their download on a remote host (issue 102)", () => {
  const succeededWithArchive = (): BuildUpdate => ({
    state: { ...InitialBuildState, status: "succeeded", id: 1, request: { target: "windows", run: false, archive: "zip" }, result: { type: "result", ok: true, output: "/srv/out/pkg", archive: "/srv/out/game.zip" } },
    events: [],
  })

  test("the archive is offered on a host with the capability, never on one without; always on this machine", () => {
    assert.equal(setup({ remote: true, remoteBuilds: true, remoteArtifacts: true }).model.offersArchive, true)
    assert.equal(setup({ remote: true, remoteBuilds: true, remoteArtifacts: false }).model.offersArchive, false)
    assert.equal(setup({ remote: false }).model.offersArchive, true)
  })

  test("a chosen archive is asked for only where it is offered", async () => {
    const withIt = setup({ remote: true, remoteBuilds: true, remoteArtifacts: true })
    await withIt.model.refreshTargets()
    withIt.model.archive.value = "zip"
    await withIt.model.build("windows", false)
    assert.equal(withIt.starts.at(-1)?.archive, "zip")
    const without = setup({ remote: true, remoteBuilds: true, remoteArtifacts: false })
    await without.model.refreshTargets()
    without.model.archive.value = "zip"
    await without.model.build("windows", false)
    assert.equal(without.starts.at(-1)?.archive, undefined)
  })

  test("Download appears after a remote build that made an archive, saves through the main process and says where", async () => {
    const h = setup({ remote: true, remoteBuilds: true, remoteArtifacts: true })
    assert.equal(h.model.canDownload, false)
    h.model.start()
    h.push(succeededWithArchive())
    assert.equal(h.model.canDownload, true)
    await h.model.download()
    assert.equal(h.downloads.length, 1)
    assert.equal(h.model.downloaded.value, "/home/me/game.zip")
    assert.equal(h.model.downloading.value, false)
    assert.equal(h.model.downloadError.value, null)
  })

  test("a closed dialog says nothing, a failure is shown, and a build with no archive offers nothing", async () => {
    const closedDialog = setup({ remote: true, remoteBuilds: true, remoteArtifacts: true, downloadAnswer: { saved: null, bytes: 0 } })
    closedDialog.model.start()
    closedDialog.push(succeededWithArchive())
    await closedDialog.model.download()
    assert.equal(closedDialog.model.downloaded.value, null)
    assert.equal(closedDialog.model.downloadError.value, null)

    const failing = setup({ remote: true, remoteBuilds: true, remoteArtifacts: true, downloadAnswer: new Error("The archive changed on the host") })
    failing.model.start()
    failing.push(succeededWithArchive())
    await failing.model.download()
    assert.match(failing.model.downloadError.value ?? "", /changed on the host/)

    const none = setup({ remote: true, remoteBuilds: true, remoteArtifacts: true })
    none.model.start()
    none.push({ state: { ...InitialBuildState, status: "succeeded", id: 1, result: { type: "result", ok: true, output: "/srv/out/pkg" } }, events: [] })
    assert.equal(none.model.canDownload, false)
    await none.model.download()
    assert.equal(none.downloads.length, 0)
  })
})

describe("the remote host's build files (issue 107)", () => {
  const file = (id: string, size: number, current = false): HostBuildFile => ({
    id, name: id.split("/").pop() ?? id, group: id.includes("/") ? id.split("/")[0] : "", kind: id.endsWith(".zip") ? "archive" : "package", size, modifiedMs: 1000, current,
  })
  const listed: HostBuildFiles = { files: [file("windows-release/game.zip", 100, true), file("windows-release/Game", 5000), file("linux-debug/Game", 700)], totalBytes: 5800 }

  test("offered only on a remote host that builds and has the capability", () => {
    assert.equal(setup({ remote: true, remoteBuilds: true, remoteFiles: true }).model.offersFiles, true)
    assert.equal(setup({ remote: true, remoteBuilds: true, remoteFiles: false }).model.offersFiles, false)
    assert.equal(setup({ remote: false, remoteFiles: true }).model.offersFiles, false)
  })

  test("refresh lists them; a refusal is shown in the host's words", async () => {
    const h = setup({ remote: true, remoteBuilds: true, remoteFiles: true, filesAnswer: listed })
    await h.model.refreshFiles()
    assert.equal(h.model.hostFiles.value?.files.length, 3)
    assert.equal(h.model.hostFilesError.value, null)
    const refused = setup({ remote: true, remoteBuilds: true, remoteFiles: true, filesAnswer: new Error("Only the build owner may do that") })
    await refused.model.refreshFiles()
    assert.match(refused.model.hostFilesError.value ?? "", /build owner/)
  })

  test("nothing is deleted until it is confirmed, and the host's own list replaces ours", async () => {
    const after: HostBuildFiles = { files: [listed.files[0]], totalBytes: 100 }
    const h = setup({ remote: true, remoteBuilds: true, remoteFiles: true, filesAnswer: listed, deleteAnswer: { deleted: ["windows-release/Game"], failed: [{ id: "linux-debug/Game", error: "in use" }], list: after } })
    await h.model.refreshFiles()
    h.model.askDelete("windows-release/Game")
    assert.equal(h.deletes.length, 0)
    h.model.cancelDelete()
    await h.model.confirmDeleteNow()
    assert.equal(h.deletes.length, 0, "a cancelled question deletes nothing")
    h.model.askDelete("windows-release/Game")
    await h.model.confirmDeleteNow()
    assert.deepEqual(h.deletes, [["windows-release/Game"]])
    assert.equal(h.model.hostFiles.value, after)
    assert.match(h.model.hostFilesNote.value ?? "", /Deleted 1 of 1/)
  })

  test("all but the newest names every entry after the first (the list is newest first)", async () => {
    const h = setup({ remote: true, remoteBuilds: true, remoteFiles: true, filesAnswer: listed })
    await h.model.refreshFiles()
    assert.deepEqual(h.model.idsToDelete("all"), ["windows-release/Game", "linux-debug/Game"])
    h.model.askDelete("all")
    await h.model.confirmDeleteNow()
    assert.deepEqual(h.deletes, [["windows-release/Game", "linux-debug/Game"]])
  })

  test("a failure of the host is shown and the list is kept", async () => {
    const h = setup({ remote: true, remoteBuilds: true, remoteFiles: true, filesAnswer: listed, deleteAnswer: new Error("A build is running") })
    await h.model.refreshFiles()
    h.model.askDelete("linux-debug/Game")
    await h.model.confirmDeleteNow()
    assert.match(h.model.hostFilesError.value ?? "", /build is running/)
    assert.equal(h.model.hostFiles.value, listed)
  })
})
