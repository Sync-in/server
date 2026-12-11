import { fileNameWithSuffix } from '../../../common/utils/functions'
import { dJs } from '../../../common/utils/time'
import type { StoreService } from '../../../store/store.service'
import { SPACES_PATH } from '../../spaces/spaces.constants'

export function canShowFileVersions(store: StoreService): boolean {
  const files = store.filesSelection()
  return (
    store.server().files.versionsEnabled &&
    !store.user()?.isLink &&
    store.repository() !== SPACES_PATH.TRASH &&
    files.length === 1 &&
    !files[0].isDir &&
    !files[0].isDisabled
  )
}

export function suggestedVersionCopyName(fileName: string, versionDate: string): string {
  const extensionStart = fileName.lastIndexOf('.')
  const stem = extensionStart > 0 ? fileName.slice(0, extensionStart) : fileName
  const extension = extensionStart > 0 ? fileName.slice(extensionStart) : ''
  return fileNameWithSuffix(stem, ` (${dJs(versionDate).format('YYYY-MM-DD HH-mm-ss')})`, extension)
}
