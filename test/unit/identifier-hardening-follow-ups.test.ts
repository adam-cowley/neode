/**
Follow-ups to the unicode-escaped-backtick fix (GHSA-qc7v-72fw-pxp7): the
other places an untrusted string could still reach a statement as Cypher
or switch off a read filter.
*/
import { describe, expect, it } from 'vitest'
import { NodeEntity, OneToMany, Primary, Property } from '../../src/decorators'
import type { ConnectionProvider } from '../../src/driver/types'
import { NeodeError } from '../../src/errors/index'
import { Neode } from '../../src/neode.service'
import { prefixWhereArguments } from '../../src/projection/projection'
import { getModel } from '../../src/meta'
import { Builder } from '../../src/query'
import { applyModelOrder, assertOrderKeys } from '../../src/query/order-spec'
import { Property as SetProperty } from '../../src/query/property'
import { buildMergeQuery } from '../../src/services/query/bulk.service'
import { versionBump } from '../../src/services/write-utilities'

@NodeEntity()
class HardenPost {
  @Primary()
  @Property({ type: 'string' })
  id: string

  @OneToMany(() => HardenComment, 'HAS')
  comments: HardenComment[]
}

@NodeEntity()
class HardenComment {
  @Primary()
  @Property({ type: 'string' })
  id: string
}

describe('related-query where() replay never forwards raw Cypher', () => {
  const HOSTILE = 'true) OR (true'

  it('quotes a hostile string first argument', () => {
    expect(prefixWhereArguments('node', [HOSTILE, 1])).toEqual(['node.`true) OR (true`', 1])
  })

  it('prefixes every clause of the array form instead of passing it through', () => {
    const [prefixed] = prefixWhereArguments('node', [[[HOSTILE], ['name', 'Adam']]])

    expect(prefixed).toEqual([['node.`true) OR (true`'], ['node.name', 'Adam']])
  })

  it('quotes the keys of the object form', () => {
    expect(prefixWhereArguments('node', [{ [HOSTILE]: 1 }])).toEqual([
      { 'node.`true) OR (true`': 1 },
    ])
  })

  it('renders the array form as a quoted property reference, never a raw predicate', () => {
    const [prefixed] = prefixWhereArguments('node', [[[HOSTILE]]])

    const { query } = new Builder()
      .match('node', 'Comment')
      .where(...[prefixed])
      .return('node')
      .build()

    expect(query).toContain('node.`true) OR (true`')
    expect(query).not.toMatch(/\(true\)\s*\)?\s*RETURN/)
  })
})

describe('lazy relation load rejects withoutFilters ["*"]', () => {
  const neode = new Neode({} as unknown as ConnectionProvider)

  it('load() / loadRelation() throws before any statement runs', async () => {
    await expect(
      neode.loadRelation(HardenPost, { id: 'p1' }, 'comments', { withoutFilters: ['*'] }),
    ).rejects.toThrow(NeodeError)
  })
})

describe('Builder alias checks', () => {
  const HOSTILE_ALIAS = 'n) OR true OR (n'

  it.each([
    ['whereNotPattern', () => new Builder().whereNotPattern(HOSTILE_ALIAS, 'T')],
    ['whereLabel', () => new Builder().whereLabel(HOSTILE_ALIAS, 'T')],
    ['orderByLabel', () => new Builder().orderByLabel(HOSTILE_ALIAS, 'T')],
    ['withFilters', () => new Builder().withFilters(HardenPost, HOSTILE_ALIAS)],
  ])('%s rejects a hostile alias', (_name, build) => {
    expect(build).toThrow(NeodeError)
  })

  it('still accepts plain aliases', () => {
    const { query } = new Builder()
      .match('n', 'Person')
      .whereNotPattern('n', 'KNOWS')
      .whereLabel('n', 'Active')
      .return('n')
      .build()

    expect(query).toContain('NOT (n)')
    expect(query).toContain('n:Active')
  })
})

describe('SET key prefix', () => {
  it('quotes a hostile leading segment instead of splitting on its first dot', () => {
    const rendered = new SetProperty('n} DETACH DELETE n //.x', 'set_0').toString()

    expect(rendered).toBe('`n} DETACH DELETE n //.x` = $set_0')
  })

  it('keeps plain alias.key references readable', () => {
    expect(new SetProperty('this.name', 'set_0').toString()).toBe('this.name = $set_0')
    expect(new SetProperty('this.first name', 'set_0').toString()).toBe(
      'this.`first name` = $set_0',
    )
    expect(new SetProperty('this', 'set_0', '+=').toString()).toBe('this += $set_0')
  })
})

describe('declared keys in hand-composed statements', () => {
  const HOSTILE_KEY = 'id} DETACH DELETE n //'

  it('buildMergeQuery quotes a hostile match key on both sides of the pattern', () => {
    const query = buildMergeQuery(['Person'], [HOSTILE_KEY])

    expect(query).toContain('`id} DETACH DELETE n //`: row.`id} DETACH DELETE n //`')
  })

  it('versionBump quotes a hostile version key and keeps plain ones readable', () => {
    expect(versionBump('this', HOSTILE_KEY)).toBe('coalesce(this.`id} DETACH DELETE n //`, 0) + 1')
    expect(versionBump('this', 'version')).toBe('coalesce(this.version, 0) + 1')
  })

  it('a unicode-escaped backtick in a declared key cannot close the identifier', () => {
    expect(versionBump('this', 'v\\u0060 DETACH DELETE n //')).not.toContain('\\')
  })
})

describe('order specs are checked against the model', () => {
  it('assertOrderKeys accepts declared keys in every OrderSpec form', () => {
    const schema = getModel(HardenPost)

    expect(() => assertOrderKeys(schema, 'id')).not.toThrow()
    expect(() => assertOrderKeys(schema, ['id', { id: 'DESC' }])).not.toThrow()
    expect(() => assertOrderKeys(schema, { field: 'id', order: 'ASC' })).not.toThrow()
    expect(() => assertOrderKeys(schema, undefined)).not.toThrow()
  })

  it('rejects an undeclared key in every form, naming the declared ones', () => {
    const schema = getModel(HardenPost)

    expect(() => assertOrderKeys(schema, 'nmae')).toThrow(/Unknown property "nmae".*id/)
    expect(() => assertOrderKeys(schema, ['id', { nope: 'ASC' }])).toThrow(NeodeError)
    expect(() => assertOrderKeys(schema, { field: 'nope' })).toThrow(NeodeError)
    // a relationship key is not a sortable property
    expect(() => assertOrderKeys(schema, 'comments')).toThrow(NeodeError)
  })

  it('applyModelOrder renders declared keys and refuses the rest before touching the builder', () => {
    const schema = getModel(HardenPost)
    const builder = new Builder().match('this', 'HardenPost')

    expect(() => applyModelOrder(builder, schema, 'id} DETACH DELETE this //')).toThrow(NeodeError)

    applyModelOrder(builder, schema, { id: 'DESC' })

    expect(builder.return('this').build().query).toContain('ORDER BY this.id DESC')
  })
})
