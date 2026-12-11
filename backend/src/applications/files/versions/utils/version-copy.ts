import { HttpException, HttpStatus } from '@nestjs/common'
import fs from 'node:fs/promises'
import path from 'node:path'
import { SPACE_OPERATION } from '../../../spaces/constants/spaces.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import type { SpacesManager } from '../../../spaces/services/spaces-manager.service.js'
import { haveSpaceEnvPermissions } from '../../../spaces/utils/permissions.js'
import type { UserModel } from '../../../users/models/user.model.js'
import { filePathIdentity, isInternalStorageEntry, isPathInside } from '../../core/utils/files.js'

export async function resolveRevisionCopyParent(
  spacesManager: SpacesManager,
  user: UserModel,
  space: SpaceEnv
): Promise<{ parent: SpaceEnv; dev: bigint; ino: bigint } | undefined> {
  if (user.isLink || !space.enabled || !space.dbFile || space.dbFile.inTrash || space.inTrashRepository) return
  // Sharing or anchoring a single file does not grant access to its physical siblings.
  if (space.getFileRootContext()) return
  const segments = space.url.split('/')
  if (segments.length < 3) return
  try {
    const parent = await spacesManager.spaceEnv(user, segments.slice(0, -1))
    if (!parent?.enabled || parent.inTrashRepository || !haveSpaceEnvPermissions(parent, SPACE_OPERATION.ADD)) return

    const parentPath = path.resolve(parent.realPath)
    if (parentPath !== path.dirname(space.realPath) || !isPathInside(parent.realBasePath, parentPath, true)) return
    const [basePath, realParentPath] = await Promise.all([fs.realpath(parent.realBasePath), fs.realpath(parentPath)])
    if (realParentPath.split(path.sep).some(isInternalStorageEntry)) return

    const relativePath = path.relative(parent.realBasePath, parentPath)
    const expectedPath = path.resolve(basePath, relativePath)
    if (expectedPath !== realParentPath) {
      if (filePathIdentity(expectedPath) !== filePathIdentity(realParentPath)) return
      // Check each component when the filesystem uses a different case or Unicode spelling. Only the configured root may be a symlink.
      let directory = basePath
      for (const segment of relativePath.split(path.sep)) {
        directory = path.join(directory, segment)
        if (!(await fs.lstat(directory)).isDirectory()) return
      }
    }

    const stats = await fs.stat(realParentPath, { bigint: true })
    if (stats.isDirectory()) return { parent, dev: stats.dev, ino: stats.ino }
  } catch (error) {
    if (error instanceof HttpException && [HttpStatus.BAD_REQUEST, HttpStatus.FORBIDDEN, HttpStatus.NOT_FOUND].includes(error.getStatus())) return
    const { code } = error as NodeJS.ErrnoException
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(code ?? '')) throw error
  }
}
