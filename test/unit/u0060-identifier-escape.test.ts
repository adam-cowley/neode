import { describe, expect, it } from 'vitest'
import { quote, quoteLabel, safeKey } from '../../src/query/quote'

// GHSA-qc7v-72fw-pxp7: Neo4j decodes these escapes to a backtick before parsing,
// so each one must be neutralised, including inside an already-quoted value.
const ESCAPES = ['\\u0060', '\\uu0060', '\\uuu0060', '\\U00000060']
const INJECTION = ' = 1 RETURN n UNION MATCH (s:Secret) RETURN s AS n //'

describe('unicode-escaped backtick in identifiers', () => {
  it.each(ESCAPES)('quote() turns %s into a doubled, contained backtick', (escape) => {
    const quoted = quote(`email${escape}${INJECTION}`)

    expect(quoted).toBe('`email``' + INJECTION + '`')
    expect(quoted).not.toContain(escape)
  })

  it('leaves an unrelated backslash sequence alone', () => {
    expect(quote('a\\n')).toBe('`a\\n`')
  })

  it('safeKey() still renders a plain declared key readably', () => {
    expect(safeKey('email')).toBe('email')
  })

  it.each(ESCAPES)('safeKey() quotes a hostile bare key carrying %s', (escape) => {
    expect(safeKey(`name${escape}${INJECTION}`)).toBe('`name``' + INJECTION + '`')
  })

  it.each(ESCAPES)('safeKey() re-quotes a pre-quoted key carrying %s', (escape) => {
    const hostile = '`x' + escape + INJECTION + '`'
    const safe = safeKey(hostile)

    expect(safe).not.toContain(escape)
    expect(safe).not.toBe(hostile)
  })

  it('safeKey() still passes a clean pre-quoted key through unchanged', () => {
    expect(safeKey('`my key`')).toBe('`my key`')
  })

  it.each(ESCAPES)('quoteLabel() re-quotes a pre-quoted label carrying %s', (escape) => {
    const hostile = '`Widget' + escape + INJECTION + '`'
    const safe = quoteLabel(hostile)

    expect(safe).not.toContain(escape)
    expect(safe).not.toBe(hostile)
  })

  it('quoteLabel() still passes a clean pre-quoted label through unchanged', () => {
    expect(quoteLabel('`My Label`')).toBe('`My Label`')
  })
})
