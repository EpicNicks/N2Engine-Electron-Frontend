// The entities of a running scene's store (protocol 1.48.0, EpicNicks/N2Engine#563): many simple things that are no
// GameObjects. The commands' answers checked (the payloads are JSON from the host), and the JSON form of one component's
// value: an object with some of its fields, the value itself for a whole type (Position is {x, y, z}), a list of numbers
// for what has letters, or true for all defaults. An EntityObject's _components is made of the same values. No DOM.
import { parseComponentSchema } from "./component-schema"
import type {
  EntityComponentType,
  EntityComponentTypesInfo,
  FieldSchema,
  StoreEntityInfo,
  StoreEntityListInfo,
} from "./protocol.generated"

/** The protocol minor that added the commands */
export const StoreEntitiesMinMinor = 48

/** The most handles ListStoreEntities answers, and the most GetStoreEntities takes */
export const MaxListedEntities = 1000
export const MaxReadEntities = 256

type JsonObject = Record<string, unknown>
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every((one) => typeof one === "string")

/** Whether a host speaking this protocol version has the commands (never throws) */
export function hostHasStoreEntities(protocolVersion: unknown): boolean {
  const match = typeof protocolVersion === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(protocolVersion) : null
  if (!match) return false
  const major = Number(match[1])
  return major > 1 || (major === 1 && Number(match[2]) >= StoreEntitiesMinMinor)
}

/** Throws unless value is an entity's handle, "slot:generation" */
export function checkHandle(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^\d{1,10}:\d{1,10}$/.test(value)) {
    throw new Error(`'${String(value)}' is not an entity handle (slot:generation)`)
  }
}

/** GetEntityComponentTypes' answer, or an Error naming what is wrong */
export function parseEntityComponentTypes(value: unknown): EntityComponentTypesInfo {
  if (!isObject(value) || !Array.isArray(value.types) || !isTexts(value.problems)) {
    throw new Error("The entity component types must be an object with types and problems")
  }
  const types = value.types.map((entry, i): EntityComponentType => {
    const where = `Entity component type ${i}`
    if (!isObject(entry) || typeof entry.whole !== "boolean") throw new Error(`${where} must say whether it is whole`)
    const { typeName, fields } = parseComponentSchema({ ...entry, singleton: true }, where)
    if (entry.whole && fields.length !== 1) throw new Error(`${where} (${typeName}) is whole and has ${fields.length} fields`)
    return { typeName, whole: entry.whole, fields, defaults: entry.defaults }
  })
  return { types, problems: value.problems }
}

/** ListStoreEntities' answer, or an Error naming what is wrong */
export function parseStoreEntityList(value: unknown): StoreEntityListInfo {
  const where = "The list of entities"
  if (!isObject(value)) throw new Error(`${where} must be an object`)
  for (const key of ["total", "matching", "memoryBytes"]) {
    if (!isCount(value[key])) throw new Error(`${where}: ${key} must be a number`)
  }
  if (typeof value.open !== "boolean") throw new Error(`${where}: open must be true or false`)
  if (!isTexts(value.entities)) throw new Error(`${where}: entities must be handles`)
  if (!Array.isArray(value.sets) || !value.sets.every((set) => isObject(set) && isTexts(set.components) && isCount(set.count))) {
    throw new Error(`${where}: a set must have components and a count`)
  }
  if (
    !Array.isArray(value.systems) ||
    !value.systems.every((system) => isObject(system) && typeof system.name === "string" && typeof system.stage === "string")
  ) {
    throw new Error(`${where}: a system must have a name and a stage`)
  }
  return value as unknown as StoreEntityListInfo
}

/** The entities GetStoreEntities and SetStoreEntityComponent answer, or an Error naming what is wrong */
export function parseStoreEntities(value: unknown): StoreEntityInfo[] {
  if (!Array.isArray(value) || !value.every((one) => isObject(one) && typeof one.entity === "string" && isObject(one.components))) {
    throw new Error("The entities must be a list, each with its handle and its components")
  }
  return value as StoreEntityInfo[]
}

// ==================== One component's value ====================

const LettersOf: Readonly<Record<string, string>> = { Vector2: "xy", Vector3: "xyz", Vector4: "xyzw", Quaternion: "xyzw", Color: "rgba" }

/** A field's value in its full form: a list becomes an object with letters, and the letters it lacks are the default's */
function fullField(field: FieldSchema, value: unknown, byDefault: unknown): unknown {
  if (value === undefined) return byDefault
  const letters = LettersOf[field.kind]
  if (letters === undefined) return value
  const named = Array.isArray(value) ? Object.fromEntries([...letters].map((letter, i) => [letter, value[i]])) : value
  return isObject(named) ? { ...(isObject(byDefault) ? byDefault : {}), ...named } : byDefault
}

/** What each field of the component holds, by the field's name: what the value names, and the type's default for the rest */
export function entityFieldValues(type: EntityComponentType, value: unknown): JsonObject {
  const values: JsonObject = {}
  for (const field of type.fields) {
    const own = type.whole ? (value === true ? undefined : value) : isObject(value) ? value[field.name] : undefined
    const byDefault = type.whole ? type.defaults : isObject(type.defaults) ? type.defaults[field.name] : undefined
    values[field.name] = fullField(field, own, byDefault)
  }
  return values
}

/** The value that sets one field and nothing else: what SetStoreEntityComponent takes */
export function entityFieldPatch(type: EntityComponentType, field: FieldSchema, next: unknown): JsonObject {
  // An asset is a text; none is ""
  const written = field.kind === "AssetRef" && next === null ? "" : next
  return type.whole && isObject(written) ? written : { [field.name]: written }
}

/** The component's value with one field changed: what else it names stays, and what it does not name is not added */
export function withEntityField(type: EntityComponentType, value: unknown, field: FieldSchema, next: unknown): unknown {
  const patch = entityFieldPatch(type, field, next)
  return type.whole ? patch : { ...(isObject(value) ? value : {}), ...patch }
}
