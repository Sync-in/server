import type { FileLockProps } from '../../core/interfaces/file-props.interface.js'
import type { XOfficeConfig } from './x-office.interfaces.js'

export interface XOfficeReqDto {
  documentServerUrl: string
  config: XOfficeConfig
  hasLock: false | FileLockProps
}
