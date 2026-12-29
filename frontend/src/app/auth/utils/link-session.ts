import { HttpContext, HttpContextToken } from '@angular/common/http'
import { API_PUBLIC_LINK_DOWNLOAD } from '@sync-in-server/backend/src/applications/links/constants/routes'
import { LINK_CONTEXT_PARAMETER } from '@sync-in-server/backend/src/authentication/constants/auth'
import type { AuthLinkContext, AuthLinkHttpContext } from '../interfaces/auth-link.interface'

/**
 * Selects authentication and error handling for one Angular HTTP request.
 *
 * Requests without this token inherit the active link in the tab, if any.
 * Set `session` to `null` to opt out, for example when refreshing an account
 * session or submitting a link password. Pass a session to use its UUID and
 * CSRF token for a specific link, for example during an upload or logout.
 * The interceptor sends the UUID as `linkContext` and adds CSRF on unsafe requests.
 *
 * `isPublic: true` lets the caller handle a 401. A logout with an explicit
 * session still uses link CSRF recovery.
 */
export const LINK_HTTP_CONTEXT = new HttpContextToken<AuthLinkHttpContext | undefined>(() => undefined)

export function linkHttpContext(session: AuthLinkContext | null, isPublic = false): HttpContext {
  return new HttpContext().set(LINK_HTTP_CONTEXT, { session, isPublic })
}

export function linkRequestUrl(url: string, linkUuid: string | null): string {
  if (!linkUuid) return url

  // Native previews and downloads bypass HttpClient and pass the selector in the API URL.
  try {
    const parsed = new URL(url, window.location.href)
    if (parsed.origin !== window.location.origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return url
    // Let the server validate an explicit selector as supplied.
    if (parsed.searchParams.has(LINK_CONTEXT_PARAMETER)) return url

    const path = decodeURI(parsed.pathname)
    if (!path.startsWith('/api/')) return url
    // A public download for a different link selects its session from the UUID in the route.
    if (path.startsWith(`${API_PUBLIC_LINK_DOWNLOAD}/`) && path !== `${API_PUBLIC_LINK_DOWNLOAD}/${linkUuid}`) return url

    parsed.searchParams.set(LINK_CONTEXT_PARAMETER, linkUuid)
    return url.startsWith('/') && !url.startsWith('//') ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.href
  } catch {
    return url
  }
}
