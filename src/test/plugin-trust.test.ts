import { test, describe, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  MaxPluginAnswers,
  MaxProjectFileBytes,
  MaxProjectPlugins,
  PluginQuestion,
  PluginTrust,
  PluginTrustStore,
  pluginPromptText,
  readProjectPlugins,
  reservedPluginNameReason,
  sameList,
} from "../main/plugin-trust"

const IdA = "11111111-2222-3333-4444-555555555555"
const IdB = "66666666-7777-8888-9999-aaaaaaaaaaaa"

let base: string
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "n2-plugin-trust-"))
})
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

/** A project folder under base with this project.n2proj (an object, or raw text) */
function project(name: string, file: unknown): string {
  const dir = path.join(base, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "project.n2proj"), typeof file === "string" ? file : JSON.stringify(file))
  return dir
}

const listing = (plugins: unknown, projectId: string = IdA) => ({ formatVersion: 1, name: "P", projectId, build: { plugins } })

describe("readProjectPlugins", () => {
  test("reads the id and build.plugins in order", () => {
    const dir = project("a", listing(["b", "a-1_x"], IdA.toUpperCase()))
    assert.deepEqual(readProjectPlugins(dir), { projectId: IdA, names: ["b", "a-1_x"], listError: null })
  })

  test("a project without the key, or with a null one, lists none", () => {
    for (const file of [
      { projectId: IdA },
      { projectId: IdA, build: null },
      { projectId: IdA, build: { strictFp: true } },
      { projectId: IdA, build: { plugins: null } },
      { projectId: IdA, build: { plugins: [] } },
    ]) {
      assert.deepEqual(readProjectPlugins(project("none", file)), { projectId: IdA, names: [], listError: null })
    }
  })

  test("a list the host would refuse is an error naming the key, with no names", () => {
    const bad: unknown[] = [
      { projectId: IdA, build: "text" },
      listing("a"),
      listing([1]),
      listing(["../escape"]),
      listing([""]),
      listing(["a".repeat(65)]),
      listing(["a", "A"]),
      listing(Array.from({ length: MaxProjectPlugins + 1 }, (_, i) => `p${i}`)),
    ]
    for (const file of bad) {
      const read = readProjectPlugins(project("bad", file))
      assert.deepEqual(read.names, [], JSON.stringify(file))
      assert.match(read.listError ?? "", /^build/, JSON.stringify(file))
    }
    const full = Array.from({ length: MaxProjectPlugins }, (_, i) => `p${i}`)
    assert.equal(readProjectPlugins(project("full", listing(full))).names.length, MaxProjectPlugins)
  })

  test("a missing, broken or non-object file lists nothing; a byte order mark is skipped; a huge file isn't read", () => {
    assert.deepEqual(readProjectPlugins(path.join(base, "absent")), { projectId: null, names: [], listError: null })
    for (const text of ["{", "[]", "null", "3"]) {
      assert.deepEqual(readProjectPlugins(project("broken", text)).names, [], text)
    }
    assert.deepEqual(readProjectPlugins(project("bom", "\uFEFF" + JSON.stringify(listing(["x"])))).names, ["x"])
    const huge = project("huge", JSON.stringify(listing(["x"])) + " ".repeat(MaxProjectFileBytes))
    assert.deepEqual(readProjectPlugins(huge).names, [])
    assert.match(readProjectPlugins(huge).listError ?? "", /too large/)
  })

  // Owner decision 6, as the host refuses them: the list is not used and no host gets the flag
  test("a Windows device name or a system library's name is refused, naming it and why", () => {
    for (const name of ["CON", "nul", "Com1", "LPT9", "prn", "aux", "COM0"]) {
      const read = readProjectPlugins(project("dev", listing(["fine", name])))
      assert.deepEqual(read.names, [])
      assert.match(read.listError ?? "", new RegExp(`build\\.plugins: '${name}' can't be a plugin's name: it is a Windows device name`))
    }
    for (const name of ["version", "WinMM", "dbghelp", "dxgi", "d3d11", "d3d12", "opengl32", "vulkan-1", "xinput1_3",
      "xinput1_4", "dinput8", "kernel32", "user32", "ntdll", "msvcrt", "vcruntime140", "ucrtbase", "libc", "libm",
      "libdl", "libpthread", "PhysX_64"]) {
      assert.match(reservedPluginNameReason(name) ?? "", /system or engine library/, name)
    }
    for (const name of ["console", "com10", "com", "nullable", "versions", "my-version", "kernel"]) {
      assert.equal(reservedPluginNameReason(name), null, name)
    }
    assert.deepEqual(readProjectPlugins(project("ok", listing(["console"]))).names, ["console"])
  })

  test("a projectId that isn't a UUID is no id", () => {
    assert.equal(readProjectPlugins(project("noid", listing(["x"], "mine"))).projectId, null)
  })
})

describe("PluginTrustStore", () => {
  const storeAt = () => new PluginTrustStore(path.join(base, "userData", "plugin-trust.json"))

  test("nothing is answered until recorded; the answer is kept across instances, with the list sorted", () => {
    const dir = project("a", listing(["x"]))
    assert.equal(storeAt().answerFor(dir, IdA), null)
    storeAt().record(dir, IdA, true, ["x", "b", "a-1"], new Date("2026-01-02T03:04:05Z"))
    const answer = storeAt().answerFor(dir, IdA)
    assert.equal(answer?.allowed, true)
    assert.deepEqual(answer?.plugins, ["a-1", "b", "x"])
    assert.equal(answer?.at, "2026-01-02T03:04:05.000Z")
    storeAt().record(dir, IdA, false, ["x"])
    assert.equal(storeAt().answerFor(dir, IdA)?.allowed, false)
  })

  test("the id's case doesn't matter, and the folder's spelling doesn't either", () => {
    const dir = project("a", listing(["x"]))
    storeAt().record(dir, IdA.toUpperCase(), true, ["x"])
    assert.equal(storeAt().answerFor(dir + path.sep, IdA)?.allowed, true)
    assert.equal(storeAt().answerFor(path.join(dir, "..", "a"), IdA)?.allowed, true)
  })

  test("a change of the folder asks again: a copy or a moved project has no answer", () => {
    const dir = project("a", listing(["x"]))
    const copy = project("copy", listing(["x"]))
    storeAt().record(dir, IdA, true, ["x"])
    assert.equal(storeAt().answerFor(copy, IdA), null)
    const moved = path.join(base, "moved")
    fs.renameSync(dir, moved)
    assert.equal(storeAt().answerFor(moved, IdA), null)
    assert.equal(storeAt().answerFor(dir, IdA), null, "the old folder no longer resolves")
  })

  test("a change of the project id asks again, and going back to the earlier id asks again too", () => {
    const dir = project("a", listing(["x"]))
    storeAt().record(dir, IdA, true, ["x"])
    assert.equal(storeAt().answerFor(dir, IdB), null)
    storeAt().record(dir, IdB, false, ["x"])
    assert.equal(storeAt().answerFor(dir, IdB)?.allowed, false)
    assert.equal(storeAt().answerFor(dir, IdA), null, "a folder holds one answer")
  })

  test("a missing, malformed or hand-edited file allows nothing", () => {
    const dir = project("a", listing(["x"]))
    const file = path.join(base, "userData", "plugin-trust.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const key = fs.realpathSync.native(dir)
    const storedKey = process.platform === "darwin" ? key.toLowerCase() : key
    for (const text of [
      "{",
      "[]",
      JSON.stringify({ answers: {} }),
      JSON.stringify({ answers: [null, 3, "x"] }),
      JSON.stringify({ answers: [{ projectId: IdA, key: storedKey, allowed: "false" }] }),
      JSON.stringify({ answers: [{ projectId: IdA, key: storedKey, allowed: 1 }] }),
      JSON.stringify({ answers: [{ projectId: IdA, allowed: true }] }),
      JSON.stringify({ trusted: [{ key: storedKey }] }),
    ]) {
      fs.writeFileSync(file, text)
      assert.notEqual(new PluginTrustStore(file).answerFor(dir, IdA)?.allowed, true, text)
    }
    fs.writeFileSync(file, JSON.stringify({ answers: [{ projectId: IdA, key: storedKey, allowed: true }] }))
    assert.equal(new PluginTrustStore(file).answerFor(dir, IdA)?.allowed, true, "the same record, well formed")
  })

  // Review finding: a crash while the file is written must not lose every answer
  test("the record is written to a temporary file and renamed over the old one", () => {
    const file = path.join(base, "userData", "plugin-trust.json")
    const store = new PluginTrustStore(file)
    const dir = project("a", listing(["x"]))
    store.record(dir, IdA, true, ["x"])
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["plugin-trust.json"], "no temporary file is left")
    // A write that fails leaves the answers as they were, and no temporary file
    fs.mkdirSync(PluginTrustStore.tempFile(file))
    assert.throws(() => store.record(dir, IdA, false, ["x"]))
    assert.equal(store.answerFor(dir, IdA)?.allowed, true)
    fs.rmSync(PluginTrustStore.tempFile(file), { recursive: true })
    store.record(dir, IdA, false, ["x"])
    assert.equal(store.answerFor(dir, IdA)?.allowed, false)
  })

  test("a folder that can't be resolved can't be recorded", () => {
    assert.throws(() => storeAt().record(path.join(base, "absent"), IdA, true, ["x"]), /Not a folder/)
  })

  test("the oldest answers go beyond the limit", () => {
    const store = storeAt()
    const first = project("first", listing(["x"]))
    store.record(first, IdA, true, ["x"])
    for (let i = 0; i < MaxPluginAnswers; i++) store.record(project(`p${i}`, listing(["x"])), IdA, true, ["x"])
    assert.equal(store.answerFor(first, IdA), null)
    assert.equal(store.answerFor(path.join(base, "p0"), IdA)?.allowed, true)
  })
})

describe("PluginTrust: the decision", () => {
  function setup(answers: Array<boolean | null | Error> = []) {
    const questions: PluginQuestion[] = []
    const logs: string[] = []
    const store = new PluginTrustStore(path.join(base, "userData", "plugin-trust.json"))
    const trust = new PluginTrust({
      store,
      ask: async (question) => {
        questions.push(question)
        const answer = answers.shift()
        if (answer === undefined) throw new Error("unexpected question")
        if (answer instanceof Error) throw answer
        return answer
      },
      log: (message) => logs.push(message),
    })
    return { trust, store, questions, logs }
  }

  test("a project that lists no plugin is never asked about and never gets the flag", async () => {
    const t = setup()
    const dir = project("a", { projectId: IdA })
    assert.deepEqual(await t.trust.forLaunch(dir), { flag: false, state: null })
    assert.equal(await t.trust.review(dir), null)
    assert.deepEqual(t.questions, [])
  })

  test("asked once: Allow gives the flag now and at every later launch without asking", async () => {
    const t = setup([true])
    const dir = project("a", listing(["x", "y"]))
    const expected = { flag: true, state: { plugins: ["x", "y"], answer: "allowed" } }
    assert.deepEqual(await t.trust.forLaunch(dir), expected)
    assert.deepEqual(await t.trust.forLaunch(dir), expected)
    assert.deepEqual(t.questions, [{ projectDir: dir, plugins: ["x", "y"], review: false, current: null, previous: null }])
  })

  test("declining is remembered: no flag, and no second question", async () => {
    const t = setup([false])
    const dir = project("a", listing(["x"]))
    const expected = { flag: false, state: { plugins: ["x"], answer: "declined" } }
    assert.deepEqual(await t.trust.forLaunch(dir), expected)
    assert.deepEqual(await t.trust.forLaunch(dir), expected)
    assert.equal(t.questions.length, 1)
  })

  // Owner decision 4: the answer is for the list it was given for
  test("a changed plugin list asks again, naming the list of the earlier answer; a reordered one doesn't", async () => {
    const t = setup([true, true, false])
    const dir = project("a", listing(["x", "y"]))
    await t.trust.forLaunch(dir)
    // The same names in another order: the answer holds
    project("a", listing(["y", "x"]))
    assert.deepEqual(await t.trust.forLaunch(dir), { flag: true, state: { plugins: ["y", "x"], answer: "allowed" } })
    assert.equal(t.questions.length, 1)

    // A plugin added: asked again before any flag, and the question says what the earlier answer was for
    project("a", listing(["y", "x", "added-later"]))
    fs.mkdirSync(path.join(dir, "plugins", "added-later"), { recursive: true })
    assert.deepEqual(await t.trust.forLaunch(dir), {
      flag: true,
      state: { plugins: ["y", "x", "added-later"], answer: "allowed" },
    })
    assert.equal(t.questions.length, 2)
    assert.deepEqual(t.questions[1], {
      projectDir: dir,
      plugins: ["y", "x", "added-later"],
      review: false,
      current: null,
      previous: ["x", "y"],
    })

    // A plugin removed or renamed: asked again too, and declining it there passes no flag
    project("a", listing(["x", "renamed"]))
    assert.deepEqual(await t.trust.forLaunch(dir), { flag: false, state: { plugins: ["x", "renamed"], answer: "declined" } })
    assert.deepEqual(t.questions[2].previous, ["added-later", "x", "y"])
    // A list that empties passes no flag, whatever was answered
    project("a", listing([]))
    assert.deepEqual(await t.trust.forLaunch(dir), { flag: false, state: null })
  })

  test("an Allow for another list gives no flag while the question is unanswered, and says the list changed", async () => {
    const t = setup([null])
    const dir = project("a", listing(["x"]))
    t.store.record(dir, IdA, true, ["x", "old"])
    assert.deepEqual(await t.trust.forLaunch(dir), {
      flag: false,
      state: { plugins: ["x"], answer: null, listChanged: true },
    })
    assert.deepEqual(t.questions[0].previous, ["old", "x"])
  })

  test("a library that changes is not asked about again", async () => {
    const t = setup([true])
    const dir = project("a", listing(["x"]))
    await t.trust.forLaunch(dir)
    fs.mkdirSync(path.join(dir, "plugins", "x", "bin"), { recursive: true })
    fs.writeFileSync(path.join(dir, "plugins", "x", "bin", "x.dll"), "replaced")
    assert.equal((await t.trust.forLaunch(dir)).flag, true)
    assert.equal(t.questions.length, 1)
  })

  test("sameList compares the names in any order, and exactly", () => {
    assert.ok(sameList(["b", "a"], ["a", "b"]))
    assert.ok(sameList([], []))
    assert.ok(!sameList(["a"], ["a", "b"]))
    assert.ok(!sameList(["a", "b"], ["a"]))
    assert.ok(!sameList(["A"], ["a"]))
  })

  test("a change of the id or of the folder asks again", async () => {
    const t = setup([true, false, false])
    const dir = project("a", listing(["x"]))
    await t.trust.forLaunch(dir)
    project("a", listing(["x"], IdB))
    assert.equal((await t.trust.forLaunch(dir)).flag, false)
    assert.equal((await t.trust.forLaunch(project("elsewhere", listing(["x"])))).flag, false)
    assert.equal(t.questions.length, 3)
  })

  test("a question that fails or is dismissed without an answer records nothing and passes no flag", async () => {
    const t = setup([new Error("no window"), null, true])
    const dir = project("a", listing(["x"]))
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await t.trust.forLaunch(dir), { flag: false, state: { plugins: ["x"], answer: null } })
    }
    assert.equal(t.logs.length, 1)
    assert.equal((await t.trust.forLaunch(dir)).flag, true, "asked again next time")
  })

  test("an answer that can't be saved passes no flag", async () => {
    const dir = project("a", listing(["x"]))
    const logs: string[] = []
    const trust = new PluginTrust({
      store: {
        answerFor: () => null,
        record: () => {
          throw new Error("disk full")
        },
      },
      ask: async () => true,
      log: (message) => logs.push(message),
    })
    assert.deepEqual(await trust.forLaunch(dir), { flag: false, state: { plugins: ["x"], answer: null } })
    assert.match(logs[0], /disk full/)
    assert.equal(await trust.review(dir), null)
  })

  test("an id that changed while the question was on screen has no answer", async () => {
    const dir = project("a", listing(["x"]))
    const trust = new PluginTrust({
      store: new PluginTrustStore(path.join(base, "userData", "plugin-trust.json")),
      ask: async () => {
        project("a", listing(["x"], IdB))
        return true
      },
    })
    assert.equal((await trust.forLaunch(dir)).flag, false)
  })

  test("a list that can't be used, or a project with no id, is not asked about and gets no flag", async () => {
    const t = setup()
    const bad = await t.trust.forLaunch(project("bad", listing(["../x"])))
    assert.equal(bad.flag, false)
    assert.match(bad.state?.listError ?? "", /build\.plugins/)
    assert.deepEqual(await t.trust.forLaunch(project("noid", { build: { plugins: ["x"] } })), {
      flag: false,
      state: { plugins: ["x"], answer: null },
    })
    assert.deepEqual(t.questions, [])
  })

  test("two hosts started at once share one question", async () => {
    let release: (answer: boolean) => void = () => {}
    let asked = 0
    const trust = new PluginTrust({
      store: new PluginTrustStore(path.join(base, "userData", "plugin-trust.json")),
      ask: () => {
        asked++
        return new Promise<boolean>((resolve) => (release = resolve))
      },
    })
    const dir = project("a", listing(["x"]))
    const first = trust.forLaunch(dir)
    const second = trust.forLaunch(dir)
    release(true)
    assert.equal((await first).flag, true)
    assert.equal((await second).flag, true)
    assert.equal(asked, 1)
  })

  test("two spellings of one folder share one question", async () => {
    let release: (answer: boolean) => void = () => {}
    let asked = 0
    const trust = new PluginTrust({
      store: new PluginTrustStore(path.join(base, "userData", "plugin-trust.json")),
      ask: () => {
        asked++
        return new Promise<boolean>((resolve) => (release = resolve))
      },
    })
    const dir = project("a", listing(["x"]))
    const first = trust.forLaunch(dir)
    const second = trust.forLaunch(path.join(dir, "..", "a", "."))
    release(true)
    assert.equal((await first).flag, true)
    assert.equal((await second).flag, true)
    assert.equal(asked, 1)
  })

  // Review finding: Play's question and the user's "Plugin permission..." must not both be answered, the first one last
  test("a review waits for the question on screen, then asks with what it recorded", async () => {
    const releases: Array<(answer: boolean | null) => void> = []
    const questions: PluginQuestion[] = []
    const trust = new PluginTrust({
      store: new PluginTrustStore(path.join(base, "userData", "plugin-trust.json")),
      ask: (question) => {
        questions.push(question)
        return new Promise<boolean | null>((resolve) => releases.push(resolve))
      },
    })
    const dir = project("a", listing(["x"]))
    const launch = trust.forLaunch(dir)
    const review = trust.review(dir)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(questions.length, 1, "the review is not asked while the first question is on screen")
    releases[0](false)
    assert.equal((await launch).flag, false)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(questions.length, 2)
    assert.equal(questions[1].review, true)
    assert.equal(questions[1].current, "declined", "the review shows the answer just given")
    // A launch while the review is on screen waits for it too, and follows it
    const later = trust.forLaunch(dir)
    releases[1](true)
    assert.equal((await review)?.flag, true)
    assert.equal((await later).flag, true)
    assert.equal(questions.length, 2)
  })

  test("review changes the answer both ways, and Cancel leaves it", async () => {
    const t = setup([false, true, null, false])
    const dir = project("a", listing(["x"]))
    await t.trust.forLaunch(dir)
    assert.equal((await t.trust.review(dir))?.flag, true)
    assert.equal(await t.trust.review(dir), null)
    assert.equal((await t.trust.forLaunch(dir)).flag, true)
    assert.equal((await t.trust.review(dir))?.flag, false)
    assert.equal((await t.trust.forLaunch(dir)).flag, false)
    assert.deepEqual(
      t.questions.map((q) => q.current),
      [null, "declined", "allowed", "allowed"]
    )
    assert.deepEqual(
      t.questions.map((q) => q.review),
      [false, true, true, true]
    )
  })

  test("a review after the list changed shows no current answer and names the earlier list", async () => {
    const t = setup([true, false])
    const dir = project("a", listing(["x"]))
    await t.trust.forLaunch(dir)
    project("a", listing(["x", "y"]))
    assert.equal((await t.trust.review(dir))?.flag, false)
    assert.equal(t.questions[1].current, null)
    assert.equal(t.questions[1].review, true, "still a review: it has a Cancel")
    assert.deepEqual(t.questions[1].previous, ["x"])
  })
})

describe("the question's words", () => {
  test("name the folder and the plugins, what allowing means, and how long the answer holds", () => {
    const text = pluginPromptText({ projectDir: "C:\\games\\p", plugins: ["fast", "paths"], review: false, current: null, previous: null })
    assert.match(text.message, /2 native plugins/)
    assert.match(text.detail, /C:\\games\\p/)
    assert.match(text.detail, /fast\n {2}paths/)
    assert.match(text.detail, /full rights, outside the script sandbox/)
    assert.match(text.detail, /asked again when the list changes, not when the library files do/)
    assert.ok(!text.detail.includes("Now:"))
    assert.ok(!text.detail.includes("changed since"))
  })

  test("a list that changed says what the earlier answer was for", () => {
    const text = pluginPromptText({ projectDir: "/p", plugins: ["a", "b"], review: false, current: null, previous: ["a"] })
    assert.match(text.detail, /The plugin list changed since your last answer, which was for: a\./)
  })

  test("a review says the current answer; a long list is cut", () => {
    const names = Array.from({ length: 20 }, (_, i) => `p${i}`)
    const text = pluginPromptText({ projectDir: "/p", plugins: names, review: true, current: "declined", previous: null })
    assert.match(text.detail, /Now: not allowed/)
    assert.match(text.detail, /and 4 more/)
    assert.match(
      pluginPromptText({ projectDir: "/p", plugins: ["one"], review: false, current: null, previous: null }).message,
      /1 native plugin\. Allow it/
    )
  })
})
