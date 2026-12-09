import { Pipe, PipeTransform } from '@angular/core'
import type { FileLockProps } from '@sync-in-server/backend/src/applications/files/core/interfaces/file-props.interface'

export function hasSameFileLock(current: FileLockProps | undefined, incoming: FileLockProps): boolean {
  return (
    !!current &&
    current.owner.id === incoming.owner.id &&
    current.owner.login === incoming.owner.login &&
    current.owner.fullName === incoming.owner.fullName &&
    current.owner.email === incoming.owner.email &&
    current.app === incoming.app &&
    current.info === incoming.info &&
    current.isExclusive === incoming.isExclusive
  )
}

export function fileLockPropsToString(lock: FileLockProps): string {
  const lockInfo = `${lock.info ? `${lock.info}` : ''}${lock.app ? ` ${lock.app}` : ''}`
  return `${lock.owner.fullName} (${lock.owner.email})${lockInfo ? ` - ${lockInfo}` : ''}`
}

@Pipe({
  name: 'fileLockFormatPipe',
  pure: true,
  standalone: true
})
export class FileLockFormatPipe implements PipeTransform {
  transform(lock: FileLockProps): string {
    if (!lock) return 'unknown'
    return fileLockPropsToString(lock)
  }
}
