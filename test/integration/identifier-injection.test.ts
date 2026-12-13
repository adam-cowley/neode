import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { NodeEntity, Property } from '../../src/decorators'
import { NeodeError } from '../../src/errors'
import { Repository } from '../../src/repository'
import { openBackend, type TestBackend } from './support/backend'

// NTS-573 — hostile strings reach the database as quoted identifiers or
// not at all; they never execute as Cypher.

@NodeEntity()
class InjectionItem {
  @Property({ type: 'string', unique: true }) sku: string
  @Property({ type: 'string' }) name: string
}

describe('identifier injection (NTS-573)', () => {
  let backend: TestBackend
  let items: Repository<InjectionItem>

  beforeAll(async () => {
    backend = await openBackend()
    items = backend.neode.getRepository(InjectionItem)
  })

  afterEach(async () => {
    await backend.clearGraph()
  })

  afterAll(async () => {
    await backend.close()
  })

  it('upsert stores a hostile undeclared key as a property name and deletes nothing', async () => {
    const hostile = 'name} DETACH DELETE x //'

    await items.upsert({ sku: 'victim', name: 'keep me' })
    await items.upsert({ sku: 'a', name: 'A', [hostile]: 'payload' })

    const result = await backend.connection.run(
      'MATCH (n:InjectionItem) RETURN count(n) AS total, count(n[$hostile]) AS hostile',
      { hostile },
    )

    expect(result.records[0]?.get('total')).toBe(2)
    expect(result.records[0]?.get('hostile')).toBe(1)
  })

  it('rejects a hostile order direction and quotes a hostile order field', async () => {
    await items.upsert({ sku: 'a', name: 'A' })

    await expect(
      items.findAll({}, { order: { name: 'ASC; MATCH (x) DETACH DELETE x //' } }),
    ).rejects.toThrow(NeodeError)

    // An order key must be a DECLARED property: a hostile one fails closed
    // at the model check and nothing is deleted
    await expect(items.findAll({}, { order: 'name} DETACH DELETE x //' })).rejects.toThrow(
      NeodeError,
    )
    expect(await items.findAll()).toHaveLength(1)
  })

  // GHSA-qc7v-72fw-pxp7 (neogma): the server decodes the unicode escape of a
  // backtick before parsing, so it must be normalised like a literal one.
  // The payloads are built from char codes so no literal backtick appears.
  describe.each(['\\u0060', '\\uu0060', '\\U00000060'])('unicode-escaped backtick %s', (escape) => {
    const closer = `name${escape} = 1 RETURN this UNION MATCH (s:Secret) RETURN s AS this //`

    it('is rejected as an undeclared order field and leaks nothing', async () => {
      await items.upsert({ sku: 'a', name: 'A' })
      await backend.connection.run('CREATE (:Secret {sku: "leak"})')

      await expect(items.findAll({}, { order: closer })).rejects.toThrow(NeodeError)

      expect(await items.findAll()).toHaveLength(1)
    })

    it('stores a hostile undeclared upsert key as a property name and creates nothing', async () => {
      await items.upsert({ sku: 'a', name: 'A', [`x${escape} MERGE (:Pwned) //`]: 'payload' })

      const result = await backend.connection.run('MATCH (p:Pwned) RETURN count(p) AS total')

      expect(result.records[0]?.get('total')).toBe(0)
    })
  })

  it('quotes a hostile where() key into a nonexistent property (NTS-675)', async () => {
    await items.upsert({ sku: 'a', name: 'A' })

    const { Builder } = await import('../../src/query')

    // Quoted: the hostile key becomes a quoted identifier — on every
    // engine an undefined variable reference, so the statement fails
    // closed (never executes) and the row survives
    const built = new Builder()
      .match('n', 'InjectionItem')
      .where('name} DETACH DELETE x //', 'payload')
      .where('n.name', 'A')
      .return('n')
      .build()

    expect(built.query).toContain('`name} DETACH DELETE x //` =')
    await expect(backend.connection.run(built.query, built.params)).rejects.toThrow()
    expect(await items.findAll()).toHaveLength(1)
  })
})
