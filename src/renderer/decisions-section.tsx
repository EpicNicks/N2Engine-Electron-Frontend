// What a script decides with, in the inspector while a game plays (protocol 1.50.0): the state each StateMachine is in, and
// what each node of a BehaviourTree said last. It asks the play host, and shows nothing for a script that has none.
import { useEffect, useState } from "preact/hooks"
import { hostHasDecisions, nodeDepths } from "../protocol/decisions"
import type { DecisionInfo, DecisionNode } from "../protocol/protocol.generated"
import { LuaComponentType, type ComponentView } from "./inspector-state"
import { useApp } from "./ui"

export const DecisionsPollMs = 250

const StatusMarks: Readonly<Record<string, string>> = { running: "\u25b6", success: "\u2713", failure: "\u2715" }

export function DecisionsSection({ view }: { view: ComponentView }) {
  return view.type === LuaComponentType ? <DecisionsBody view={view} /> : null
}

function DecisionsBody({ view }: { view: ComponentView }) {
  const { store, play, inspector } = useApp()
  const game = play.live.value ? play.state.value.launch : null
  const entityId = inspector.entityId.value
  const asks = game !== null && entityId !== null && hostHasDecisions(store.serverInfo.value?.protocolVersion)
  const [decisions, setDecisions] = useState<DecisionInfo[]>([])

  useEffect(() => {
    setDecisions([])
    if (!asks) return
    let stopped = false
    let busy = false
    const ask = async () => {
      if (busy || document.visibilityState === "hidden") return
      busy = true
      try {
        const now = await window.play.getDecisions(entityId, view.id)
        if (!stopped) setDecisions(now)
      } catch {
        // The game destroyed the object, or it is ending
        if (!stopped) setDecisions([])
      } finally {
        busy = false
      }
    }
    void ask()
    const timer = setInterval(() => void ask(), DecisionsPollMs)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [asks, game, entityId, view.id])

  if (decisions.length === 0) return null
  return (
    <section class="decisions" aria-label="Running now">
      {decisions.map((one, i) => (
        <Decision one={one} key={i} />
      ))}
    </section>
  )
}

function Decision({ one }: { one: DecisionInfo }) {
  return one.kind === "stateMachine" ? <Machine machine={one} /> : <Tree nodes={one.nodes ?? []} field={one.field} />
}

function Machine({ machine }: { machine: DecisionInfo }) {
  return (
    <div class="decision-machine">
      <div class="decision-title">
        {machine.field ?? "State machine"}: <strong>{machine.state ?? "not started"}</strong>
        {machine.state !== undefined && <span class="detail"> {(machine.seconds ?? 0).toFixed(1)} s</span>}
      </div>
      <ul>
        {(machine.states ?? []).map((state) => (
          <li class={state.active ? "decision-state active" : "decision-state"} aria-current={state.active} key={state.name}>
            {state.name}
            {state.go && state.go.length > 0 && <span class="detail"> → {[...new Set(state.go)].join(", ")}</span>}
            {state.ends !== undefined && <span class="detail"> ends: {state.ends}</span>}
            {state.active && state.inner && <Decision one={state.inner} />}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Tree({ nodes, field }: { nodes: DecisionNode[]; field?: string }) {
  const depths = nodeDepths(nodes)
  return (
    <div class="decision-tree">
      {field !== undefined && <div class="decision-title">{field}</div>}
      <ul>
        {nodes.map((node, i) => {
          // A plain call of a function is its name; anything else says what it is
          const kind = node.type === "run" && node.name !== undefined ? "" : node.type
          return (
            <li class={`decision-node ${node.status}`} style={{ paddingLeft: `${depths[i] * 12}px` }} title={node.status} key={i}>
              <span class="decision-mark" role="img" aria-label={node.status}>
                {StatusMarks[node.status] ?? "\u00b7"}
              </span>{" "}
              {node.name}
              {kind !== "" && <span class="detail"> {kind}</span>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
