import { SPACES_ROUTE } from '../../../spaces/constants/routes.js'

export const X_OFFICE_ROUTE = {
  BASE: SPACES_ROUTE.BASE,
  PREFIX: 'xoffice',
  SETTINGS: 'settings',
  DOCUMENT: 'document',
  CALLBACK: 'callback'
} as const

export const API_X_OFFICE = `${X_OFFICE_ROUTE.BASE}/${X_OFFICE_ROUTE.PREFIX}`
export const API_X_OFFICE_SETTINGS = `${API_X_OFFICE}/${X_OFFICE_ROUTE.SETTINGS}`
export const API_X_OFFICE_DOCUMENT = `${API_X_OFFICE}/${X_OFFICE_ROUTE.DOCUMENT}`
export const API_X_OFFICE_CALLBACK = `${API_X_OFFICE}/${X_OFFICE_ROUTE.CALLBACK}`
