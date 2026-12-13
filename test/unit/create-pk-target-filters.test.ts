/**
A pk-value relationship target on create is a READ of the target model: its
named filters (tenancy, soft delete) apply, and an enforce claim only lands on
a target nobody else holds. Captured against a scripted runner — no database.
*/
import { describe, expect, it } from 'vitest'
import { Filter, NodeEntity, OneToOne, Property, SoftDelete, Uuid } from '../../src/decorators'
import { INTERNAL_ID } from '../../src/constants'
import type { QueryOutput, Runner } from '../../src/driver/types'
import { getModel } from '../../src/meta'
import { Direction } from '../../src/query'
import { createNodeAndRelationships } from '../../src/services/write-utilities'
import { clearFilterParams, setFilterParams } from '../../src/services/query/filters'

@NodeEntity()
@SoftDelete()
@Filter({ name: 'tenant', where: 'node.tenant = $tenant' })
class PkAuthor {
  @Uuid({ primary: true })
  id: string

  @Property({ type: 'string' })
  tenant: string

  @Property({ type: 'string', unique: true })
  holderId: string | undefined
}

@NodeEntity()
class PkPost {
  @Uuid({ primary: true })
  id: string

  @OneToOne({ type: 'AUTHORED_BY', target: () => PkAuthor, direction: Direction.OUTGOING })
  author: PkAuthor | undefined
}

@NodeEntity()
class PkClaimingPost {
  @Uuid({ primary: true })
  id: string

  @OneToOne({
    type: 'AUTHORED_BY',
    target: () => PkAuthor,
    direction: Direction.OUTGOING,
    cardinality: 'one',
    enforce: 'holderId',
  })
  author: PkAuthor | undefined
}

@NodeEntity()
class PkStealingPost {
  @Uuid({ primary: true })
  id: string

  @OneToOne({
    type: 'AUTHORED_BY',
    target: () => PkAuthor,
    direction: Direction.OUTGOING,
    cardinality: 'one',
    enforce: 'holderId',
    claimConflict: 'detach',
  })
  author: PkAuthor | undefined
}

function capture(): { queries: string[]; params: unknown[]; run: Runner['run'] } {
  const queries: string[] = []
  const params: unknown[] = []

  return {
    queries,
    params,
    run: async (query: string, parameters?: unknown): Promise<QueryOutput> => {
      queries.push(query)
      params.push(parameters)

      return {
        records: [{ get: (name: string) => (name === INTERNAL_ID ? 'elem-1' : undefined) }],
      } as unknown as QueryOutput
    },
  }
}

const ID = '7e6c3c6a-0000-4000-8000-000000000001'
const AUTHOR = '7e6c3c6a-0000-4000-8000-000000000002'

describe('pk-value relationship targets on create', () => {
  it('apply the target model read filters (tenancy + soft delete)', async () => {
    setFilterParams('tenant', 'acme')

    try {
      const runner = capture()

      await createNodeAndRelationships({ run: runner.run } as unknown as Runner, getModel(PkPost), {
        id: ID,
        author: AUTHOR,
      })

      const root = runner.queries[0] ?? ''

      expect(root).toContain('NOT author_0_target:')
      expect(root).toMatch(/tenant = \$tenant/)
      expect(JSON.stringify(runner.params[0])).toContain('acme')
    } finally {
      clearFilterParams()
    }
  })

  it('fails closed when a filter param has no value instead of skipping the filter', async () => {
    clearFilterParams()

    await expect(
      createNodeAndRelationships({ run: capture().run } as unknown as Runner, getModel(PkPost), {
        id: ID,
        author: AUTHOR,
      }),
    ).rejects.toThrow(/tenant/)
  })

  it('only claims an enforce target nobody else holds', async () => {
    setFilterParams('tenant', 'acme')

    try {
      const runner = capture()

      await createNodeAndRelationships(
        { run: runner.run } as unknown as Runner,
        getModel(PkClaimingPost),
        { id: ID, author: AUTHOR },
      )

      const root = runner.queries[0] ?? ''

      expect(root).toMatch(/\(\w+\.`holderId` IS NULL OR \w+\.`holderId` = \$enforce_claim_\w+\)/)
      expect(JSON.stringify(runner.params[0])).toContain(ID)
    } finally {
      clearFilterParams()
    }
  })

  it('leaves the opt-in detach policy unguarded', async () => {
    setFilterParams('tenant', 'acme')

    try {
      const runner = capture()

      await createNodeAndRelationships(
        { run: runner.run } as unknown as Runner,
        getModel(PkStealingPost),
        { id: ID, author: AUTHOR },
      )

      expect(runner.queries[0] ?? '').not.toContain('IS NULL OR')
    } finally {
      clearFilterParams()
    }
  })
})
