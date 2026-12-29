import { Pipe, PipeTransform } from '@angular/core'
import { linkRequestUrl } from '../../../../auth/utils/link-session'

@Pipe({ name: 'fileThumbnailUrl' })
export class FileThumbnailUrlPipe implements PipeTransform {
  transform(url: string, size: number, linkUuid: string | null): string {
    return linkRequestUrl(`${url}?size=${size}`, linkUuid)
  }
}
