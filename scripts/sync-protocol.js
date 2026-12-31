// Regenerates the protocol files from the engine's protocol.json, so none is edited by hand:
// - src/protocol/protocol.generated.ts: the engine's TypeScript generator (ids, types and codecs), run with --out
// - src/protocol/test-vectors.json: the engine's golden vectors, copied (the codec tests check the codecs against them)
// - src/protocol/profile-analysis.generated.ts and profile-example.generated.ts: what n2build works out from a profiler capture
//   (tools/n2build/lib), and the captures its tests make, copied, so the editor, the bridge and the command line agree
// CI runs this against the engine commit in engine-ref.txt and fails if any of them changes.
//
// Usage: npm run sync-protocol [-- <path to the N2Engine repo>]  (default: N2ENGINE_DIR, else ../N2Engine)
// Python: PYTHON if set, else python (python3 off Windows), falling back to the py launcher on Windows
const { spawnSync } = require("child_process")
const path = require("path")
const fs = require("fs")

const engineDir = path.resolve(process.argv[2] || process.env.N2ENGINE_DIR || path.join(__dirname, "..", "..", "N2Engine"))
const protocolDir = path.join(engineDir, "editor-server", "protocol")
const generator = path.join(protocolDir, "generators", "generate_typescript.py")
const vectorsSource = path.join(protocolDir, "test-vectors.json")

const outputDir = path.resolve(__dirname, "..", "src", "protocol")
const codecsPath = path.join(outputDir, "protocol.generated.ts")
const vectorsPath = path.join(outputDir, "test-vectors.json")

for (const required of [generator, vectorsSource]) {
  if (!fs.existsSync(required)) {
    console.error(`No ${path.basename(required)} in ${path.dirname(required)} (pass the N2Engine repo path, or set N2ENGINE_DIR)`)
    process.exit(1)
  }
}

/** Whether the file exists with CRLF line endings */
const isCrlf = (file) => fs.existsSync(file) && fs.readFileSync(file, "utf-8").includes("\r\n")

// The line endings each file had before this run: git may have checked it out with either, and a sync on any OS
// must change only what the protocol changed. Recorded first, since the generator rewrites a changed file with LF.
const codecsCrlf = isCrlf(codecsPath)
const vectorsCrlf = isCrlf(vectorsPath)

/** Writes text with the given line endings, leaving the file alone when it already holds exactly that */
function writeWithLineEndings(file, text, crlf) {
  const lf = text.replace(/\r\n/g, "\n")
  const wanted = crlf ? lf.replace(/\n/g, "\r\n") : lf
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf-8") !== wanted) {
    fs.writeFileSync(file, wanted)
  }
}

const candidates = process.env.PYTHON
  ? [[process.env.PYTHON]]
  : process.platform === "win32"
    ? [["python"], ["py", "-3"]]
    : [["python3"], ["python"]]

// Exit code 9009 is Windows' "command not found", which the Microsoft Store's python alias stub also returns
const NotFound = 9009

// The generator writes LF, and leaves a file alone whose content is unchanged (ignoring line endings)
let result = null
for (const [command, ...args] of candidates) {
  // -B: leave no __pycache__ in the engine repo
  result = spawnSync(command, [...args, "-B", generator, "--out", codecsPath], { stdio: "inherit" })
  if (!result.error && result.status !== NotFound) break
  console.warn(`${[command, ...args].join(" ")} isn't available${result.error ? `: ${result.error.message}` : ""}`)
  result = null
}

if (result === null) {
  console.error("No Python found (set PYTHON to its path)")
  process.exit(1)
}
if (result.status !== 0) {
  process.exit(result.status ?? 1)
}

writeWithLineEndings(codecsPath, fs.readFileSync(codecsPath, "utf-8"), codecsCrlf)
writeWithLineEndings(vectorsPath, fs.readFileSync(vectorsSource, "utf-8"), vectorsCrlf)
console.log(`Copied ${vectorsSource} to ${vectorsPath}`)

// Plain JavaScript without imports: as TypeScript that is not checked it goes through tsc and esbuild alike.
// src/protocol/profile.ts gives it types.
for (const name of ["profile-analysis", "profile-example"]) {
  const source = path.join(engineDir, "tools", "n2build", "lib", `${name}.mjs`)
  const target = path.join(outputDir, `${name}.generated.ts`)
  if (!fs.existsSync(source)) {
    console.error(`No ${path.basename(source)} in ${path.dirname(source)}: this engine has no profiler`)
    process.exit(1)
  }
  const note = `// @ts-nocheck\n// Copied from the engine's tools/n2build/lib/${name}.mjs by scripts/sync-protocol.js: do not edit it here\n`
  writeWithLineEndings(target, note + fs.readFileSync(source, "utf-8"), isCrlf(target))
  console.log(`Copied ${source} to ${target}`)
}
