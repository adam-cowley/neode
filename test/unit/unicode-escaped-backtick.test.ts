import { describe, expect, it } from 'vitest'
import { Builder } from '../../src/query'
import { orderTerms } from '../../src/query/order-spec'
import { propertyReference, quote, quoteLabel, quoteLabels, safeKey } from '../../src/query/quote'
import {
  createFulltextStatement,
  dropFulltextStatement,
} from '../../src/services/schema/fulltext.service'
import {
  createVectorStatement,
  dropVectorStatement,
} from '../../src/services/schema/vector.service'

/**
 * GHSA-qc7v-72fw-pxp7 (neogma) — Neo4j decodes the Cypher unicode escape
 * for a backtick (six characters: backslash, u, 0, 0, 6, 0) before it
 * tokenises the statement, so an identifier carrying one closes its own
 * quoting. quote() and every pass-through must neutralise it like a literal
 * backtick.
 */

const ESCAPES = ['\\u0060', '\\uu0060', '\\uuu0060', '\\U00000060']
const INJECTION = ' = 1 RETURN n UNION MATCH (s:Secret) RETURN s AS n //'

describe('unicode-escaped backtick in identifiers', () => {
  it.each(ESCAPES)('quote() normalises %s to a doubled backtick', (escape) => {
    const quoted = quote(`email${escape}${INJECTION}`)

    expect(quoted).toBe('`email``' + INJECTION + '`')
    expect(quoted).not.toContain('\\')
  })

  it('leaves ordinary backslashes and other escapes alone', () => {
    expect(quote('a\\b')).toBe('`a\\b`')
    expect(quote('a\\u0041')).toBe('`a\\u0041`')
  })

  it.each(ESCAPES)('safeKey() re-quotes a pre-quoted key carrying %s', (escape) => {
    const safe = safeKey('`x' + escape + ' MATCH (n) DETACH DELETE n //`')

    expect(safe).not.toContain('\\')
    // the whole text became ONE identifier: every inner backtick is doubled
    expect(safe).toBe('```x`` MATCH (n) DETACH DELETE n //```')
  })

  it('safeKey() and quoteLabel() still pass a clean pre-quoted identifier through', () => {
    expect(safeKey('`my key`')).toBe('`my key`')
    expect(quoteLabel('`My Label`')).toBe('`My Label`')
  })

  it.each(ESCAPES)('quoteLabel() / quoteLabels() neutralise %s', (escape) => {
    expect(quoteLabel(`Person${escape}:Admin`)).not.toContain('\\')
    expect(quoteLabels(`A${escape}:B`)).not.toContain('\\')
    expect(quoteLabels('`A' + escape + ':B`')).toBe('```A``:B```')
  })

  it('propertyReference() and Builder keys never emit the escape', () => {
    expect(propertyReference('n', `id\\u0060${INJECTION}`)).not.toContain('\\')

    const { query } = new Builder()
      .match('n', 'Person')
      .where(`email\\u0060${INJECTION}`, 'x')
      .return('n')
      .build()

    expect(query).not.toContain('\\u0060')
  })

  it('order specs (the model-read services path) never emit the escape', () => {
    const terms = orderTerms({ [`name\\u0060${INJECTION}`]: 'ASC' }, 'this')

    expect(terms.join(' ')).not.toContain('\\')
  })

  it('full-text and vector index statements quote hostile names', () => {
    const hostile = 'idx\\u0060 IF NOT EXISTS //'

    expect(createFulltextStatement({ label: 'A', properties: ['b'], name: hostile })).not.toContain(
      '\\',
    )
    expect(dropFulltextStatement(hostile)).toBe(
      'DROP FULLTEXT INDEX `idx`` IF NOT EXISTS //` IF EXISTS',
    )
    expect(dropVectorStatement('a b')).toBe('DROP VECTOR INDEX `a b` IF EXISTS')
    expect(
      createVectorStatement({ label: 'A', property: 'p', dimensions: 3, name: hostile }),
    ).not.toContain('\\')
  })

  it('keeps plain index names readable', () => {
    expect(dropFulltextStatement('person_name')).toBe('DROP FULLTEXT INDEX person_name IF EXISTS')
  })
})

describe('sub-query parameter scan (single-pass lexer)', () => {
  it('namespaces references that follow an apostrophe inside a quoted identifier', () => {
    const { query, params } = new Builder()
      .match('n', 'ScanPerson')
      .call((sub) => sub.match('m').where("m.a'b", 1).where('m.c', 2).return('m'), ['n'])
      .return('n')
      .build()

    // every reference in the text has a namespaced parameter
    for (const [, name] of query.matchAll(/\$(\w+)/g)) {
      expect(Object.keys(params)).toContain(name)
    }

    expect(query).toMatch(/\$sub0_where_m_c/)
  })

  it('does not treat a backslash inside a backtick identifier as an escape', () => {
    const { query, params } = new Builder()
      .match('n', 'ScanPerson')
      .call((sub) => sub.match('m').where('m.x\\', 1).where('m.y', 2).return('m'), ['n'])
      .return('n')
      .build()

    for (const [, name] of query.matchAll(/\$(\w+)/g)) {
      expect(Object.keys(params)).toContain(name)
    }

    expect(query).toMatch(/\$sub0_where_m_y/)
  })
})
