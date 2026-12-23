// The components of an entity, each with its fields: for an EntityObject in the inspector (what the entity will have when
// the scene runs) and for an entity of the running game (the Entities panel). The types come from GetEntityComponentTypes;
// the JSON form of a value is protocol/store-entities.ts.
import { useEffect, useState } from "preact/hooks"
import type { ComponentChildren } from "preact"
import type { EntityComponentType, FieldSchema } from "../protocol/protocol.generated"
import { entityFieldValues, withEntityField } from "../protocol/store-entities"
import { FieldEditor, PickerButton } from "./inspector-editors"
import { checkValue, defaultFieldValue, isObject } from "./inspector-fields"
import type { ComponentView } from "./inspector-state"
import { useApp } from "./ui"

/** Whether a component's field holds the components of an entity: they get editors of their own, not the JSON box */
export const holdsEntityComponents = (typeName: string, field: FieldSchema): boolean =>
  typeName === "EntityObject" && field.name === "_components"

function EntityFieldRow(props: {
  component: string
  field: FieldSchema
  value: unknown
  disabled: boolean
  commit(value: unknown, immediate: boolean): void
}) {
  const { inspector } = useApp()
  const { field } = props
  const [error, setError] = useState<string | null>(null)
  let value = props.value === undefined ? defaultFieldValue(field) : props.value
  // An asset is saved by its path or its UUID; the slot knows them by UUID
  if (field.kind === "AssetRef") value = value ? (inspector.assets.value.byPath(String(value))?.uuid ?? value) : null
  const commit = (next: unknown, immediate: boolean) => {
    const checked = checkValue(field, next)
    if (!checked.ok) return setError(checked.error)
    setError(null)
    props.commit(checked.value, immediate)
  }
  return (
    <div class="field-row">
      <label title={field.readOnly ? "Read only" : undefined}>{field.displayName}</label>
      <div class="field-editor">
        {field.readOnly ? (
          <span class="entity-read-only" aria-label={`${props.component} ${field.displayName}`}>
            {value === null || value === "" ? "none" : String(value)}
          </span>
        ) : (
          <FieldEditor field={field} value={value} disabled={props.disabled} commit={commit} invalid={setError} />
        )}
        {error && <div class="field-error">{error}</div>}
      </div>
    </div>
  )
}

/** One component: its name and its fields. A type that is not known shows its value as it is. */
export function EntityComponent(props: {
  name: string
  type: EntityComponentType | undefined
  value: unknown
  disabled: boolean
  /** Beside the name (a remove button) */
  actions?: ComponentChildren
  commit(field: FieldSchema, value: unknown, immediate: boolean): void
}) {
  const { name, type } = props
  const values = type ? entityFieldValues(type, props.value) : {}
  return (
    <div class="entity-component" role="group" aria-label={name}>
      <div class="entity-component-title">
        <span>{name}</span>
        {props.actions}
      </div>
      {type ? (
        type.fields.map((field) => (
          <EntityFieldRow
            key={field.name}
            component={name}
            field={field}
            value={values[field.name]}
            disabled={props.disabled}
            commit={(value, immediate) => props.commit(field, value, immediate)}
          />
        ))
      ) : (
        <div class="detail">
          No entity component has this name. Its value: <code>{JSON.stringify(props.value)}</code>
        </div>
      )}
    </div>
  )
}

/** The row of an EntityObject's _components: what the entity is to have, with a button to add one */
export function EntityComponentsRow({ view, field }: { view: ComponentView; field: FieldSchema }) {
  const { store, inspector } = useApp()
  useEffect(() => void inspector.loadEntityTypes(), [])
  const info = inspector.entityTypes.value
  const problem = inspector.entityTypesProblem.value
  const held = inspector.valuesOf(view)[field.name]
  const components = isObject(held) ? held : {}
  const disabled = inspector.readOnly.value
  const [error, setError] = useState<string | null>(null)

  const set = (next: unknown, immediate: boolean) => {
    const checked = checkValue(field, next)
    if (!checked.ok) return setError(checked.error)
    setError(null)
    try {
      inspector.edit(view.id, { [field.name]: checked.value }, { immediate })
    } catch (e) {
      store.reportError("Failed to edit the entity's components", e)
    }
  }
  // An older host, or one whose types can't be read: the JSON itself
  if (info === null) {
    return (
      <div class="entity-components">
        {problem === null ? (
          <div class="detail">Reading the entity component types...</div>
        ) : (
          <>
            <FieldEditor field={field} value={components} disabled={disabled} commit={set} invalid={setError} />
            <div class="detail">The entity component types can't be read: {problem}</div>
          </>
        )}
        {error && <div class="field-error">{error}</div>}
      </div>
    )
  }
  const names = Object.keys(components).sort()
  const typeOf = (name: string) => info.types.find((type) => type.typeName === name)
  return (
    <div class="entity-components">
      {names.map((name) => {
        const type = typeOf(name)
        return (
          <EntityComponent
            key={name}
            name={name}
            type={type}
            value={components[name]}
            disabled={disabled}
            commit={(changed, value, immediate) =>
              type && set({ ...components, [name]: withEntityField(type, components[name], changed, value) }, immediate)
            }
            actions={
              <button
                class="secondary component-remove"
                title={`Remove ${name}`}
                aria-label={`Remove ${name}`}
                disabled={disabled}
                onClick={() => set(Object.fromEntries(Object.entries(components).filter(([key]) => key !== name)), true)}
              >
                ×
              </button>
            }
          />
        )
      })}
      <PickerButton
        label="Add entity component"
        title="A component the entity gets when the scene runs"
        disabled={disabled}
        entries={() =>
          info.types.map((type) => ({
            key: type.typeName,
            label: type.typeName,
            detail: type.fields.map((one) => one.name).join(", "),
            disabled: type.typeName in components ? "The entity has it already" : null,
          }))
        }
        placeholder="Search entity components"
        emptyText="No entity component matches"
        onPick={(name) => set({ ...components, [name]: true }, true)}
      />
      {info.problems.map((text) => (
        <div class="field-error" key={text}>
          {text}
        </div>
      ))}
      {error && <div class="field-error">{error}</div>}
    </div>
  )
}
