import { drizzle } from 'drizzle-orm/mysql2'
import type { DBSchema } from '../../../infrastructure/database/interfaces/database.interface.js'
import type { SharesQueries } from '../../shares/services/shares-queries.service.js'
import type { SpacesQueries } from '../../spaces/services/spaces-queries.service.js'
import { USER_PERMISSION, USER_PERMS_SEP, USER_ROLE } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { CommentsQueries } from './comments-queries.service.js'

describe(CommentsQueries.name, () => {
  const service = new CommentsQueries(drizzle.mock() as unknown as DBSchema, {} as SpacesQueries, {} as SharesQueries)

  it('builds space recents including NULLIF without query-level collation overrides', () => {
    const { sql: statement } = service.getRecentsFromSpaces('7', ['11'], 20, true).toSQL()

    expect(statement).toContain("NULLIF(CONCAT_WS('/', IF (`files`.`spaceExternalRootId` = `spaces_roots`.`id`, `spaces_roots`.`alias`, NULL)")
    expect(statement).not.toContain('COLLATE')
    expect(statement).toContain('`spaces`.`alias`')
    expect(statement).toContain('`spaces_roots`.`name`')
  })

  it('builds share recents without query-level collation overrides', () => {
    const { sql: statement } = service.getRecentsFromShares('7', ['13'], 20).toSQL()

    expect(statement).not.toContain('COLLATE')
    expect(statement).toContain('`shares`.`alias`')
    expect(statement).toContain('`shares`.`name`')
  })

  it('merges personal and space recents in exact descending comment ID order', async () => {
    const spacesQueries = {
      enabledSpaceIdentities: vi.fn().mockResolvedValue([{ id: '11' }])
    } as unknown as SpacesQueries
    const sharesQueries = {
      enabledShareIdentities: vi.fn().mockResolvedValue([])
    } as unknown as SharesQueries
    const queries = new CommentsQueries(drizzle.mock() as unknown as DBSchema, spacesQueries, sharesQueries)
    const user = new UserModel({
      id: '7',
      role: USER_ROLE.USER,
      permissions: [USER_PERMISSION.PERSONAL_SPACE, USER_PERMISSION.SPACES, USER_PERMISSION.SHARES].join(USER_PERMS_SEP)
    })
    const personal = {
      id: '9007199254740992',
      content: 'Personal comment',
      modifiedAt: new Date(0),
      author: { login: 'author', fullName: 'Comment author', email: 'author@example.test' },
      file: { name: 'file.txt', path: 'files/personal', mime: 'text/plain', inTrash: 0, fromSpace: 0, fromShare: 0 }
    }
    const space = {
      ...personal,
      id: '9007199254740993',
      content: 'Space comment',
      file: { ...personal.file, path: 'files/project', fromSpace: 1, displayRootName: 'Project' }
    }
    vi.spyOn(queries, 'getRecentsFromPersonal').mockResolvedValueOnce([personal])
    const getSpaceRecents = vi.spyOn(queries, 'getRecentsFromSpaces').mockResolvedValueOnce([space])
    const getShareRecents = vi.spyOn(queries, 'getRecentsFromShares')

    const recents = await queries.getRecentsFromUser(user, 10)

    expect(spacesQueries.enabledSpaceIdentities).toHaveBeenCalledWith('7')
    expect(sharesQueries.enabledShareIdentities).toHaveBeenCalledWith('7', 0)
    expect(getSpaceRecents).toHaveBeenCalledWith('7', ['11'], 20, true)
    expect(getShareRecents).not.toHaveBeenCalled()
    expect(recents.map(({ id }) => id)).toEqual(['9007199254740993', '9007199254740992'])
  })
})
