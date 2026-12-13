/**
Framework-neutral REST handlers over the model definitions (NTS-664).

Every handler parses plain inputs (query record, path id, body) and
resolves to a `{ status, body }` — no HTTP framework is imported here.
`src/express/index.ts` adapts the Express request/response pair onto
them; a future `neode/fastify` reuses the same handlers.

All behaviour (validation, read filters, soft delete, serialization)
is inherited from the facade — nothing here writes Cypher or checks
properties itself.
*/

import { getModels, getModel } from '../meta/index.js'
import type { EntitySchema } from '../meta/entity/entity-schema.js'
import type { PropertySchema } from '../meta/property-schema.js'
import { EntityType } from '../meta/entity/entity-schema.js'
import { PropertyType } from '../meta/property-schema.js'
import type { Newable } from '../meta/newable.js'
import { ontology } from '../meta/ontology.js'
import { NeodeError } from '../errors/index.js'
import { ConstraintViolationError } from '../errors/constraint-violation.js'
import { OptimisticLockError } from '../errors/optimistic-lock.js'
import { ValidationError } from '../validation/validation-error.js'
import { toJson } from '../serialise.js'
import { isRecord } from '../services/type-guards.js'
import type { Neode } from '../neode.service.js'

/**
Query keys the list endpoint consumes itself — everything else is an
equality filter against a declared property
*/
const RESERVED_QUERY_KEYS = new Set(['page', 'limit', 'order', 'sort'])

/**
Property types a query-string value can be parsed into a number for
*/
const NUMERIC_PROPERTY_TYPES = new Set<PropertyType>([
  PropertyType.INTEGER,
  PropertyType.FLOAT,
  PropertyType.NUMBER,
])

/**
A decimal number as a query string would render it
*/
const NUMERIC_PATTERN = /^-?\d+(\.\d+)?$/

/**
The largest page size the list endpoint serves — a query-string limit
is untrusted input, and an unbounded one pulls the whole label into a
single response
*/
const MAX_LIMIT = 100

/**
Options of the write handlers (the express router forwards its own):

- `allowRelationships` — let create / update bodies carry relationship
  keys (nested creates and primary-key links). Off by default: a body that
  can name other nodes can fan out into arbitrarily many writes and link
  across whatever the caller cannot otherwise see.
*/
export interface RestWriteOptions {
  allowRelationships?: boolean
}

/**
A property a client may filter or sort by: declared, stored and not marked
`@Hidden` / `@Protected` — a hidden property filterable by equality (or
sortable) is a read oracle for the value the serialiser withholds.
*/
function isReadable(property: PropertySchema): boolean {
  return !property.isHidden() && !property.isProtected()
}

/**
A property a request body must never set: the library stamps and derives
these, and `create` honours an explicit value over its own stamp.
*/
function isLibraryManaged(property: PropertySchema): boolean {
  return (
    property.isVersion() ||
    property.isCreatedAt() ||
    property.isUpdatedAt() ||
    property.getDerived() !== undefined ||
    property.getType() === PropertyType.INTERNAL_ID
  )
}

/**
A create / update body reduced to what a client may write: library-managed
properties (version, timestamps, derived values, the internal id) are
dropped — a GET response round-trips into PATCH without tripping on them —
and so are relationship keys unless `allowRelationships` is set.
*/
function writableBody(
  schema: EntitySchema,
  body: Record<string, unknown>,
  options: RestWriteOptions,
): Record<string, unknown> {
  const dropped = new Set(
    schema
      .getProperties()
      .filter((property) => isLibraryManaged(property))
      .map((property) => property.getKey()),
  )

  if (options.allowRelationships !== true) {
    for (const relationship of schema.getRelationships()) {
      dropped.add(relationship.getKey())
    }
  }

  return Object.fromEntries(Object.entries(body).filter(([key]) => !dropped.has(key)))
}

/**
The HTTP status an error maps to
*/
export function statusFor(error: unknown): number {
  if (error instanceof ValidationError) {
    return 422
  }

  if (error instanceof ConstraintViolationError || error instanceof OptimisticLockError) {
    return 409
  }

  if (error instanceof NeodeError) {
    return 400
  }

  return 500
}

/**
The JSON body for a failed request
*/
export function errorBody(error: unknown): Record<string, unknown> {
  const name = error instanceof Error ? error.name : 'Error'
  const message = error instanceof Error ? error.message : String(error)

  return error instanceof ValidationError
    ? { error: name, message, issues: error.issues }
    : { error: name, message }
}

/**
Equality filters for the list endpoint: query keys matching DECLARED,
readable (not hidden / protected) properties pass through as parameters —
unknown keys are dropped (they must not reach Cypher), and so are hidden
ones (no equality oracle on a value the serialiser withholds), and numeric strings convert for numeric
properties so `?age=30` matches what the database stores.
*/
export function listFilter(
  schema: EntitySchema,
  query: Record<string, string | number>,
): Record<string, unknown> {
  const filter: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(query)) {
    const property = RESERVED_QUERY_KEYS.has(key)
      ? undefined
      : schema
          .getProperties()
          .find((candidate) => candidate.getKey() === key && isReadable(candidate))

    if (property === undefined) {
      continue
    }

    filter[key] = coerceNumeric(property.getType(), value)
  }

  return filter
}

/**
Numeric properties read from a query string arrive as strings — convert
the ones the property type can absorb, pass everything else through
*/
function coerceNumeric(type: PropertyType, value: string | number): string | number {
  if (typeof value !== 'string' || !NUMERIC_PATTERN.test(value)) {
    return value
  }

  return NUMERIC_PROPERTY_TYPES.has(type) ? Number(value) : value
}

/**
The registered node models keyed by name (constructor name — the same
name ontology() reports). Relationship-entity models are not exposed:
the node CRUD paths do not apply to edges.
*/
export function nodeModels(): Map<string, Newable> {
  const models = new Map<string, Newable>()

  for (const [constructor, schema] of getModels()) {
    if (schema.getType() === EntityType.RelationshipEntity) {
      continue
    }

    models.set(constructor.name, constructor)
  }

  return models
}

/**
The names the router mounts — every registered node model, or the
requested subset. An unknown subset name fails loudly at mount time:
a typo'd model name should not silently route 404s.
*/
export function restModelNames(subset?: string[]): string[] {
  const models = nodeModels()

  // Array.from with a map function — the only iterable-to-array spelling
  // both unicorn/prefer-spread and unicorn/prefer-iterator-to-array accept
  // at this lib level
  const names = Array.from(models.keys(), (name) => name)

  if (subset === undefined) {
    return names
  }

  for (const name of subset) {
    if (!models.has(name)) {
      throw new NeodeError(
        `Model "${name}" is not registered — cannot mount REST routes. ` +
          `Registered models: ${names.join(', ') || '(none)'}. ` +
          'Import the model file, or define it with defineModel(), before mounting the router.',
      )
    }
  }

  return [...new Set(subset)]
}

/**
The constructor for a URL model segment, or undefined when unknown —
the adapter turns undefined into a 404 (unknown models must not leak
the registry).
*/
export function modelByName(name: string): Newable | undefined {
  return nodeModels().get(name)
}

/**
A resolved handler result
*/
export interface RestResponse {
  status: number
  body?: unknown
}

function notFound(): RestResponse {
  return { status: 404, body: { error: 'NotFound', message: 'No entity matched the given id' } }
}

function found(entity: unknown): RestResponse {
  return entity === undefined || entity === null
    ? notFound()
    : { status: 200, body: toJson(entity) }
}

/**
`GET /:model` — paginate(model, filter, { page, limit, order })
*/
export async function handleList(
  neode: Neode,
  constructor: Newable,
  query: Record<string, string | number>,
): Promise<RestResponse> {
  const schema = getModel(constructor)

  const page = positiveInteger(query['page'], 1)
  const limit = Math.min(positiveInteger(query['limit'], 25), MAX_LIMIT)

  // The sort key must be a declared, readable property — anything else is
  // dropped like an unknown filter key (a hidden property would be an
  // ordering oracle)
  const orderKey = String(query['order'] ?? '')

  const order = schema
    .getProperties()
    .some((property) => property.getKey() === orderKey && isReadable(property))
    ? {
        [orderKey]:
          String(query['sort']).toUpperCase() === 'DESC' ? ('DESC' as const) : ('ASC' as const),
      }
    : undefined

  // page is always resolved: paginate() selects its mode by the presence
  // of the `page` key — a bag without it means keyset pagination, which
  // the list endpoint does not offer
  const result = await neode.paginate(constructor, listFilter(schema, query), {
    page,
    limit,
    ...(order !== undefined && { order }),
  })

  return {
    status: 200,
    body: { ...result, items: result.items.map((item) => toJson(item)) },
  }
}

/**
A query-string count as a whole number >= 1, or the fallback when it is
missing, fractional, negative or not a number
*/
function positiveInteger(value: string | number | undefined, fallback: number): number {
  const parsed = value === undefined ? NaN : Number(value)

  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback
}

/**
The :id path segment is always a string, but primary keys are typed —
`/Supplier/9999` must match the number 9999. Convert through the
primary property's declared type; keys without a declared primary pass
through (find() raises its own descriptive error for those models).
*/
function findValue(schema: EntitySchema | undefined, id: string): string | number {
  const primary = schema?.getPrimaryKey()

  return primary === undefined ? id : coerceNumeric(primary.getType(), id)
}

/**
`GET /:model/:id` — find(model, id) on the primary key
*/
export async function handleGet(
  neode: Neode,
  constructor: Newable,
  id: string,
): Promise<RestResponse> {
  const value = findValue(getModel(constructor), id)

  return found(await neode.find(constructor, value))
}

/**
`POST /:model` — create(model, body)
*/
export async function handleCreate(
  neode: Neode,
  constructor: Newable,
  body: unknown,
  options: RestWriteOptions = {},
): Promise<RestResponse> {
  const created = await neode.create(
    constructor,
    writableBody(getModel(constructor), asRecord(body, 'create'), options),
  )

  return { status: 201, body: toJson(created) }
}

/**
`PATCH /:model/:id` — find, then update(entity, body)
*/
export async function handleUpdate(
  neode: Neode,
  constructor: Newable,
  id: string,
  body: unknown,
  options: RestWriteOptions = {},
): Promise<RestResponse> {
  const schema = getModel(constructor)
  const entity = await neode.find(constructor, findValue(schema, id))

  if (!isRecord(entity)) {
    return notFound()
  }

  await neode.update(entity, writableBody(schema, asRecord(body, 'update'), options))

  return found(await neode.find(constructor, findValue(schema, id)))
}

/**
`DELETE /:model/:id` — find, then delete(entity)
*/
export async function handleDelete(
  neode: Neode,
  constructor: Newable,
  id: string,
): Promise<RestResponse> {
  const schema = getModel(constructor)
  const value = findValue(schema, id)
  const entity = await neode.find(constructor, value)

  if (!isRecord(entity)) {
    return notFound()
  }

  await neode.delete(entity)

  return { status: 204 }
}

/**
`GET /` — the ontology filtered down to the models the router actually
mounts: the self-describing index of this router (the full registry
would advertise routes that 404)
*/
export function handleOntology(mounted: string[]): RestResponse {
  const names = new Set(mounted)
  const body = ontology()

  const entities = body.entities
    .filter((entity) => names.has(entity.name))
    .map((entity) => {
      // Hidden / protected properties are withheld from the serialiser —
      // the self-describing index must not advertise them either
      const constructor = modelByName(entity.name)

      const withheld = new Set(
        constructor === undefined
          ? []
          : getModel(constructor)
              .getProperties()
              .filter((property) => !isReadable(property))
              .map((property) => property.getKey()),
      )

      return {
        ...entity,
        properties: entity.properties.filter((property) => !withheld.has(property.name)),
      }
    })

  return { status: 200, body: { ...body, entities } }
}

function asRecord(body: unknown, verb: string): Record<string, unknown> {
  if (body === undefined || body === null) {
    return {}
  }

  if (!isRecord(body)) {
    throw new ValidationError(
      [{ message: `Expected a JSON object to ${verb}`, path: [], rule: 'type' }],
      {},
    )
  }

  return body
}
