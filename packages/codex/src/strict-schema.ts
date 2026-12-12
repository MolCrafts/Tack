/**
 * Codex sends a turn's `outputSchema` as OpenAI's strict structured output,
 * which refuses a schema unless every object closes `additionalProperties`
 * and lists every property in `required` ("Invalid schema for response_format
 * 'codex_output_schema'"). Workflow scripts write ordinary JSON Schema with
 * optional fields, so the schema is made strict on the way in (an optional
 * property becomes required but may be null) and those nulls are dropped on
 * the way out, so the caller sees the shape its own schema describes.
 */

type Schema = Record<string, unknown>;

const isSchema = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);

/** The same schema, nullable: an optional property in strict form. */
function nullable(schema: Schema): Schema {
  const { type } = schema;
  if (typeof type === "string") {
    const out: Schema = { ...schema, type: type === "null" ? "null" : [type, "null"] };
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) out.enum = [...schema.enum, null];
    return out;
  }
  if (Array.isArray(type)) {
    const out: Schema = { ...schema, type: type.includes("null") ? type : [...type, "null"] };
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) out.enum = [...schema.enum, null];
    return out;
  }
  return { anyOf: [schema, { type: "null" }] };
}

/** The strict form of a JSON Schema for Codex's `outputSchema`. */
export function strictSchema(schema: unknown): unknown {
  if (!isSchema(schema)) return schema;
  const out: Schema = { ...schema };
  if (isSchema(schema.properties)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
    const properties: Schema = {};
    for (const [name, sub] of Object.entries(schema.properties)) {
      const strict = strictSchema(sub);
      properties[name] = required.has(name) || !isSchema(strict) ? strict : nullable(strict);
    }
    out.properties = properties;
    out.required = Object.keys(properties);
    out.additionalProperties = false;
  } else if (schema.type === "object" && schema.additionalProperties === undefined) {
    out.properties = {};
    out.required = [];
    out.additionalProperties = false;
  }
  if (schema.items !== undefined) out.items = Array.isArray(schema.items) ? schema.items.map(strictSchema) : strictSchema(schema.items);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(schema[key])) out[key] = (schema[key] as unknown[]).map(strictSchema);
  }
  return out;
}

/** Drop the nulls strict form put on properties the original schema left optional. */
export function dropOptionalNulls(value: unknown, schema: unknown): unknown {
  if (!isSchema(schema)) return value;
  if (Array.isArray(value)) {
    const items = schema.items;
    return isSchema(items) ? value.map((item) => dropOptionalNulls(item, items)) : value;
  }
  if (!isSchema(value) || !isSchema(schema.properties)) return value;
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    if (item === null && !required.has(name)) continue;
    out[name] = dropOptionalNulls(item, (schema.properties as Schema)[name]);
  }
  return out;
}
