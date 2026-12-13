/**
A property in a SET clause: `property operator $param`
or, inline in a pattern, `property: $param`.
With `isRaw`, the value renders verbatim (an inline Cypher
expression, NTS-460) instead of a parameter reference.
*/
import { safeKey } from './quote.js'

export class Property {
  private readonly key: string
  private readonly param: string
  private readonly operator: string = '='
  /**
  True when the value renders verbatim (an inline Cypher expression)
  */
  private readonly isRawValue: boolean

  constructor(key: string, parameter: string, operator = '=', isRaw = false) {
    this.key = key
    this.param = isRaw ? parameter : `$${parameter}`
    this.operator = operator
    this.isRawValue = isRaw
  }

  get isRaw(): boolean {
    return this.isRawValue
  }

  toString(): string {
    // Keys arrive as composed references (`alias.key` from the write
    // services, a bare alias with `+=`) — the leading alias is only kept
    // verbatim when it is a plain identifier, and quote only the trailing
    // property-key segment; a pre-quoted segment passes through
    // (safeKey is idempotent, NTS-675). Anything else (`n} DETACH DELETE
    // n //.x`) is one hostile key: it is quoted whole, never split.
    const match = /^([A-Za-z_][A-Za-z0-9_]*\.)([\s\S]*)$/.exec(this.key)
    const left = match === null ? safeKey(this.key) : `${match[1] ?? ''}${safeKey(match[2] ?? '')}`

    return `${left} ${this.operator} ${this.param}`.trim()
  }

  toInlineString(): string {
    return `${safeKey(this.key)}: ${this.param}`.trim()
  }
}
