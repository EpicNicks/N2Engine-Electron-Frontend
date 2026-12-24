// The clips of an Animator in the inspector, shown in the scene view without changing the scene (protocol 1.51.0). The host
// poses the objects for its picture alone; the slider and Play only say which moment that is.
import { useEffect, useRef, useState } from "preact/hooks"
import { AnimatorType, hostHasAnimations, nextMoment } from "../protocol/animations"
import type { AnimationClipInfo } from "../protocol/protocol.generated"
import type { ComponentView } from "./inspector-state"
import { useApp } from "./ui"

/** How often a playing preview asks for its next moment; one that the host has not answered yet is waited for */
export const PreviewStepMs = 33

export function AnimationSection({ view }: { view: ComponentView }) {
  return view.type === AnimatorType ? <AnimationBody view={view} /> : null
}

function AnimationBody({ view }: { view: ComponentView }) {
  const { store, scene, inspector, play } = useApp()
  const entityId = scene.selectedId.value
  // While a game plays the scene view shows the game
  const asks = !play.live.value && entityId !== null && hostHasAnimations(store.serverInfo.value?.protocolVersion)
  const listed = JSON.stringify(inspector.valuesOf(view)._clips ?? null)
  const assets = inspector.assets.value
  const [clips, setClips] = useState<AnimationClipInfo[]>([])
  const [name, setName] = useState("")
  const [time, setTime] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [shown, setShown] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const clip = clips.find((one) => one.name === name) ?? clips[0]

  useEffect(() => {
    if (!asks) return setClips([])
    let stale = false
    window.engine.getAnimations(entityId, view.id).then(
      (info) => {
        if (!stale) setClips(info.clips)
      },
      () => {
        if (!stale) setClips([])
      }
    )
    return () => {
      stale = true
    }
  }, [asks, entityId, view.id, listed, assets])

  // The preview goes with the selection, and before a game starts
  const showing = useRef(false)
  const end = () => {
    if (!showing.current) return
    showing.current = false
    window.engine.previewAnimation("", "", "", 0).catch(() => {})
  }
  useEffect(() => {
    return () => {
      end()
      setPlaying(false)
      setShown(false)
      setTime(0)
      setProblem(null)
    }
  }, [asks, entityId, view.id])

  const show = async (which: string, at: number): Promise<boolean> => {
    if (entityId === null) return false
    showing.current = true
    setShown(true)
    setTime(at)
    try {
      await window.engine.previewAnimation(entityId, view.id, which, at)
      setProblem(null)
      return true
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e))
      return false
    }
  }

  const duration = clip?.duration ?? 0
  const playingName = clip?.name
  const now = useRef(0)
  now.current = time
  useEffect(() => {
    if (!playing || playingName === undefined) return
    let busy = false
    let last = performance.now()
    const timer = setInterval(async () => {
      if (busy) return
      busy = true
      const at = performance.now()
      const shownNow = await show(playingName, nextMoment(now.current, (at - last) / 1000, duration))
      last = at
      busy = false
      if (!shownNow) setPlaying(false)
    }, PreviewStepMs)
    return () => clearInterval(timer)
  }, [playing, playingName, duration, entityId, view.id])

  if (!asks || clip === undefined) return null
  return (
    <section class="animation-section" aria-label="Preview">
      <div class="animation-row">
        <select
          aria-label="Clip"
          value={clip.name}
          onChange={(e) => {
            const next = e.currentTarget.value
            setName(next)
            setTime(0)
            if (shown) void show(next, 0)
          }}
        >
          {clips.map((one, i) => (
            <option value={one.name} key={i}>
              {one.name}
            </option>
          ))}
        </select>
        <button class="secondary" onClick={() => setPlaying(!playing)}>
          {playing ? "Pause" : "Play"}
        </button>
        <button
          class="secondary"
          disabled={!shown}
          title="Show the objects where they are in the scene"
          onClick={() => {
            setPlaying(false)
            setShown(false)
            setTime(0)
            end()
          }}
        >
          Stop
        </button>
      </div>
      <div class="animation-row">
        <input
          type="range"
          aria-label="Time"
          min={0}
          max={duration}
          step="any"
          value={time}
          onInput={(e) => {
            setPlaying(false)
            void show(clip.name, Number(e.currentTarget.value))
          }}
        />
        <span class="detail">
          {time.toFixed(2)} / {duration.toFixed(2)} s
        </span>
      </div>
      {problem !== null && <div class="field-error">{problem}</div>}
    </section>
  )
}
