import { HttpStatus, StandardSchemaValidationPipe } from '@nestjs/common'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { FastifyAuthenticatedRequest } from '../../../authentication/interfaces/auth-request.interface.js'
import { configuration } from '../../../configuration/config.environment.js'
import { AvailabilityModule } from '../../../infrastructure/availability/availability.module.js'
import { Cache } from '../../../infrastructure/cache/cache.service.js'
import { DB_TOKEN_PROVIDER } from '../../../infrastructure/database/constants.js'
import { DatabaseModule } from '../../../infrastructure/database/database.module.js'
import type { DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import { dbGetInsertedUnsignedId } from '../../../infrastructure/database/utils.js'
import { sharesMembers } from '../../shares/schemas/shares-members.schema.js'
import { shares } from '../../shares/schemas/shares.schema.js'
import { SharesQueries } from '../../shares/services/shares-queries.service.js'
import { SPACE_REPOSITORY } from '../../spaces/constants/spaces.js'
import { SpaceModel } from '../../spaces/models/space.model.js'
import { spacesMembers } from '../../spaces/schemas/spaces-members.schema.js'
import { spaces } from '../../spaces/schemas/spaces.schema.js'
import { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_PERMS_SEP, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { users } from '../../users/schemas/users.schema.js'
import { FILE_REPOSITORY } from '../core/constants/operations.js'
import { API_FILES_SEARCH } from '../core/constants/routes.js'
import { FilesQueries } from '../core/services/files-queries.service.js'
import { FilesSearchController } from './files-search.controller.js'
import { FilesContentStore } from './models/files-content-store.js'
import type { FileContent } from './schemas/file-content.interface.js'
import { FilesContentStoreMySQL } from './services/adapters/files-content-store-mysql.service.js'
import { FilesContentIndexer } from './services/files-content-indexer.service.js'
import { FilesContentParser } from './services/files-content-parser.service.js'
import { FilesSearchManager } from './services/files-search-manager.service.js'
import { genIndexingKey } from './utils/indexing.js'

describe('File search (e2e)', () => {
  const { spacesPath } = configuration.applications.files
  const contentIndexingEnabled = configuration.applications.files.contentIndexing.enabled
  const suffix = randomUUID().slice(0, 8)
  const spaceAlias = `e2e-search-space-${suffix}`
  const shareAlias = `e2e-search-share-${suffix}`
  const term = 'searchfixture'
  const spaceFile = { path: `${SPACE_REPOSITORY.FILES}/${spaceAlias}`, name: `space-${term}.txt` }
  const shareFile = { path: `${SPACE_REPOSITORY.SHARES}/${shareAlias}`, name: `share-${term}.txt` }
  const indexes: string[] = []

  let app: NestFastifyApplication
  let db: DBSchema
  let store: FilesContentStore
  let storageRoot: string
  let member: UserModel
  let memberId: string
  let spaceId: string
  let shareId: string

  beforeAll(async () => {
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-in-search-e2e-'))
    configuration.applications.files.spacesPath = path.join(storageRoot, 'spaces')
    configuration.applications.files.contentIndexing.enabled = true

    const module = await Test.createTestingModule({
      imports: [AvailabilityModule, DatabaseModule],
      controllers: [FilesSearchController],
      providers: [
        FilesSearchManager,
        FilesContentParser,
        FilesQueries,
        SpacesQueries,
        SharesQueries,
        { provide: FilesContentStore, useClass: FilesContentStoreMySQL },
        { provide: FilesContentIndexer, useValue: {} },
        { provide: Cache, useValue: { genSlugKey: (...args: unknown[]) => args.join(':'), get: async () => undefined, set: async () => true } }
      ]
    }).compile()
    module.useLogger(['fatal'])
    const adapter = new FastifyAdapter()
    app = module.createNestApplication<NestFastifyApplication>(adapter)
    adapter.getInstance().addHook('onRequest', async (request) => {
      Object.assign(request as FastifyAuthenticatedRequest, { user: member })
    })
    app.useGlobalPipes(new StandardSchemaValidationPipe())
    await app.init()

    db = await module.resolve<DBSchema>(DB_TOKEN_PROVIDER)
    store = module.get(FilesContentStore)
    const login = `e2e-search-member-${suffix}`
    const permissions = [USER_PERMISSION.SPACES, USER_PERMISSION.SHARES].join(USER_PERMS_SEP)
    memberId = dbGetInsertedUnsignedId(
      await db.insert(users).values({ login, email: `${login}@example.test`, password: 'password', role: USER_ROLE.USER, permissions })
    )
    member = new UserModel({ id: memberId, login, role: USER_ROLE.USER, permissions })

    spaceId = dbGetInsertedUnsignedId(await db.insert(spaces).values({ alias: spaceAlias, name: 'Search space' }))
    await db.insert(spacesMembers).values({ spaceId, userId: memberId, permissions: 'd' })
    const externalPath = path.join(storageRoot, 'share')
    shareId = dbGetInsertedUnsignedId(await db.insert(shares).values({ alias: shareAlias, name: 'Search share', externalPath }))
    await db.insert(sharesMembers).values({ shareId, userId: memberId, permissions: 'd' })

    for (const { id, repository, directory, file } of [
      { id: spaceId, repository: FILE_REPOSITORY.SPACE, directory: SpaceModel.getFilesPath(spaceAlias), file: spaceFile },
      { id: shareId, repository: FILE_REPOSITORY.SHARE, directory: externalPath, file: shareFile }
    ]) {
      await fs.mkdir(directory, { recursive: true })
      await fs.writeFile(path.join(directory, file.name), term)
      const index = store.getIndexName(genIndexingKey(id, repository))
      indexes.push(index)
      expect(await store.createIndex(index)).toBe(true)
      expect(
        await store.insertRecord(
          index,
          { ...file, id: '1', dev: '1', mime: 'text/plain', size: term.length, mtime: Date.now(), content: term },
          suffix
        )
      ).toBe(true)
    }
  })

  afterAll(async () => {
    try {
      for (const index of indexes) await store.dropIndex(index)
      if (shareId) await db.delete(shares).where(eq(shares.id, shareId))
      if (spaceId) await db.delete(spaces).where(eq(spaces.id, spaceId))
      if (memberId) await db.delete(users).where(eq(users.id, memberId))
    } finally {
      try {
        await app?.close()
      } finally {
        configuration.applications.files.spacesPath = spacesPath
        configuration.applications.files.contentIndexing.enabled = contentIndexingEnabled
        if (storageRoot) await fs.rm(storageRoot, { recursive: true, force: true })
      }
    }
  })

  async function expectSearchResults(expected: Pick<FileContent, 'path' | 'name'>[]) {
    for (const fullText of [false, true]) {
      const response = await app.inject({ method: 'SEARCH', url: API_FILES_SEARCH, payload: { content: term, fullText } })
      expect(response.statusCode, response.body).toBe(HttpStatus.OK)
      const results = response.json<FileContent[]>().map(({ path, name }) => ({ path, name }))
      expect(results, `fullText=${fullText}`).toHaveLength(expected.length)
      expect(results, `fullText=${fullText}`).toEqual(expect.arrayContaining(expected))
    }
  }

  it('excludes a space and a share from both search modes when disabled', async () => {
    await expectSearchResults([spaceFile, shareFile])

    await db.update(spaces).set({ enabled: false }).where(eq(spaces.id, spaceId))
    await expectSearchResults([shareFile])

    await db.update(shares).set({ enabled: false }).where(eq(shares.id, shareId))
    await expectSearchResults([])
  })
})
