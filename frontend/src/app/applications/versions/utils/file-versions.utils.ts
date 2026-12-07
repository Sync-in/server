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
