import { HttpErrorResponse, HttpEvent, HttpHandler, HttpInterceptor, HttpRequest, HttpXsrfTokenExtractor } from '@angular/common/http'
import { inject, Injectable, Injector } from '@angular/core'
import { HTTP_CSRF_IGNORED_METHODS } from '@sync-in-server/backend/src/applications/applications.constants'
import { LINK_ERROR } from '@sync-in-server/backend/src/applications/links/constants/links'
import { API_ADMIN_IMPERSONATE_LOGOUT } from '@sync-in-server/backend/src/applications/users/constants/routes'
import { CSRF_ERROR, CSRF_KEY, LINK_CONTEXT_PARAMETER } from '@sync-in-server/backend/src/authentication/constants/auth'
import { API_AUTH_LOGIN, API_AUTH_LOGOUT, API_AUTH_REFRESH } from '@sync-in-server/backend/src/authentication/constants/routes'
import { Observable, retry, shareReplay, throwError, timer } from 'rxjs'
import { catchError, finalize, switchMap } from 'rxjs/operators'
import { SERVICE_UNAVAILABLE_ERROR } from '../app.constants'
import { hasReservedUrlChars } from '../common/utils/functions'
import { SKIP_TRANSPORT_RECOVERY } from './auth.constants'
import { AuthService } from './auth.service'
import type { AuthLinkContext } from './interfaces/auth-link.interface'
import { AuthLinkService } from './auth-link.service'
import { LINK_HTTP_CONTEXT } from './utils/link-session'

@Injectable({
  providedIn: 'root'
})
export class AuthInterceptor implements HttpInterceptor {
  // Angular's base href is '/'. Reject a second slash or characters the browser may normalize or strip before resolving the URL.
  private readonly rootRelativeUrlPattern = /^\/(?![/\\\t\r\n])/
  private readonly injector = inject(Injector)
  private readonly xsrfTokenExtractor = inject(HttpXsrfTokenExtractor)
  private readonly authLink = inject(AuthLinkService)
  private refreshToken$?: Observable<boolean>
  private readonly retryCount = 3
  private readonly retryWaitMilliSeconds = 2000

  intercept(request: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
    // File API paths may contain raw reserved characters that must be encoded before the request is sent.
    const encodedUrl = hasReservedUrlChars(request.url)
    if (encodedUrl && encodedUrl !== request.url) {
      request = request.clone({ url: encodedUrl })
    }
    // HttpContext.get inserts its default value, so only read an override supplied by the caller.
    const requestedContext = request.context.has(LINK_HTTP_CONTEXT) ? request.context.get(LINK_HTTP_CONTEXT) : undefined
    const linkCandidate = requestedContext ? requestedContext.session : this.authLink.context()
    const isPublicLink = requestedContext?.isPublic ?? false
    const selectors = linkCandidate ? request.params.getAll(LINK_CONTEXT_PARAMETER) : null
    // An existing selector must match before this session can supply credentials or handle errors.
    const linkSession =
      linkCandidate &&
      (!selectors || (selectors.length === 1 && selectors[0] === linkCandidate.uuid)) &&
      this.rootRelativeUrlPattern.test(request.url)
        ? linkCandidate
        : null
    if (linkSession) {
      const needsCsrf = !HTTP_CSRF_IGNORED_METHODS.has(request.method)
      if (!selectors || needsCsrf) {
        request = request.clone({
          params: selectors ? request.params : request.params.set(LINK_CONTEXT_PARAMETER, linkSession.uuid),
          headers: needsCsrf ? request.headers.set(CSRF_KEY, linkSession.csrf) : request.headers
        })
      }
    }

    // Capture the transport policy before dispatch because HttpContext is mutable.
    const skipTransportRecovery =
      request.url === API_AUTH_LOGOUT || (request.context.has(SKIP_TRANSPORT_RECOVERY) && request.context.get(SKIP_TRANSPORT_RECOVERY))
    const response = next.handle(request)
    return response.pipe(
      catchError((initialError: HttpErrorResponse) => {
        // A dropped connection can leave the outcome of a multipart upload unknown.
        const canRetryTransport = initialError.status === 0 && !skipTransportRecovery && !(request.body instanceof FormData)
        const handleError = (error: HttpErrorResponse) => {
          // Public logout has an explicit link context and still needs CSRF recovery.
          if (linkSession) return this.handleLinkError(linkSession, error, isPublicLink)
          if (isPublicLink) return throwError(() => error)

          // A 503 also triggers service-unavailable handling for multipart requests unless the caller opted out.
          const handleUnavailable = error.status === 0 ? canRetryTransport : error.status === 503 && !skipTransportRecovery
          if (error.status !== 401 && !handleUnavailable) return throwError(() => error)

          // An explicit link selector stays out of account recovery even when the tab has no matching session.
          if (request.params.has(LINK_CONTEXT_PARAMETER)) return throwError(() => error)
          if (error.status === 401) {
            return this.rootRelativeUrlPattern.test(request.url) ? this.handleAuthorizationError(request, next, error) : throwError(() => error)
          }
          this.injector
            .get(AuthService)
            .logoutAccount(false, error.status === 0 ? SERVICE_UNAVAILABLE_ERROR : (error.error?.message ?? SERVICE_UNAVAILABLE_ERROR))
          return throwError(() => error)
        }

        if (!canRetryTransport) return handleError(initialError)
        // Use the final error for authentication recovery after the transport retry loop has ended.
        return this.retryTransport(response).pipe(catchError(handleError))
      })
    )
  }

  private retryTransport(response: Observable<HttpEvent<unknown>>): Observable<HttpEvent<unknown>> {
    // The timer schedules the first replay. RxJS handles the remaining attempts on the same response stream.
    return timer(this.retryWaitMilliSeconds).pipe(
      switchMap(() =>
        response.pipe(
          retry({
            count: this.retryCount - 1,
            delay: (error: HttpErrorResponse) => (error.status === 0 ? timer(this.retryWaitMilliSeconds) : throwError(() => error))
          })
        )
      )
    )
  }

  private handleLinkError(session: AuthLinkContext, error: HttpErrorResponse, isPublicLink: boolean): Observable<never> {
    const unauthorized = !isPublicLink && error.status === 401
    if (unauthorized && Object.values(LINK_ERROR).includes(error.error?.message)) {
      this.injector.get(AuthService).handleLinkSessionError(session, error)
      return throwError(() => error)
    }
    if (unauthorized || (error.status === 403 && error.error?.message === CSRF_ERROR.MISMATCH)) {
      // HEAD and non-JSON responses can hide the link error. Resume the session without replaying the failed request.
      return this.injector
        .get(AuthService)
        .resumeLinkSession(session)
        .pipe(switchMap(() => throwError(() => error)))
    }
    return throwError(() => error)
  }

  private handleAuthorizationError(request: HttpRequest<any>, next: HttpHandler, error: HttpErrorResponse): Observable<HttpEvent<any>> {
    console.debug('AuthInterceptor:', request.url, error.status)
    if ([API_AUTH_REFRESH, API_AUTH_LOGIN, API_AUTH_LOGOUT, API_ADMIN_IMPERSONATE_LOGOUT].indexOf(request.url) === -1) {
      return this.getRefreshToken().pipe(
        switchMap((authenticated) => (authenticated ? next.handle(this.refreshCSRFHeader(request)) : throwError(() => error)))
      )
    }
    return throwError(() => error)
  }

  private getRefreshToken(): Observable<boolean> {
    if (this.refreshToken$) {
      console.debug('AuthInterceptor: wait for refresh token')
      return this.refreshToken$
    }

    console.debug('AuthInterceptor: refreshing token')
    this.refreshToken$ = this.injector
      .get(AuthService)
      .refreshToken()
      .pipe(
        finalize(() => (this.refreshToken$ = undefined)),
        shareReplay({ bufferSize: 1, refCount: false })
      )
    return this.refreshToken$
  }

  private refreshCSRFHeader(request: HttpRequest<any>): HttpRequest<any> {
    if (HTTP_CSRF_IGNORED_METHODS.has(request.method)) {
      return request
    }

    const csrfToken = this.xsrfTokenExtractor.getToken()
    if (!csrfToken || request.headers.get(CSRF_KEY) === csrfToken) {
      return request
    }
    return request.clone({ headers: request.headers.set(CSRF_KEY, csrfToken) })
  }
}
