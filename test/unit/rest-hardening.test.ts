/**
The REST handlers' mass-assignment and read-oracle protections: hidden /
protected properties are neither filterable, sortable nor advertised;
create / update bodies lose library-managed properties and (by default)
relationship keys.
*/
import { describe, expect, it } from 'vitest'
import {
  CreatedAt,
  Hidden,
  NodeEntity,
  OneToMany,
  Property,
  Protected,
  UpdatedAt,
  Uuid,
  Version,
} from '../../src/decorators'
import { getModel } from '../../src/meta'
import {
  handleCreate,
  handleList,
  handleOntology,
  handleUpdate,
  listFilter,
} from '../../src/rest/index'

@NodeEntity()
class RestHardenTag {
  @Uuid({ primary: true })
  id!: string
}

@NodeEntity()
class RestHardenUser {
  @Uuid({ primary: true })
  id!: string

  @Property({ type: 'string' })
  name!: string

  @Hidden()
  @Property({ type: 'string' })
  passwordHash!: string

  @Protected()
  @Property({ type: 'string' })
  apiKey!: string

  @Version()
  @Property({ type: 'number' })
  version!: number

  @CreatedAt()
  @Property({ type: 'string' })
  createdAt!: string

  @UpdatedAt()
  @Property({ type: 'string' })
  updatedAt!: string

  @OneToMany(() => RestHardenTag, 'HAS_TAG')
  tags!: RestHardenTag[]
}

describe('hidden and protected properties are not an oracle', () => {
  const schema = getModel(RestHardenUser)

  it('listFilter drops filters on hidden / protected properties', () => {
    expect(listFilter(schema, { name: 'Adam', passwordHash: 'guess', apiKey: 'guess' })).toEqual({
      name: 'Adam',
    })
  })

  it('handleList ignores order on a hidden / protected property', async () => {
    const captured: Record<string, unknown>[] = []
    const neode = {
      paginate: (_model: unknown, _filter: unknown, options: Record<string, unknown>) => {
        captured.push(options)

        return Promise.resolve({ items: [], total: 0, page: 1, limit: 25, totalPages: 0 })
      },
    }

    await handleList(neode as never, RestHardenUser, { order: 'apiKey' })
    await handleList(neode as never, RestHardenUser, { order: 'name', sort: 'desc' })

    expect(Object.hasOwn(captured[0] ?? {}, 'order')).toBe(false)
    expect(captured[1]?.['order']).toEqual({ name: 'DESC' })
  })

  it('the ontology index does not advertise hidden / protected properties', () => {
    const body = handleOntology(['RestHardenUser']).body as {
      entities: { name: string; properties: { name: string }[] }[]
    }

    const names = body.entities[0]?.properties.map((property) => property.name) ?? []

    expect(names).toContain('name')
    expect(names).not.toContain('passwordHash')
    expect(names).not.toContain('apiKey')
  })
})

describe('create / update bodies cannot set library-managed state', () => {
  const body = {
    name: 'Adam',
    version: 999,
    createdAt: '1970-01-01T00:00:00Z',
    updatedAt: '1970-01-01T00:00:00Z',
    tags: ['someone-elses-tag'],
  }

  function recordingNeode(): { neode: never; writes: Record<string, unknown>[] } {
    const writes: Record<string, unknown>[] = []

    const neode = {
      create: (_model: unknown, properties: Record<string, unknown>) => {
        writes.push(properties)

        return Promise.resolve(Object.assign(new RestHardenUser(), { id: 'u1', name: 'Adam' }))
      },
      find: () => Promise.resolve(Object.assign(new RestHardenUser(), { id: 'u1', name: 'Adam' })),
      update: (_entity: unknown, properties: Record<string, unknown>) => {
        writes.push(properties)

        return Promise.resolve({})
      },
    }

    return { neode: neode as never, writes }
  }

  it('create drops version / timestamps / relationship keys by default', async () => {
    const { neode, writes } = recordingNeode()

    await handleCreate(neode, RestHardenUser, body)

    expect(writes[0]).toEqual({ name: 'Adam' })
  })

  it('update drops them too', async () => {
    const { neode, writes } = recordingNeode()

    await handleUpdate(neode, RestHardenUser, 'u1', body)

    expect(writes[0]).toEqual({ name: 'Adam' })
  })

  it('relationship keys pass through only with allowRelationships', async () => {
    const { neode, writes } = recordingNeode()

    await handleCreate(neode, RestHardenUser, body, { allowRelationships: true })

    expect(writes[0]).toEqual({ name: 'Adam', tags: ['someone-elses-tag'] })
  })
})
