// The Entities panel (protocol 1.48.0): the entities of the running game, which the hierarchy does not have. Which
// components they have together and how many, the first of them, and the values of the selected one, which can be changed
// in the running game. The state and the polling are entities-state.ts; it polls only while it is shown.
import { useEffect, useMemo } from "preact/hooks"
import { computed } from "@preact/signals"
import { formatBytes } from "../protocol/engine-stats"
import { entityFieldPatch, hostHasStoreEntities } from "../protocol/store-entities"
import { EntityComponent } from "./entity-components"
import { EntitiesModel } from "./entities-state"
import { Empty, Panel, useApp } from "./ui"

function Sets({ model }: { model: EntitiesModel }) {
  const list = model.list.value
  if (!list) return null
  const filter = model.filter.value
  return (
    <section aria-label="Sets of components">
      {filter.length > 0 && (
        <div class="entities-filter">
          <span>With {filter.join(", ")}</span>
          <button class="secondary" onClick={() => model.setFilter([])}>
            Show all
          </button>
        </div>
      )}
      <table class="entities-sets">
        <thead>
          <tr>
            <th scope="col">Components</th>
            <th scope="col">Entities</th>
          </tr>
        </thead>
        <tbody>
          {list.sets.map((set) => (
            <tr key={set.components.join(",")}>
              <td>
                <button
                  class="link"
                  title="Show only the entities that have these"
                  onClick={() => model.setFilter(set.components)}
                >
                  {set.components.join(", ") || "(none)"}
                </button>
              </td>
              <td>{set.count.toLocaleString("en-US")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

function Handles({ model }: { model: EntitiesModel }) {
  const list = model.list.value
  if (!list || list.entities.length === 0) return null
  const more = list.matching - list.entities.length
  return (
    <section class="entities-handles" aria-label="Entities">
      {list.entities.map((entity) => (
        <button
          key={entity}
          class={entity === model.selected.value ? "selected" : "secondary"}
          aria-pressed={entity === model.selected.value}
          onClick={() => model.select(entity)}
        >
          {entity}
        </button>
      ))}
      {more > 0 && <span class="detail">and {more.toLocaleString("en-US")} more: pick a set to narrow them down</span>}
    </section>
  )
}

function Selected({ model }: { model: EntitiesModel }) {
  const selected = model.selected.value
  if (selected === null) return null
  const entity = model.entity.value
  const types = model.types.value?.types ?? []
  const open = model.list.value?.open !== false
  const refused = model.refused.value
  return (
    <section class="entities-selected" aria-label={`Entity ${selected}`}>
      <h3>Entity {selected}</h3>
      {model.gone.value && <Empty>It is gone.</Empty>}
      {!open && <p class="detail">A network session runs the entities: they can be read here, not changed.</p>}
      {refused && <div class="field-error">{refused}</div>}
      {entity &&
        Object.keys(entity.components as object)
          .sort()
          .map((name) => {
            const type = types.find((one) => one.typeName === name)
            return (
              <EntityComponent
                key={`${selected}/${name}`}
                name={name}
                type={type}
                value={(entity.components as Record<string, unknown>)[name]}
                disabled={!open}
                commit={(field, value) => type && void model.set(name, entityFieldPatch(type, field, value))}
              />
            )
          })}
    </section>
  )
}

export function EntitiesView({ model }: { model: EntitiesModel }) {
  const blocked = model.blockedReason
  const list = model.list.value
  const error = model.error.value
  let content
  if (blocked !== null) content = <Empty>{blocked}</Empty>
  else if (list === null) content = <Empty error={error !== null}>{error ?? "Loading..."}</Empty>
  else
    content = (
      <>
        {error !== null && <Empty error>{error}</Empty>}
        <div class="entities-summary">
          {list.total.toLocaleString("en-US")} entities, {formatBytes(list.memoryBytes)}
          {model.filter.value.length > 0 && `, ${list.matching.toLocaleString("en-US")} shown`}
        </div>
        {list.total === 0 && <Empty>This scene has no entities.</Empty>}
        <Sets model={model} />
        <Handles model={model} />
        <Selected model={model} />
        {list.systems.length > 0 && (
          <details class="entities-systems">
            <summary>{list.systems.length} systems, in the order they run</summary>
            <ol>
              {list.systems.map((system) => (
                <li key={system.name}>
                  {system.name} <span class="detail">{system.stage === "fixed" ? "every tick" : "every frame"}</span>
                </li>
              ))}
            </ol>
          </details>
        )}
        <p class="detail">
          A value changed here is changed in the running game only. It is not saved, and a system that writes it writes it again.
        </p>
      </>
    )
  return (
    <Panel title="Entities" icon="✦" class="entities-panel">
      {content}
    </Panel>
  )
}

/** The registered panel: a model over the play host, polling while the panel is mounted (shown) */
export function EntitiesPanel() {
  const { store, play } = useApp()
  const model = useMemo(
    () =>
      new EntitiesModel({
        play: window.play,
        game: computed(() => (play.live.value ? play.state.value.launch : null)),
        supported: computed(() => hostHasStoreEntities(store.serverInfo.value?.protocolVersion)),
        hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
      }),
    [store, play]
  )
  // The asset slots of a Look name assets by the inspector's index, which is read with the project
  useEffect(() => {
    model.start()
    return () => model.stop()
  }, [model])
  return <EntitiesView model={model} />
}
