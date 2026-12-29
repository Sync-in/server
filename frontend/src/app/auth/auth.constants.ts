import { HttpContextToken } from '@angular/common/http'

export const AUTH_PATHS = {
  BASE: 'auth',
  LOGIN: 'login'
}

// Let the caller handle network failures and service unavailability.
export const SKIP_TRANSPORT_RECOVERY = new HttpContextToken<boolean>(() => false)
