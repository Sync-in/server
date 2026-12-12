import type { FileLockProps } from '../../core/interfaces/file-props.interface.js'
import type { OnlyOfficeConfig } from './only-office.interfaces.js'

export interface OnlyOfficeReqDto {
  documentServerUrl: string
  config: OnlyOfficeConfig
  hasLock: false | FileLockProps
}
