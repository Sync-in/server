import { uniquePermissions } from '../../../common/functions.js'
import { FileDBProps } from '../../files/core/interfaces/file-db-props.interface.js'
import type { FileProps, FileRootContext } from '../../files/core/interfaces/file-props.interface.js'
import { FileTaskProps } from '../../files/tasks/models/file-task.js'
import { FILE_OPERATION } from '../../files/core/constants/operations.js'
import type { File } from '../../files/core/schemas/file.interface.js'
import { getProps } from '../../files/core/utils/files.js'
import { UserModel } from '../../users/models/user.model.js'
import { SPACE_ALIAS, SPACE_ALL_OPERATIONS, SPACE_OPERATION, SPACE_PERMS_SEP, SPACE_REPOSITORY, SPACE_ROLE } from '../constants/spaces.js'
import type { Space } from '../schemas/space.interface.js'
import { dbFileFromSpace, realPathFromSpace } from '../utils/paths.js'
import { getEnvPermissions, removePermissions } from '../utils/permissions.js'

export class SpaceEnv implements Pick<Space, 'id' | 'alias' | 'name' | 'enabled' | 'versionsEnabled'> {
  /* the space environment determines the context of access, permissions and the targeted resource */
  id!: number
  alias!: string
  name!: string
  enabled: boolean = true
  versionsEnabled = true
  // space or share permissions
  permissions!: string
  role!: SPACE_ROLE
  repository!: SPACE_REPOSITORY
  // in share case the root is the file of the share
  root?: {
    // if the id equal to 0, the root is located inside the space (not in the user files)
    // in share case, the id is equal to the file id
    id: number | File['id']
    alias: string
    name: string
    // root space permissions
    permissions: string
    // root owner (file owner)
    owner?: { id: number; login: string }
    // root.externalPath or share.externalPath
    externalPath?: string
    // in share case, if defined, it's an external child share and this is its highest parent share id
    externalParentShareId?: number
    file?: {
      // space and root are only used when the space is a share
      id: File['id'] | null
      path: string
      inTrash: boolean
      space?: { id: number; alias: string }
      root?: { id: number; externalPath: string }
    }
  }
  paths!: string[]

  // computed properties
  url!: string
  relativeUrl!: string
  realPath!: string
  realBasePath!: string
  dbFile!: FileDBProps
  // merged permissions from space and root
  envPermissions!: string
  // setup() sets exactly one of these three repository flags from the requested URL.
  inFilesRepository = false
  /** Access through `trash`. Use `dbFile.inTrash` for the stored file's state. */
  inTrashRepository = false
  /** Access through `shares`, including the virtual listing. */
  inSharesRepository = false
  /** The personal space can be accessed through `files` or `trash`. */
  inPersonalSpace = false
  /** The virtual `shares` listing. setup() skips path resolution and dbFile creation. */
  inSharesList = false
  // quota
  storageUsage!: number
  storageQuota!: number | null
  quotaIsExceeded = false
  // event
  task?: { id: string; type: FILE_OPERATION; cacheKey: string; props: FileTaskProps }

  constructor(props: Partial<SpaceEnv>, rootAlias: string | null = '', mustHaveRoot = true) {
    Object.assign(this, props)
    if (mustHaveRoot && (this.root?.id === null || this.root?.id === undefined)) {
      /* The root is a resource located inside the space but not anchored, this is why we set the id to 0 and the permissions are inherited */
      this.root = { id: 0, alias: rootAlias as string, name: rootAlias as string, permissions: this.permissions }
    }
    this.quotaIsExceeded = !!this.storageQuota && this.storageUsage >= this.storageQuota
  }

  setup(
    user: UserModel,
    repository: SPACE_REPOSITORY,
    rootAlias: string | null,
    paths: string[],
    urlSegments: string[],
    skipEndpointProtection = false
  ) {
    // Ordering is important here
    this.setRepository(repository)
    this.setPaths(user, rootAlias, paths)
    this.setPermissions(skipEndpointProtection)
    this.setUrls(urlSegments)
  }

  setPermissions(skipEndpointProtection = false) {
    if (this.role === SPACE_ROLE.IS_MANAGER) {
      /* If the user or the user groups have a manger role in this space, allow all permissions on space (but not on root) */
      this.permissions = SPACE_ALL_OPERATIONS
    } else {
      /* The permissions are not unique since they can come from several user groups */
      this.permissions = uniquePermissions(this.permissions)
    }
    if (this.inPersonalSpace) {
      /* The user space must have all rights when a no anchored root is targeted  */
      this.permissions = SPACE_ALL_OPERATIONS
    }
    /* If no root was anchored inherits from space permissions */
    if (this.root?.id === 0) {
      this.root.permissions = this.permissions
    }
    /* If we are in a root space, we have to intersect the space & the root permissions */
    this.envPermissions = getEnvPermissions(this, this.root)
    /* Protects against the deletion of virtual endpoints */
    if (
      !skipEndpointProtection &&
      this.envPermissions.indexOf(SPACE_OPERATION.DELETE) > -1 &&
      ((this.inFilesRepository && !this.paths.length && (this.root?.id || !this.root?.alias)) ||
        (this.inSharesRepository && !this.paths.length && (this.root?.id || this.root?.externalPath)))
    ) {
      this.envPermissions = removePermissions(this.envPermissions, [SPACE_OPERATION.DELETE])
    }
  }

  setPaths(user: UserModel, rootAlias: string | null, paths: string[]) {
    this.paths = this.inSharesRepository && rootAlias ? [rootAlias, ...paths] : paths
    if (!this.inSharesList) {
      // realPathFromSpace may throw a FileError exception
      ;[this.realBasePath, this.realPath] = realPathFromSpace(user, this, true)
      this.dbFile = dbFileFromSpace(user.id, this)
    }
  }

  browsePermissions(): string {
    const permissions = getEnvPermissions(this, this.root)
    if (this.inPersonalSpace) {
      return permissions
        .split(SPACE_PERMS_SEP)
        .filter((p: string) => p !== SPACE_OPERATION.SHARE_INSIDE)
        .join(SPACE_PERMS_SEP)
    } else {
      return permissions
    }
  }

  getFileProps(): Promise<FileProps> {
    return getProps(this.realPath, this.dbFile.path)
  }

  getFileRootContext(): FileRootContext | undefined {
    if (this.paths?.length !== 0) return undefined
    if (this.inSharesRepository) return { alias: this.alias, name: this.name }
    if (this.root?.id) return { alias: this.root.alias, name: this.root.name }
    return undefined
  }

  willExceedQuota(contentLength: number): boolean {
    if (this.storageQuota) {
      return contentLength > this.storageQuota - this.storageUsage
    }
    return false
  }

  private setRepository(repository: SPACE_REPOSITORY) {
    this.repository = repository
    this.inFilesRepository = repository === SPACE_REPOSITORY.FILES
    this.inTrashRepository = repository === SPACE_REPOSITORY.TRASH
    this.inSharesRepository = repository === SPACE_REPOSITORY.SHARES
    this.inSharesList = this.inSharesRepository && this.id === 0
    this.inPersonalSpace = this.alias === SPACE_ALIAS.PERSONAL
  }

  private setUrls(urlSegments: string[]) {
    this.url = urlSegments.join('/')
    this.relativeUrl = urlSegments.length <= 2 ? '.' : urlSegments.slice(2).join('/')
  }
}
