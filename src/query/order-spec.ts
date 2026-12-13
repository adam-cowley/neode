import { THIS_NODE } from '../constants.js'
import type { Builder } from './builder.js'
import type { EntitySchema } from '../meta/entity/entity-schema.js'
import { unknownPropertyError } from '../errors/suggest.js'
import { assertDirection, propertyReference } from './quote.js'

/**
Ordering spec, matching neode's all() forms:

- `'name'` - order by one property ascending
- `['name', 'age']` - order by several properties
- `{ name: 'DESC' }` - property -> direction map
- `[{ name: 'DESC' }, { age: 'ASC' }]` - list of property -> direction maps
- `{ field: 'name', order: 'DESC' }` - two-arg (key, direction) descriptor
*/
export type OrderSpec =
  | string
  | (string | Record<string, string>)[]
  | Record<string, string>
  | { field: string; order?: string }

/**
Render an OrderSpec into `alias.field direction` terms — the text an
ORDER BY clause consumes. applyOrder and the lazy relation loader's
in-comprehension ORDER BY (NTS-558) share this renderer, so the accepted
order forms stay identical everywhere.
*/
export function orderTerms(order: OrderSpec, alias: string): string[] {
  if (typeof order === 'string') {
    return [propertyReference(alias, order)]
  }

  if (Array.isArray(order)) {
    return order.flatMap((entry) => orderTerms(entry as OrderSpec, alias))
  }

  if ('field' in order && typeof order.field === 'string') {
    const direction = order.order

    return [
      `${propertyReference(alias, order.field)}${direction === undefined || direction === '' ? '' : ` ${assertDirection(direction)}`}`,
    ]
  }

  return Object.entries(order as Record<string, string>).map(([key, direction]) => {
    return `${propertyReference(alias, key)}${direction === '' ? '' : ` ${assertDirection(direction)}`}`
  })
}

/**
Apply an ordering spec against the builder, prefixing each field with the
node alias (default: the query's root alias) so callers can use bare
property names.

Shared by the query services and the Repository so the accepted order
forms stay identical everywhere.
*/
export function applyOrder(builder: Builder, order?: OrderSpec, alias: string = THIS_NODE): void {
  if (order === undefined || order === '') {
    return
  }

  for (const term of orderTerms(order, alias)) {
    builder.orderBy(term)
  }
}

/**
The property keys an OrderSpec sorts by, in every accepted form.
*/
export function orderKeys(order: OrderSpec): string[] {
  if (typeof order === 'string') {
    return order === '' ? [] : [order]
  }

  if (Array.isArray(order)) {
    return order.flatMap((entry) => orderKeys(entry as OrderSpec))
  }

  if ('field' in order && typeof order.field === 'string') {
    return [order.field]
  }

  return Object.keys(order)
}

/**
Check an OrderSpec against the model it sorts: every key must be a property
the model DECLARES. A typo (`nmae`) otherwise sorts by an absent property —
every row null, the order silently arbitrary — and an arbitrary string never
reaches a statement as a sort key just because it was quoted. Throws the same
"Unknown property … did you mean" error as the other declared-key checks.
Raw expressions and undeclared stored properties belong on a Builder
(`neode.query().orderBy(...)`), not on a model read.
*/
export function assertOrderKeys(schema: EntitySchema, order?: OrderSpec): void {
  if (order === undefined) {
    return
  }

  for (const key of orderKeys(order)) {
    if (!schema.hasProperty(key)) {
      throw unknownPropertyError(
        schema.getLabels().join(':') || 'entity',
        key,
        schema.getProperties().map((property) => property.getKey()),
      )
    }
  }
}

/**
applyOrder over a model read: the spec is checked against the model's
declared properties first (assertOrderKeys), then applied.
*/
export function applyModelOrder(
  builder: Builder,
  schema: EntitySchema,
  order?: OrderSpec,
  alias: string = THIS_NODE,
): void {
  assertOrderKeys(schema, order)
  applyOrder(builder, order, alias)
}
