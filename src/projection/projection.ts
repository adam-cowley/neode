import {
  EAGER_ID,
  EAGER_LABELS,
  eagerPattern,
  parseLoadLevel,
  parseTargetSchema,
  specLevelPattern,
  type EagerFilterContext,
} from '../query/eager-utilities.js'
import { type Builder, Direction } from '../query/index.js'
import { EntityType, EntitySchema } from '../meta/entity/entity-schema.js'
import { NeodeError } from '../errors/index.js'
import { propertyReference, quote, safeKey } from '../query/quote.js'
import type { LoadSpec, RelationQuery } from '../query/load-spec.js'
import type { Newable } from '../meta/newable.js'
import type { PropertySchema } from '../meta/property-schema.js'
import { PropertyType, isProjectedProperty } from '../meta/property-schema.js'
import { RelationshipPropertySchema } from '../meta/relationship-property-schema.js'
import { getModel } from '../meta/index.js'
import { isRecord } from '../services/type-guards.js'
import {
  applyReadFilters,
  assertPublicWithoutFilters,
  readFilterFragment,
  type ReadFilterOptions,
} from '../services/query/filters.js'

/**
Read-model projection composition (NTS-135/136/137/138).

Every projected property kind composes into the RETURN map projection of
the one read query — pattern comprehensions for related subsets, inline
`COUNT { }` / `EXISTS { }` subqueries, label predicates and raw
expressions — instead of chasing each relationship with its own query.
*/

/**
Target node labels as a Cypher label pattern (':A:B'), or ''
*/
function targetLabels(property: PropertySchema): string {
  return labelsPattern(property.getEntity())
}

/**
Label pattern for a hop's end model (':A:B'), or '' — unregistered or
absent targets render type-less
*/
function labelsPattern(entity: Newable | undefined): string {
  // Fields-subset properties carry no target entity (it is not needed for
  // their projection) — no label pattern to append
  if (entity === undefined) {
    return ''
  }

  const targetSchema = getModel(entity)

  if (!(targetSchema instanceof EntitySchema)) {
    return ''
  }

  const labels = targetSchema.getLabels()

  return labels.length > 0 ? ':' + labels.map((label) => quote(label)).join(':') : ''
}

/**
Variable-length hop pattern ('', '*2', '*1..2', '*..3', '*1..')
*/
function hopPattern(property: PropertySchema): string {
  const minHops = property.getMinHops()
  const maxHops = property.getMaxHops()

  if (minHops === undefined && maxHops === undefined) {
    return ''
  }

  if (minHops !== undefined && minHops === maxHops) {
    return `*${String(minHops)}`
  }

  if (minHops !== undefined && maxHops !== undefined) {
    return `*${String(minHops)}..${String(maxHops)}`
  }

  if (minHops !== undefined) {
    return `*${String(minHops)}..`
  }

  return `*..${String(maxHops)}`
}

/**
Relationship pattern with the target node bound to `node` — the variable
convention for `where` fragments (and what the subqueries count / test).
*/
function relationshipPattern(alias: string, property: PropertySchema): string {
  // NTS-547 — multi-hop path: chain the hops from the root alias, the last
  // hop binding the `node` variable (same convention as the single hop)
  const path = property.getPath()

  if (path !== undefined && path.length > 0) {
    const segments: string[] = [`(${alias})`]

    for (const [index, hop] of path.entries()) {
      const isLast = index === path.length - 1
      const to = isLast ? 'node' : `${alias}_h${String(index + 1)}`
      const arrowIn = hop.direction === Direction.INCOMING ? '<' : ''
      const arrowOut = hop.direction === Direction.OUTGOING ? '>' : ''
      const type = hop.type.length > 0 ? `[:${quote(hop.type)}]` : '[]'
      const labels = isLast ? targetLabels(property) : labelsPattern(hop.target?.())

      segments.push(`${arrowIn}-${type}-${arrowOut}(${to}${labels})`)
    }

    return segments.join('')
  }

  const direction = property.getDirection() ?? Direction.OUTGOING

  const type = (property.getRelationshipType() ?? '')
    .split('|')
    .filter((part) => part.length > 0)
    .map((part) => quote(part))
    .join('|')

  const types = type.length > 0 ? `:${type}` : ''

  const directionIn = direction === Direction.INCOMING ? '<' : ''
  const directionOut = direction === Direction.OUTGOING ? '>' : ''

  return `(${alias})${directionIn}-[${types}${hopPattern(property)}]-${directionOut}(node${targetLabels(property)})`
}

/**
Read filters of a path pattern's intermediate nodes (NTS-574): each
waypoint with a target model carries that model's named filters, so a
soft-deleted waypoint breaks the path.
*/
function waypointFilters(
  alias: string,
  property: PropertySchema,
  context?: EagerFilterContext,
): string[] {
  const fragments: string[] = []

  const waypoints = (property.getPath() ?? []).slice(0, -1)

  for (const [index, hop] of waypoints.entries()) {
    const hopTarget = hop.target?.()
    const hopSchema = hopTarget === undefined ? undefined : getModel(hopTarget)

    if (!(hopSchema instanceof EntitySchema)) {
      continue
    }

    const { fragment, parameters } = readFilterFragment(
      hopSchema,
      `${alias}_h${String(index + 1)}`,
      context?.filters,
    )

    if (fragment === undefined) {
      continue
    }

    fragments.push(fragment)

    if (context?.builder !== undefined) {
      for (const [name, value] of Object.entries(parameters)) {
        context.builder.param(name, value)
      }
    }
  }

  return fragments
}

/**
WHERE fragment inside COUNT { } / EXISTS { } subqueries: the property's own
`where` (node convention) plus the target model's named read filters
(NTS-162) — a filtered-out target is not counted / does not exist.
*/
function relatedFilter(
  alias: string,
  property: PropertySchema,
  context?: EagerFilterContext,
): string {
  const parts: string[] = []

  const where = property.getWhere()

  if (where !== undefined && where.length > 0) {
    // Parenthesised: a top-level OR in the property's where must not
    // escape the AND-join with the read filters (NTS-574)
    parts.push(`(${where})`)
  }

  parts.push(...waypointFilters(alias, property, context))

  const target = property.getEntity()
  const targetSchema = target === undefined ? undefined : getModel(target)

  if (targetSchema instanceof EntitySchema) {
    // `node` is the variable the pattern binds the target to
    const { fragment, parameters: filterParameters } = readFilterFragment(
      targetSchema,
      'node',
      context?.filters,
    )

    if (fragment !== undefined) {
      parts.push(fragment)

      if (context?.builder !== undefined) {
        for (const [name, value] of Object.entries(filterParameters)) {
          context.builder.param(name, value)
        }
      }
    }
  }

  return parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : ''
}

/**
Pattern comprehension for a @RelatedOne / @RelatedMany property
*/
function relatedProjection(
  alias: string,
  property: PropertySchema,
  context?: EagerFilterContext,
): string {
  const key = property.getKey()
  const fields = property.getFields()

  // No field subset: full-entity eager loading (the existing eager patterns)
  if (fields === undefined || fields.length === 0) {
    const relationship = new RelationshipPropertySchema(key)

    relationship.setType(property.getRelationshipType() ?? key)
    relationship.setDirection(property.getDirection() ?? Direction.OUTGOING)
    const target = property.getEntity()

    if (target === undefined) {
      throw new NeodeError(
        `Projection property "${key}" has no field subset and no target — add 'fields' or 'target()'`,
      )
    }

    relationship.setTarget(target)
    relationship.setMany(property.getType() === PropertyType.RELATED_MANY)

    return eagerPattern(1, alias, relationship, context)
  }

  const isMany = property.getType() === PropertyType.RELATED_MANY

  // NTS-594 — a multi-hop path yields one element per matched path, so the
  // same end node can arrive through several intermediates. The elementId
  // marker gives hydration node identity to dedupe by (value identity
  // collapsed distinct nodes with identical fields); single-hop reads
  // cannot duplicate and keep the plain scalar / map projection
  const identity =
    isMany && property.getPath() !== undefined ? `, ${EAGER_ID}: elementId(node)` : ''

  const pattern =
    identity === '' && fields.length === 1
      ? `node.${safeKey(fields[0] ?? '')}`
      : `node { ${fields.map((field) => `.${safeKey(field)}`).join(', ')}${identity} }`

  // NTS-547/162 — WHERE inside the comprehension filters elements per path
  // (`node` = the target node, `this` = the annotated node): the property's
  // own where plus the target model's named read filters
  const comprehension = `[ ${relationshipPattern(alias, property)}${relatedFilter(alias, property, context)} | ${pattern} ]`

  // First related node only for the singular form
  return isMany ? `${safeKey(key)}: ${comprehension}` : `${safeKey(key)}: ${comprehension}[0]`
}

/**
One `key: expression` pair of the RETURN map projection
*/
function projectedProperty(
  alias: string,
  property: PropertySchema,
  context?: EagerFilterContext,
): string {
  const type = property.getType()
  const key = property.getKey()

  if (type === PropertyType.RELATED_ONE || type === PropertyType.RELATED_MANY) {
    return relatedProjection(alias, property, context)
  }

  if (type === PropertyType.RELATIONSHIP_COUNT) {
    return `${safeKey(key)}: COUNT { ${relationshipPattern(alias, property)}${relatedFilter(alias, property, context)} }`
  }

  if (type === PropertyType.RELATIONSHIP_EXISTS) {
    return `${safeKey(key)}: EXISTS { ${relationshipPattern(alias, property)}${relatedFilter(alias, property, context)} }`
  }

  if (type === PropertyType.LABEL_PRESENT) {
    const label = property.getLabel()

    if (label === undefined) {
      throw new NeodeError(`@LabelPresent property "${key}" requires a label`)
    }

    return `${safeKey(key)}: ${alias}:${quote(label)}`
  }

  // COMPUTED runs in TypeScript after hydration. The expression itself is
  // the decorator's raw-Cypher escape hatch (NTS-138) — only the
  // projection key is escaped (NTS-585)
  return type === PropertyType.EXPRESSION
    ? `${safeKey(key)}: ${property.getExpression() ?? ''}`
    : ''
}

/**
True when any property of the model projects a read-model value
*/
export function hasProjectedProperties(schema: EntitySchema): boolean {
  return schema.getProperties().some((property) => isProjectedProperty(property))
}

/**
True for a load spec entry: a plain request (`true`) or a callback
decorating the relation's read
*/
function isLoadSpec(value: unknown): value is true | LoadSpec {
  return value === true || typeof value === 'function'
}

/**
One requested entry of the with-spec (NTS-560, NTS-154): undefined when
the key was not requested, `true` for a plain request, the callback for a
decorated one, or the plain object of a NESTED spec level (keys one level
down the target's declared relationship graph, plus the level's
order / skip / limit trim — parsed by parseLoadLevel at render time).
A non-`true` non-callback non-object value counts as not requested
(`false`).
*/
function requestedSpec(
  withSpec: object | undefined,
  key: string,
): true | LoadSpec | Record<string, unknown> | undefined {
  if (withSpec === undefined || !Object.hasOwn(withSpec, key)) {
    return undefined
  }

  const value: unknown = Reflect.get(withSpec, key)

  if (value === undefined || value === false) {
    return undefined
  }

  if (isLoadSpec(value)) {
    return value
  }

  if (isRecord(value)) {
    return value
  }

  throw new NeodeError(
    `The load spec ("with") entry for "${key}" must be true, a (relation) => void callback, ` +
      'or a nested spec object of relationship keys',
  )
}

/**
Validate the with-spec up front: every requested key must name a declared
relationship (a NeodeError naming the model and key otherwise)
*/
function validateWithSpec(schema: EntitySchema, withSpec: object | undefined): void {
  if (withSpec === undefined) {
    return
  }

  for (const key of Object.keys(withSpec)) {
    if (!schema.hasRelationship(key)) {
      throw new NeodeError(
        `Unknown relationship "${key}" on ${schema.getLabels().join(':') || 'entity'}` +
          ` — it cannot be requested in the load spec ("with")`,
      )
    }
  }
}

/**
The RETURN-alias a decorated load spec's CALL subquery publishes
(`this_orders_loaded`), mirrored by the projection fragment that reads it
*/
function loadSpecAlias(alias: string, key: string): string {
  return `${alias}_${key}_loaded`
}

/**
One recorded operation of a load spec callback: the view records, the
loader replays each kind into the clause it belongs to
*/
interface RecordedRelationOperation {
  kind: 'where' | 'order' | 'limit' | 'skip' | 'withoutFilters'
  arguments_: unknown[]
}

/**
Bare property names on the relation's sub-builder resolve against the
related node's variable; a dotted `alias.property` reference passes
through, and anything else is quoted as a property key (never raw Cypher)
*/
export function relationProperty(nodeVariable: string, property: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(property)
    ? property
    : propertyReference(nodeVariable, property)
}

/**
Prefix the bare properties of a recorded where() argument list with the
related node's variable (NTS-560, NTS-594): a string first argument and
every key of an object map are property names — quoted, never raw Cypher —
and an array of clauses (`[['name', 'Adam'], ['age', '>', 30]]`) prefixes
each inner clause the same way. Builder.where() renders a lone string as a
raw predicate and a lone one-element clause the same, so an array reaching it
unprefixed would be an injection channel: it is prefixed here instead.
*/
export function prefixWhereArguments(nodeVariable: string, arguments_: unknown[]): unknown[] {
  const [first, ...rest] = arguments_

  if (typeof first === 'string') {
    return [relationProperty(nodeVariable, first), ...rest]
  }

  if (Array.isArray(first)) {
    const clauses: unknown[] = first

    return [
      clauses.map((clause) =>
        Array.isArray(clause) ? prefixWhereArguments(nodeVariable, clause) : clause,
      ),
      ...rest,
    ]
  }

  if (isRecord(first)) {
    return [
      Object.fromEntries(
        Object.entries(first).map(([key, value]) => [relationProperty(nodeVariable, key), value]),
      ),
      ...rest,
    ]
  }

  return arguments_
}

/**
Prefix the property of an orderBy argument list: the first argument (a
property name or a { field } descriptor) carries the property, the rest
are directions
*/
function relationOrderArguments(nodeVariable: string, arguments_: unknown[]): unknown[] {
  const [first, ...rest] = arguments_

  if (isRecord(first) && typeof first['field'] === 'string') {
    return [{ ...first, field: relationProperty(nodeVariable, first['field']) }, ...rest]
  }

  // Property -> direction map ({ name: 'DESC' }): every key is a bare
  // property name to prefix
  if (isRecord(first)) {
    return [
      Object.fromEntries(
        Object.entries(first).map(([key, value]) => [relationProperty(nodeVariable, key), value]),
      ),
      ...rest,
    ]
  }

  // A list of names / maps: prefix each entry
  if (Array.isArray(first)) {
    return [first.flatMap((entry) => relationOrderArguments(nodeVariable, [entry])), ...rest]
  }

  if (typeof first === 'string') {
    return [relationProperty(nodeVariable, first), ...rest]
  }

  return arguments_
}

/**
The restricted relation view a load spec callback decorates: only
where / orderBy / limit / skip exist on it, and every operation is
RECORDED — the loader replays wheres into the MATCH's WHERE and the
sort/page operations into the WITH clause that trims the related rows,
whatever order the callback called them in. Bare property names resolve
against the related node at replay time.
*/
function relationQuery(): { view: RelationQuery; operations: RecordedRelationOperation[] } {
  const operations: RecordedRelationOperation[] = []

  const view: RelationQuery = {
    where: (...arguments_: unknown[]) => {
      operations.push({ kind: 'where', arguments_ })

      return view
    },
    orderBy: (...arguments_: unknown[]) => {
      operations.push({ kind: 'order', arguments_ })

      return view
    },
    limit: (limit: number) => {
      operations.push({ kind: 'limit', arguments_: [limit] })

      return view
    },
    skip: (skip: number) => {
      operations.push({ kind: 'skip', arguments_: [skip] })

      return view
    },
    // NTS-594 — the callback can disable named read filters for its
    // relation's read, scoped to this relation only
    withoutFilters: (names: string[]) => {
      assertPublicWithoutFilters(names)

      operations.push({ kind: 'withoutFilters', arguments_: names })

      return view
    },
  }

  return { view, operations }
}

/**
Replay one recorded sort/page operation onto the WITH clause that trims
the related rows (a statement renders its own RETURN before its ORDER BY /
LIMIT, so the trim cannot ride the RETURN)
*/
function replayTrimOperation(
  sub: Builder,
  nodeVariable: string,
  operation: RecordedRelationOperation,
): void {
  switch (operation.kind) {
    case 'order': {
      sub.withOrder(...relationOrderArguments(nodeVariable, operation.arguments_))

      break
    }
    case 'skip': {
      const skip = operation.arguments_[0]

      if (typeof skip === 'number') {
        sub.withSkip(skip)
      }

      break
    }
    case 'limit': {
      const limit = operation.arguments_[0]

      if (typeof limit === 'number') {
        sub.withLimit(limit)
      }

      break
    }
    case 'where': {
      break
    }

    // Not a trim — handled by the filter merge in loadSpecCalls
    case 'withoutFilters': {
      break
    }
  }
}

/**
Emit the per-relation CALL subqueries a decorated load spec renders
(NTS-560): one `CALL { WITH this MATCH (this)-[...]-(node) WHERE … WITH
node ORDER BY … SKIP/LIMIT RETURN collect(node { projection }) AS
<key>_loaded }` per callback, placed before the RETURN so the projection
map reads the collected values.

Pattern comprehensions (the fragment a plain `true` request renders)
cannot carry ORDER BY / LIMIT — the subquery is the pragmatic shape that
keeps one statement, ordered/limited related reads, and full hydration.
*/
export function loadSpecCalls(
  builder: Builder,
  alias: string,
  schema: EntitySchema,
  withSpec: object | undefined,
  filters?: ReadFilterOptions,
): void {
  if (withSpec === undefined) {
    return
  }

  for (const relationship of schema.getRelationships()) {
    const callback = requestedSpec(withSpec, relationship.getKey())

    // Only decorating callbacks render CALL subqueries — plain requests
    // render as the standard comprehension fragment in projectionNode,
    // and nested spec objects (NTS-154) as specLevelPattern fragments
    // there too
    if (typeof callback !== 'function') {
      continue
    }

    const key = relationship.getKey()
    const target = relationship.getTarget()
    const targetSchema = getModel(target) as EntitySchema | undefined

    // A relationship-entity target needs its rel properties + type marker
    // in the collected value — the node projection below would lose them
    if (
      !(targetSchema instanceof EntitySchema) ||
      targetSchema.getType() === EntityType.RelationshipEntity
    ) {
      throw new NeodeError(
        `The load spec ("with") callback for "${key}" decorates relationships to node models only`,
      )
    }

    const nodeVariable = `${alias}_${key}_node`
    const { view, operations } = relationQuery()

    callback(view)

    builder.call((sub) => {
      sub.with(alias)
      sub.match(alias)
      sub
        .relationship(relationship.getType(), relationship.getDirection(), `${alias}_${key}_rel`)
        .to(nodeVariable, targetSchema.getLabels())

      // NTS-162 — the target model's named filters filter the collected
      // rows too (compileSub namespaces their parameters). The callback's
      // own disabled names stack on the read's (NTS-594)
      const disabled = operations
        .filter((operation) => operation.kind === 'withoutFilters')
        .flatMap((operation) => operation.arguments_)
        .filter((name): name is string => typeof name === 'string')

      const withoutFilters = [...(filters?.withoutFilters ?? []), ...disabled]

      applyReadFilters(
        sub,
        targetSchema,
        withoutFilters.length > 0 ? { withoutFilters } : filters,
        nodeVariable,
      )

      // Wheres filter the MATCH; the sort/page trim rides the WITH clause
      // (a statement renders its own RETURN before its ORDER BY / LIMIT)
      for (const operation of operations) {
        if (operation.kind !== 'where') {
          continue
        }

        sub.where(...prefixWhereArguments(nodeVariable, operation.arguments_))
      }

      sub.with(nodeVariable)

      for (const operation of operations) {
        replayTrimOperation(sub, nodeVariable, operation)
      }

      sub.return(
        `collect(${nodeVariable} { .*, ${EAGER_ID}: elementId(${nodeVariable}), ` +
          `${EAGER_LABELS}: labels(${nodeVariable}) }) AS ${loadSpecAlias(alias, key)}`,
      )

      return sub
    })
  }
}

/**
The RETURN map projection for a model's read query: all properties, the
hydration identity markers, full-entity eager relationships and every
projected property — one query per read.

`withSpec` (NTS-560, NTS-154) additionally renders requested non-eager
relationships: `true` renders the standard comprehension fragment, a
nested spec object renders the level's spec fragment (the NTS-498 shape,
keys validated down the target's declared relationship graph), and a
decorating callback renders `key: <key>_loaded` (`[0]` for singular) —
the alias the CALL subquery loadSpecCalls() published. Requested keys
count as loaded: the hydrated values materialize as own properties
through the regular eager hydration path.
*/
export function projectionNode(
  alias: string,
  schema: EntitySchema,
  withSpec?: object,
  context?: EagerFilterContext,
): string {
  validateWithSpec(schema, withSpec)

  const parts: string[] = [
    '.*',
    `${EAGER_ID}: elementId(${alias})`,
    `${EAGER_LABELS}: labels(${alias})`,
  ]

  // Requested fragments render first, so a decorated key overrides the
  // default eager pattern
  for (const relationship of schema.getRelationships()) {
    const isRequested = withSpec !== undefined && Object.hasOwn(withSpec, relationship.getKey())

    if (!isRequested) {
      continue
    }

    const key = relationship.getKey()
    const requested = requestedSpec(withSpec, key)

    if (requested === true) {
      parts.push(eagerPattern(1, alias, relationship, context))

      continue
    }

    // NTS-154 — a nested spec object parses against the target's schema
    // (validating its keys down the declared relationship graph) and
    // renders as a spec-level fragment, the same shape the per-instance
    // load spec (NTS-498) projects
    if (requested !== undefined && isRecord(requested)) {
      const targetSchema = parseTargetSchema(schema, relationship)

      parts.push(
        specLevelPattern(1, alias, relationship, parseLoadLevel(targetSchema, requested), context),
      )

      continue
    }

    if (requested !== undefined) {
      parts.push(`${key}: ${loadSpecAlias(alias, key)}${relationship.getMany() ? '' : '[0]'}`)
    }
  }

  // Full-entity eager relationships (existing eager machinery)
  for (const relationship of schema.getRelationships()) {
    const isRequested = withSpec !== undefined && Object.hasOwn(withSpec, relationship.getKey())

    if (isRequested || !relationship.getEager()) {
      continue
    }

    parts.push(eagerPattern(1, alias, relationship, context))
  }

  // Projected read-model properties
  for (const property of schema.getProperties()) {
    if (isProjectedProperty(property) && property.getType() !== PropertyType.COMPUTED) {
      parts.push(projectedProperty(alias, property, context))
    }
  }

  return `${alias} { ${parts.join(', ')} }`
}
