import { FILES_ROUTE } from '../../core/constants/routes.js'

export const FILES_VERSIONS_ROUTE = {
  DOWNLOAD: 'download',
  RESTORE: 'restore'
} as const

export const API_FILES_VERSIONS = `${FILES_ROUTE.BASE}/versions`
export const API_FILES_VERSIONS_DOWNLOAD = `${API_FILES_VERSIONS}/${FILES_VERSIONS_ROUTE.DOWNLOAD}`
export const API_FILES_VERSIONS_RESTORE = `${API_FILES_VERSIONS}/${FILES_VERSIONS_ROUTE.RESTORE}`
