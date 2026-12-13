import { NeodeError } from '../errors/neode-error.js'

/**
Cypher unicode escapes that decode to a backtick: `\u0060` (any number of
`u`s, the Java-style spelling) and `\U00000060`. Neo4j decodes these BEFORE
it tokenises the statement, so a six-character `\u0060` inside a quoted
identifier closes it exactly like a literal backtick would — it has to be
neutralised the same way (GHSA-qc7v-72fw-pxp7, the same bypass in neogma).
*/
const BACKTICK_ESCAPE = /\\(?:u+0060|U00000060)/g
const FIRST_BACKTICK_ESCAPE = /\\(?:u+0060|U00000060)/

/**
Replace every unicode-escaped backtick with a literal one, so the doubling
that follows covers it. Over-matching is harmless: the result is always a
literal backtick, which quote() then doubles.
*/
function normaliseBackticks(identifier: string): string {
  return identifier.replaceAll(BACKTICK_ESCAPE, '`')
}

/**
Backtick-quote a Cypher identifier (label, relationship type, property key).

Identifiers cannot be bound as query parameters, so anything that reaches a
statement as an identifier is escaped instead: backticks double (`` `a``b` ``)
— unicode-escaped backticks (`\u0060`) are normalised to literal ones first,
because the server decodes them before parsing — which also makes values from
outside the schema injection-safe.
*/
export function quote(identifier: string): string {
  return `\`${normaliseBackticks(identifier).replaceAll('`', '``')}\``
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
const REFERENCE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/
const DEGREES = /^\d*(\.\.\d*)?$/
const DIRECTIONS = new Set(['ASC', 'ASCENDING', 'DESC', 'DESCENDING'])

/**
Quote a property key only when it is not already a plain identifier, so
declared keys keep their readable `n.name` rendering while hostile ones
(`name} DETACH DELETE x //`) are escaped. Idempotent (NTS-675): a fully
backtick-quoted key (`` `my key` ``) passes through unchanged, so callers
may hand a pre-quoted reference through safeKey twice without it being
double-quoted.
*/
export function safeKey(key: string): string {
  return IDENTIFIER.test(key) || isPreQuoted(key) ? key : quote(key)
}

const PRE_QUOTED_LABEL = /^`(?:[^`]|``)*`$/

/**
True for an already backtick-quoted identifier that is safe to pass through.
Text carrying a unicode-escaped backtick never is: the server would decode
the escape and close the identifier early, so it is re-quoted instead.
*/
function isPreQuoted(text: string): boolean {
  return PRE_QUOTED_LABEL.test(text) && !FIRST_BACKTICK_ESCAPE.test(text)
}

/**
Backtick-quote a node label only when needed. Idempotent (NTS-585): a
plain identifier (`Person`) and an already backtick-quoted label
(`` `My Label` ``) pass through unchanged, so callers may pass pre-quoted
labels without them being double-quoted.
*/
export function quoteLabel(label: string): string {
  return IDENTIFIER.test(label) || isPreQuoted(label) ? label : quote(label)
}

/**
`alias` or `alias.property` reference for a ref-to-ref predicate (NTS-656):
every dot-segment must be a non-empty identifier and is quoted only when
not plain (safeKey) — plain aliases keep their readable rendering while
hostile text (`a; DETACH DELETE x`) is escaped into a single identifier,
injection-safe.
*/
export function quoteReference(reference: string, where: string): string {
  const segments = reference.split('.')

  if (segments.includes('')) {
    throw new NeodeError(
      `Invalid reference ${JSON.stringify(reference)} in ${where} — expected an alias or ` +
        'alias.property made of plain identifiers. Pass e.g. "other" or "p.unitsInStock".',
    )
  }

  return segments.map((segment) => safeKey(segment)).join('.')
}

/**
Split a colon-joined label string (`'A:B'`) into its labels. A colon inside
a backtick-quoted identifier is not a separator (`` `A:B` `` is one label).
*/
function splitLabelList(labels: string): string[] {
  const parts: string[] = []
  let current = ''
  let isInsideQuotes = false
  let index = 0

  while (index < labels.length) {
    const char = labels.charAt(index)

    index++

    if (isInsideQuotes) {
      current += char

      if (char === '`') {
        // doubled backtick stays inside the identifier
        if (labels.charAt(index) === '`') {
          current += '`'
          index++
        } else {
          isInsideQuotes = false
        }
      }
    } else if (char === '`') {
      isInsideQuotes = true
      current += char
    } else if (char === ':') {
      parts.push(current)
      current = ''
    } else {
      current += char
    }
  }

  parts.push(current)

  return parts
}

/**
Colon-joined label pattern for a label or list: the string form may carry
several labels (`'A:B'`), an array is one label per entry. Plain labels
keep their readable rendering, everything else is escaped (see quoteLabel).
*/
export function quoteLabels(labels: string | string[]): string {
  const list = Array.isArray(labels) ? labels : splitLabelList(labels)

  return list.map(quoteLabel).join(':')
}

/**
`alias.key` with the key escaped as needed (see safeKey).
*/
export function propertyReference(alias: string, key: string): string {
  return `${alias}.${safeKey(key)}`
}

/**
Assert a value is a plain Cypher variable name (alias). Aliases cannot be
escaped without changing meaning, so anything else is rejected.
*/
export function assertAlias(alias: string, where: string): string {
  if (!IDENTIFIER.test(alias)) {
    throw new NeodeError(
      `Invalid alias ${JSON.stringify(alias)} in ${where} — aliases must be plain identifiers ` +
        '([A-Za-z_][A-Za-z0-9_]*). Pass a simple name such as "t1".',
    )
  }

  return alias
}

/**
Assert a value is an alias or a dotted `alias.property` reference.
*/
export function assertReference(reference: string, where: string): string {
  if (!REFERENCE.test(reference)) {
    throw new NeodeError(
      `Invalid reference ${JSON.stringify(reference)} in ${where} — expected an alias or ` +
        'alias.property made of plain identifiers. Pass e.g. "times" or "t1.name".',
    )
  }

  return reference
}

/**
Validate an ORDER BY direction: ASC / DESC (or the long forms), any case,
or empty for none. Returns the normalised upper-case direction.
*/
export function assertDirection(direction: string, where = 'orderBy'): string {
  const normalised = direction.trim().toUpperCase()

  if (normalised !== '' && !DIRECTIONS.has(normalised)) {
    throw new NeodeError(
      `Invalid order direction ${JSON.stringify(direction)} in ${where} — ` +
        'direction must be "ASC" or "DESC". Pass one of those (case-insensitive).',
    )
  }

  return normalised
}

/**
The operators a three-argument where() accepts. The operator renders into
the statement (it cannot be bound), so anything outside this set is
rejected — whereRaw() is the escape hatch for anything else (NTS-675).
*/
const WHERE_OPERATORS = new Set([
  '=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  'IN',
  'NOT IN',
  'CONTAINS',
  'STARTS WITH',
  'ENDS WITH',
  '=~',
])

/**
Validate the operator parameter of a three-argument where(): one of the
comparison / membership / string / regex operators, any case. Unknown
operators throw naming whereRaw() — a hostile operator would otherwise
render straight into the predicate.
*/
export function assertWhereOperator(operator: string): string {
  const normalised = operator.trim().toUpperCase()

  if (!WHERE_OPERATORS.has(normalised)) {
    throw new NeodeError(
      `Invalid where operator ${JSON.stringify(operator)} — supported operators are ` +
        `${[...WHERE_OPERATORS].join(', ')}. Pass one of those, or whereRaw() for anything else.`,
    )
  }

  return normalised
}

/**
The operators a parameterised set() accepts (Cypher's SET operators; the
label-set spelling flows through the same slot). Rendered into the
statement, so anything else is rejected — setExpr() is the escape hatch
(NTS-675).
*/
const SET_OPERATORS = new Set(['=', '+=', '-='])

/**
Validate the operator parameter of set() / onCreateSet() / onMatchSet().
*/
export function assertSetOperator(operator: string): string {
  if (!SET_OPERATORS.has(operator)) {
    throw new NeodeError(
      `Invalid set operator ${JSON.stringify(operator)} — supported operators are ` +
        `${[...SET_OPERATORS].join(', ')}. Pass one of those, or setExpr() for expressions.`,
    )
  }

  return operator
}

/**
Validate variable-length degrees: `2`, `1..3`, `..3`, `1..`, `..`.
*/
export function assertDegrees(degrees: number | string): string {
  const text = String(degrees)

  if (!DEGREES.test(text)) {
    throw new NeodeError(
      `Invalid relationship degrees ${JSON.stringify(text)} — expected digits with an optional ` +
        '".." range. Pass e.g. 2, "1..3" or "..3".',
    )
  }

  return text
}

/**
LIMIT / SKIP / depth caps must be a safe non-negative integer: they are
interpolated into the statement, not bound.
*/
export function assertCount(value: number, what: 'limit' | 'skip' | 'depth'): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new NeodeError(
      `Invalid ${what} ${String(value)} in query — ${what} must be a non-negative integer. ` +
        `Pass a whole number >= 0 to ${what}().`,
    )
  }

  return value
}
