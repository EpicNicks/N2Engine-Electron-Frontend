// Entity component types as a host describes them (GetEntityComponentTypes), for the tests of what edits them
import type { EntityComponentType, EntityComponentTypesInfo, FieldSchema } from "../protocol/protocol.generated"

const field = (name: string, kind: string, over: Partial<FieldSchema> = {}): FieldSchema => ({
  name,
  displayName: name[0].toUpperCase() + name.slice(1),
  kind,
  typeName: kind.toLowerCase(),
  hidden: false,
  readOnly: false,
  ...over,
})

/** One value: written {x, y, z} itself */
export const VelocityType: EntityComponentType = {
  typeName: "Velocity",
  whole: true,
  fields: [field("value", "Vector3")],
  defaults: { x: 0, y: 0, z: 0 },
}

/** Fields: written as an object with some of them */
export const LookType: EntityComponentType = {
  typeName: "Look",
  whole: false,
  fields: [
    field("mesh", "AssetRef", { assetType: "Mesh" }),
    field("tint", "Color"),
    field("size", "Float"),
    field("target", "Json", { typeName: "entity", readOnly: true }),
  ],
  defaults: { mesh: "", tint: { r: 1, g: 1, b: 1, a: 1 }, size: 1 },
}

export const EntityTypes: EntityComponentTypesInfo = { types: [LookType, VelocityType], problems: [] }
