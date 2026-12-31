// The Profiler panel's recordings: record and stop, the frames, the timeline of one frame with a lane per thread, the table
// of scopes, the counters, and a comparison with an older profile. What it shows is ProfileModel's (profile-state.ts).
import { useEffect, useMemo, useRef, useState } from "preact/hooks"
import { computed } from "@preact/signals"
import type { ProfileCounterSeries, ProfileFrameScope, ProfileLane, ProfileLevel, ProfileObject, ProfileScope } from "../protocol/profile"
import { ProfilerCapability } from "../protocol/profile"
import { formatBytes } from "../protocol/engine-stats"
import type { EditorStore } from "./store"
import {
  DefaultProfileFrames,
  DefaultSlowMs,
  MaxProfileFrames,
  ProfileModel,
  ScopeGroups,
  groupOf,
  visibleScopes,
  zoomed,
  type OpenProfile,
  type SortKey,
  type TimeWindow,
} from "./profile-state"
import { Empty, useApp, type AppState } from "./ui"

const ms = (value: number): string => (value === 0 ? "0 ms" : `${value.toFixed(value < 0.1 ? 4 : value < 10 ? 2 : 1)} ms`)
const isScript = (source: string | null): source is string => source !== null && /^res:\/\/.+\.lua(:\d+)?$/.test(source)

/** What the view does outside itself */
export interface ProfileActions {
  /** Opens a script in the editor */
  openScript(path: string): void
  /** Selects an object of the open scene; false when it is not in it (the game made it) */
  selectObject(id: string): boolean
}

export function ProfileView(props: { model: ProfileModel; actions: ProfileActions }) {
  const { model, actions } = props
  const open = model.open.value
  const error = model.error.value
  const note = model.note.value
  return (
    <div class="profile">
      <Recorder model={model} />
      {error !== null && <p class="profile-error" role="alert">{error}</p>}
      {note !== null && <p class="detail" role="status">{note}</p>}
      {open === null ? (
        <Empty>
          {model.blockedReason ?? "Record says where the time of each frame goes: by script and callback, component, system and part of the engine."}
        </Empty>
      ) : (
        <>
          <Heading model={model} open={open} />
          <Frames model={model} open={open} />
          <Timeline model={model} actions={actions} />
          <Comparison model={model} actions={actions} />
          <ScopeTable model={model} actions={actions} />
          <Functions open={open} actions={actions} />
          <Counters open={open} frame={model.frame.value} />
        </>
      )}
    </div>
  )
}

function Recorder(props: { model: ProfileModel }) {
  const { model } = props
  const [frames, setFrames] = useState(DefaultProfileFrames)
  const [slow, setSlow] = useState(false)
  const [slowMs, setSlowMs] = useState(DefaultSlowMs)
  const [level, setLevel] = useState<ProfileLevel>("detailed")
  const status = model.status.value
  const busy = status !== "idle"
  const blocked = model.blockedReason
  return (
    <div class="profile-recorder" role="group" aria-label="Recording">
      {busy ? (
        <button onClick={() => model.stop()} disabled={status !== "recording"}>Stop</button>
      ) : (
        <button onClick={() => void model.record({ frames, slowerThanMs: slow ? slowMs : null, level })} disabled={blocked !== null} title={blocked ?? "Records the running game"}>
          Record
        </button>
      )}
      <label>
        <input type="number" min={1} max={MaxProfileFrames} value={frames} disabled={busy} onInput={(e) => setFrames(Number(e.currentTarget.value) || DefaultProfileFrames)} /> frames
      </label>
      <label title="Ends the recording at the first such frame, keeps the ones before it and pauses the game">
        <input type="checkbox" checked={slow} disabled={busy} onChange={(e) => setSlow(e.currentTarget.checked)} /> pause at a frame over
      </label>
      <label>
        <input type="number" min={0.1} step={0.1} aria-label="Slow frame, in milliseconds" value={slowMs} disabled={busy || !slow} onInput={(e) => setSlowMs(Number(e.currentTarget.value) || DefaultSlowMs)} /> ms
      </label>
      <label title="Lua functions: also samples which function of a script the time goes to. Frame sections only: costs less, for a game with very many scopes">
        Detail{" "}
        <select value={level} disabled={busy} onChange={(e) => setLevel(e.currentTarget.value as ProfileLevel)}>
          <option value="detailed">every scope</option>
          <option value="functions">Lua functions too</option>
          <option value="summary">frame sections only</option>
        </select>
      </label>
      <span class="profile-status" role="status">
        {status === "recording" ? `Recording: ${model.recorded.value} frames` : status === "reading" ? "Reading the profile..." : ""}
      </span>
      <button class="secondary" disabled={busy} onClick={() => void model.openFile()}>Open...</button>
      <button class="secondary" disabled={busy || model.open.value === null} onClick={() => void model.save()}>Save...</button>
    </div>
  )
}

function Heading(props: { model: ProfileModel; open: OpenProfile }) {
  const { model, open } = props
  const { frames, bottleneck, warnings } = open.report
  const before = model.before.value
  return (
    <>
      <div class="profile-heading">
        <strong>{open.name}</strong>
        <span>
          {frames.count} frames: {ms(frames.workMs.avg)} on average, 95% under {ms(frames.workMs.p95)}, longest {ms(frames.workMs.max)}
        </span>
        <span class="profile-buttons">
          <button class="secondary" onClick={() => model.keepAsBefore()} disabled={before === open} title="The next recording is compared with this one">
            Compare the next one with this
          </button>
          <button class="secondary" onClick={() => void model.compareWithFile()}>Compare with a file...</button>
        </span>
      </div>
      <ul class="profile-warnings" aria-label="About this profile">
        {warnings.map((text) => <li key={text}>{text}</li>)}
        <li>{bottleneck.why}</li>
      </ul>
    </>
  )
}

/** A bar for each frame; a click, or the arrow keys, choose the one the timeline shows */
function Frames(props: { model: ProfileModel; open: OpenProfile }) {
  const { model, open } = props
  const frames = open.capture.frames
  const top = open.report.frames.workMs.max || 1
  const selected = model.frame.value
  // More frames than pixels: each bar is the longest of its frames
  const per = Math.max(1, Math.ceil(frames.length / 600))
  const bars = useMemo(() => {
    const all = []
    for (let first = 0; first < frames.length; first += per) {
      let longest = first
      for (let i = first; i < Math.min(frames.length, first + per); i++) if (frames[i].workMs > frames[longest].workMs) longest = i
      all.push(longest)
    }
    return all
  }, [frames, per])
  const current = Math.floor(selected / per)
  return (
    <div class="profile-frames">
      <div
        class="profile-bars"
        role="slider"
        tabIndex={0}
        aria-label="Frame"
        aria-valuemin={frames[0].number}
        aria-valuemax={frames[frames.length - 1].number}
        aria-valuenow={frames[selected].number}
        aria-valuetext={`Frame ${frames[selected].number}, ${ms(frames[selected].workMs)}`}
        onKeyDown={(e) => {
          const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0
          if (by === 0) return
          e.preventDefault()
          e.stopPropagation()
          model.selectFrame(selected + by)
        }}
      >
        {bars.map((index, i) => (
          <span key={index} class={i === current ? "bar selected" : "bar"} title={`Frame ${frames[index].number}: ${ms(frames[index].workMs)}`} onClick={() => model.selectFrame(index)}>
            <span style={{ height: `${Math.max(2, (frames[index].workMs / top) * 100)}%` }} />
          </span>
        ))}
      </div>
      <div class="profile-axis" aria-hidden="true">
        <span>{ms(top)}</span>
        <span>0</span>
      </div>
    </div>
  )
}

const RowHeight = 17

function Timeline(props: { model: ProfileModel; actions: ProfileActions }) {
  const { model, actions } = props
  const open = model.open.value!
  const frame = open.capture.frames[model.frame.value]
  const lanes = model.lanes.value
  const end = Math.max(0.01, frame.endMs - frame.beginMs, ...lanes.flatMap((lane) => lane.scopes.filter((s) => s.depth === 0).map((s) => s.beginMs + s.totalMs)))
  const [window, setWindow] = useState<TimeWindow>({ from: 0, to: end })
  const [picked, setPicked] = useState<ProfileFrameScope | null>(null)
  useEffect(() => {
    setWindow({ from: 0, to: end })
    setPicked(null)
  }, [frame, end])
  const busy = lanes.filter((lane) => lane.scopes.length > 0)
  const gpu = busy.some((lane) => lane.kind === "gpu")
  return (
    <section class="profile-timeline" aria-label="Timeline">
      <div class="profile-row">
        <strong>Frame {frame.number}</strong>
        <span>{ms(frame.workMs)}</span>
        <button class="secondary" aria-label="Zoom in" onClick={() => setWindow(zoomed(window, 0.5, end))}>+</button>
        <button class="secondary" aria-label="Zoom out" onClick={() => setWindow(zoomed(window, 2, end))}>−</button>
        <button class="secondary" onClick={() => setWindow({ from: 0, to: end })}>Whole frame</button>
        <ul class="profiler-legend" aria-label="Colours">
          {ScopeGroups.map((group) => (
            <li key={group.id}><span class={`swatch scope-${group.id}`} aria-hidden="true" />{group.label}</li>
          ))}
        </ul>
      </div>
      {busy.map((lane, i) => (
        <Lane key={`${i} ${lane.name}`} lane={lane} window={window} end={end} picked={picked} onWindow={setWindow} onPick={setPicked} />
      ))}
      <div class="profile-lane" aria-hidden="true">
        <span class="lane-name" />
        <div class="profile-ticks"><span>{ms(window.from)}</span><span>{ms((window.from + window.to) / 2)}</span><span>{ms(window.to)}</span></div>
      </div>
      {!gpu && <p class="detail">No GPU lane: this profile has no GPU times.</p>}
      {picked && (
        <p class="profile-picked" role="status">
          <Name name={picked.name} source={picked.source} actions={actions} /> {ms(picked.totalMs)}, of which {ms(picked.selfMs)} its own
          {picked.calls > 1 && `, ${picked.calls} calls`}
          {picked.allocatedBytes > 0 && `, ${formatBytes(picked.allocatedBytes)} allocated`}{" "}
          <ObjectLink object={picked.object} actions={actions} />{" "}
          <button class="secondary" onClick={() => setWindow(zoomed({ from: picked.beginMs, to: picked.beginMs + Math.max(0.005, picked.totalMs) }, 1.05, end))}>Zoom to it</button>
        </p>
      )}
    </section>
  )
}

function Lane(props: {
  lane: ProfileLane & { scopes: ProfileFrameScope[] }
  window: TimeWindow
  end: number
  picked: ProfileFrameScope | null
  onWindow(window: TimeWindow): void
  onPick(scope: ProfileFrameScope): void
}) {
  const { lane, window, end } = props
  const { shown, tooNarrow } = useMemo(() => visibleScopes(lane.scopes, window), [lane, window])
  const depth = shown.reduce((most, scope) => Math.max(most, scope.depth), 0)
  const span = window.to - window.from
  const area = useRef<HTMLDivElement>(null)
  // The wheel zooms with Ctrl held; a plain wheel scrolls the panel. Preact's own listener is passive, so it is added here
  const latest = useRef(props)
  latest.current = props
  useEffect(() => {
    const element = area.current
    if (!element) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const box = element.getBoundingClientRect()
      const now = latest.current
      const at = now.window.from + ((e.clientX - box.left) / Math.max(1, box.width)) * (now.window.to - now.window.from)
      now.onWindow(zoomed(now.window, e.deltaY > 0 ? 1.25 : 0.8, now.end, at))
    }
    element.addEventListener("wheel", onWheel, { passive: false })
    return () => element.removeEventListener("wheel", onWheel)
  }, [])
  return (
    <div class="profile-lane">
      <span class="lane-name" title={lane.name}>
        {lane.name || "Thread"}
        {tooNarrow > 0 && <small> {tooNarrow} too short to draw: zoom in</small>}
      </span>
      <div class="lane-scopes" ref={area} role="group" aria-label={lane.name || "Thread"} style={{ height: `${(depth + 1) * RowHeight}px` }}>
        {shown.map((scope, i) => {
          const from = Math.max(window.from, scope.beginMs)
          const to = Math.min(window.to, scope.beginMs + scope.totalMs)
          return (
            <button
              key={i}
              class={`scope scope-${groupOf(scope.category)}${scope === props.picked ? " picked" : ""}`}
              tabIndex={-1}
              style={{ left: `${((from - window.from) / span) * 100}%`, width: `${((to - from) / span) * 100}%`, top: `${scope.depth * RowHeight}px` }}
              title={`${scope.name}\n${ms(scope.totalMs)}, of which ${ms(scope.selfMs)} its own${scope.object ? `\n${scope.object.name}` : ""}`}
              onClick={() => props.onPick(scope)}
              onDblClick={() => props.onWindow(zoomed({ from: scope.beginMs, to: scope.beginMs + Math.max(0.005, scope.totalMs) }, 1.05, end))}
            >
              {scope.name}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Name(props: { name: string; source: string | null; actions: ProfileActions }) {
  const { name, source, actions } = props
  if (!isScript(source)) return <span title={source ?? undefined}>{name}</span>
  return (
    <button class="link" title={`Open ${source}`} onClick={() => actions.openScript(source.replace(/:\d+$/, ""))}>{name}</button>
  )
}

function ObjectLink(props: { object: ProfileObject | null; actions: ProfileActions }) {
  const [missing, setMissing] = useState(false)
  if (!props.object) return null
  const { id, name } = props.object
  return missing ? (
    <span title="The game made it: the open scene has no such object">{name}</span>
  ) : (
    <button class="link" title="Select it in the scene" onClick={() => setMissing(!props.actions.selectObject(id))}>{name}</button>
  )
}

const Columns: ReadonlyArray<{ key: SortKey; label: string; title: string; show(row: ProfileScope): string }> = [
  { key: "selfMs", label: "Self", title: "Its own time a frame, without the scopes inside it", show: (r) => ms(r.selfMs) },
  { key: "totalMs", label: "Total", title: "With the scopes inside it", show: (r) => ms(r.totalMs) },
  { key: "callsPerFrame", label: "Calls", title: "A frame", show: (r) => String(Math.round(r.callsPerFrame * 100) / 100) },
  { key: "maxFrameMs", label: "Worst frame", title: "Its total time in the frame where that was most", show: (r) => ms(r.maxFrameMs) },
  { key: "allocatedBytes", label: "Allocated", title: "By Lua, a frame: much of it makes the garbage collector run", show: (r) => (r.allocatedBytes > 0 ? formatBytes(r.allocatedBytes) : "") },
]
const FirstRows = 25

function ScopeTable(props: { model: ProfileModel; actions: ProfileActions }) {
  const { model, actions } = props
  const [all, setAll] = useState(false)
  const rows = model.rows.value
  const sort = model.sort.value
  const threads = rows.some((row) => row.thread !== "main")
  const header = (key: SortKey, label: string, title: string) => (
    <th key={key} scope="col" aria-sort={sort.key === key ? (sort.ascending ? "ascending" : "descending") : "none"}>
      <button class="link" title={title} onClick={() => model.sortBy(key)}>{label}{sort.key === key ? (sort.ascending ? " ▲" : " ▼") : ""}</button>
    </th>
  )
  return (
    <section aria-label="Scopes">
      <div class="profile-row">
        <strong>Scopes</strong>
        <label><input type="radio" name="profile-range" checked={!model.oneFrame.value} onChange={() => (model.oneFrame.value = false)} /> average of all frames</label>
        <label><input type="radio" name="profile-range" checked={model.oneFrame.value} onChange={() => (model.oneFrame.value = true)} /> this frame</label>
        <input type="search" aria-label="Filter scopes" placeholder="Filter by name, script or kind" value={model.filter.value} onInput={(e) => (model.filter.value = e.currentTarget.value)} />
      </div>
      <table class="profile-table" aria-label="Scopes">
        <thead>
          <tr>
            {header("name", "Scope", "Name")}
            {Columns.map((c) => header(c.key, c.label, c.title))}
            {threads && <th scope="col">Thread</th>}
            <th scope="col">Longest call</th>
          </tr>
        </thead>
        <tbody>
          {(all ? rows : rows.slice(0, FirstRows)).map((row) => (
            <tr key={`${row.thread} ${row.category} ${row.source} ${row.scope}`}>
              <th scope="row"><span class={`swatch scope-${groupOf(row.category)}`} aria-hidden="true" /><Name name={row.name} source={row.source} actions={actions} /></th>
              {Columns.map((c) => <td key={c.key}>{c.show(row)}</td>)}
              {threads && <td>{row.thread}</td>}
              <td>{ms(row.longestCallMs)} <ObjectLink object={row.longestCallObject} actions={actions} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p class="detail">No scope matches.</p>}
      {!all && rows.length > FirstRows && <button class="secondary" onClick={() => setAll(true)}>Show all {rows.length}</button>}
    </section>
  )
}

const percent = (part: number): string => `${Math.round(part * 100)}%`

/** What the samples say of the time inside the callbacks; null for a capture without them */
function Functions(props: { open: OpenProfile; actions: ProfileActions }) {
  const rows = props.open.report.functions
  if (!rows) return null
  return (
    <section aria-label="Lua functions">
      <div class="profile-row"><strong>Lua functions</strong> <span class="detail">sampled every 1,000 instructions: shares, not exact times</span></div>
      {rows.length === 0 ? (
        <p class="detail">No callback ran long enough for a sample.</p>
      ) : (
        <table class="profile-table" aria-label="Lua functions">
          <thead><tr><th scope="col">Function</th><th scope="col">Self</th><th scope="col">Of its callback</th><th scope="col">Mostly at</th><th scope="col">Callback</th></tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.callback} ${row.source} ${row.line}`}>
                <th scope="row"><Name name={row.name} source={row.source} actions={props.actions} /> <small>line {row.line}</small></th>
                <td>{ms(row.selfMs)}</td>
                <td>{percent(row.share)}</td>
                <td>{row.hotLine === null ? "" : `line ${row.hotLine} (${percent(row.hotLineShare)})`}</td>
                <td>{row.callback}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function Comparison(props: { model: ProfileModel; actions: ProfileActions }) {
  const { model, actions } = props
  const before = model.before.value
  const result = model.comparison.value
  if (!before) return null
  const change = (c: { changeMs: number; changePercent: number | null; significant: boolean }): string =>
    c.significant ? `${c.changeMs > 0 ? "+" : "−"}${ms(Math.abs(c.changeMs))}${c.changePercent === null ? "" : ` (${c.changePercent > 0 ? "+" : "−"}${Math.abs(c.changePercent).toFixed(0)}%)`}` : "within the noise"
  const kind = (c: { changeMs: number; significant: boolean }): string => (!c.significant ? "same" : c.changeMs > 0 ? "slower" : "faster")
  return (
    <section class="profile-comparison" aria-label="Comparison">
      <div class="profile-row">
        <strong>Compared with {before.name}</strong>
        <button class="secondary" onClick={() => model.endComparison()}>End</button>
      </div>
      {result === null ? (
        <p class="detail">Change something and record again: the change shows here.</p>
      ) : (
        <>
          <table class="profile-table" aria-label="Changes">
            <thead><tr><th scope="col">Own time a frame</th><th scope="col">Before</th><th scope="col">Now</th><th scope="col">Change</th></tr></thead>
            <tbody>
              <tr>
                <th scope="row">Frame</th><td>{ms(result.frame.beforeMs)}</td><td>{ms(result.frame.afterMs)}</td>
                <td class={kind(result.frame)}>{change(result.frame)}</td>
              </tr>
              {result.scopes.filter((row) => row.self.significant).slice(0, 12).map((row) => (
                <tr key={`${row.thread} ${row.category} ${row.source} ${row.scope}`}>
                  <th scope="row"><Name name={row.name} source={row.source} actions={actions} /></th>
                  <td>{row.status === "new" ? "none" : ms(row.self.beforeMs)}</td><td>{row.status === "gone" ? "none" : ms(row.self.afterMs)}</td>
                  <td class={kind(row.self)}>{change(row.self)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {result.warnings.map((text) => <p class="detail" key={text}>{text}</p>)}
        </>
      )}
    </section>
  )
}

const plainNumber = (value: number): string => (Math.abs(value) >= 1000 ? Math.round(value).toLocaleString("en-US") : String(Math.round(value * 100) / 100))

function Counters(props: { open: OpenProfile; frame: number }) {
  if (props.open.counters.length === 0) return null
  return (
    <section aria-label="Counters">
      <div class="profile-row"><strong>Counters</strong></div>
      <div class="profile-counters">
        {props.open.counters.map((counter) => <Counter key={`${counter.category} ${counter.name}`} counter={counter} open={props.open} frame={props.frame} />)}
      </div>
    </section>
  )
}

/** One counter over the frames; the pointer reads a frame's value, else the chosen frame's is shown */
function Counter(props: { counter: ProfileCounterSeries; open: OpenProfile; frame: number }) {
  const { counter, open } = props
  // The engine names its byte counters so
  const bytes = counter.name.endsWith(" (bytes)")
  const number = bytes ? formatBytes : plainNumber
  const [hover, setHover] = useState<number | null>(null)
  const last = Math.max(1, open.capture.frames.length - 1)
  const span = counter.max - counter.min || 1
  const points = useMemo(() => {
    const step = Math.max(1, Math.floor(counter.series.length / 400))
    return counter.series.filter((_, i) => i % step === 0 || i === counter.series.length - 1).map(([frame, value]) => `${((frame / last) * 300).toFixed(1)},${(38 - ((value - counter.min) / span) * 36).toFixed(1)}`).join(" ")
  }, [counter, last, span])
  const at = hover ?? props.frame
  // A counter need not be set in every frame: the value is the last one before
  const value = counter.series.reduce<number | null>((found, [frame, v]) => (frame <= at ? v : found), null)
  const x = (at / last) * 300
  return (
    <figure>
      <figcaption>
        <span>{bytes ? counter.name.slice(0, -8) : counter.name}</span>
        <span>{value === null ? "" : number(value)}</span>
      </figcaption>
      <svg
        viewBox="0 0 300 40"
        preserveAspectRatio="none"
        role="img"
        aria-label={`${counter.name}: ${number(counter.avg)} on average, ${number(counter.min)} to ${number(counter.max)}`}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          setHover(Math.round(Math.min(1, Math.max(0, (e.clientX - box.left) / Math.max(1, box.width))) * last))
        }}
        onMouseLeave={() => setHover(null)}
      >
        <polyline points={points} vector-effect="non-scaling-stroke" />
        <line x1={x} x2={x} y1={0} y2={40} vector-effect="non-scaling-stroke" />
      </svg>
      <small>
        {hover !== null ? `frame ${open.capture.frames[hover].number}` : `${number(counter.min)} to ${number(counter.max)}, average ${number(counter.avg)}`}
      </small>
    </figure>
  )
}

// A recording outlives the panel, which is unmounted while hidden: one model for each editor
const models = new WeakMap<EditorStore, ProfileModel>()

function modelOf(app: AppState): ProfileModel {
  const { store, play } = app
  let model = models.get(store)
  if (!model) {
    model = new ProfileModel({
      live: computed(() => play.live.value),
      supported: computed(() => store.serverInfo.value?.capabilities.includes(ProfilerCapability) === true),
      start: (options) => window.play.startProfile(options),
      stop: () => window.play.stopProfile(),
      info: () => window.play.getProfileInfo(),
      download: () => window.play.downloadProfile(),
      pauseGame: () => window.play.setPaused(true),
      save: (bytes, name) => window.profile.save(bytes, name),
      open: () => window.profile.open(),
    })
    models.set(store, model)
  }
  return model
}

/** The recordings of the running game, over the page's API */
export function Recordings() {
  const app = useApp()
  const actions: ProfileActions = {
    openScript: (path) => void app.assets.openText(path).catch((e) => app.store.reportError("Failed to open the script", e)),
    selectObject: (id) => {
      if (!app.hierarchy.tree.value.nodes.has(id)) return false
      app.hierarchy.reveal(id)
      return true
    },
  }
  return <ProfileView model={modelOf(app)} actions={actions} />
}
