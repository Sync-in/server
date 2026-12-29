import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { Router } from '@angular/router'
import { CLIENT_MISSING_ERROR, CLIENT_TOKEN_EXPIRED_ERROR } from '@sync-in-server/backend/src/applications/sync/constants/auth'
import type { SyncClientAuthenticatedRegistration } from '@sync-in-server/backend/src/applications/sync/interfaces/sync-client-auth.interface'
import { API_ADMIN_IMPERSONATE_LOGOUT } from '@sync-in-server/backend/src/applications/users/constants/routes'
import { CSRF_ERROR } from '@sync-in-server/backend/src/authentication/constants/auth'
import {
  API_AUTH_LOGIN,
  API_AUTH_LOGOUT,
  API_AUTH_REFRESH,
  API_AUTH_SETTINGS,
  API_TWO_FA_LOGIN_VERIFY
} from '@sync-in-server/backend/src/authentication/constants/routes'
import type { LoginResponseDto } from '@sync-in-server/backend/src/authentication/dto/login-response.dto'
import type { AuthLinkResponse } from '@sync-in-server/backend/src/authentication/interfaces/auth-link.interface'
import type { AuthOIDCSettings } from '@sync-in-server/backend/src/authentication/providers/oidc/auth-oidc.interfaces'
import type { TwoFaResponseDto, TwoFaVerifyDto } from '@sync-in-server/backend/src/authentication/providers/two-fa/auth-two-fa.dtos'
import { currentTimeStamp } from '@sync-in-server/backend/src/common/shared'
import { RETRYABLE_CONNECTION_ERROR_CODES } from '@sync-in-server/backend/src/infrastructure/constants'
import { catchError, EMPTY, finalize, map, Observable, of, shareReplay, throwError } from 'rxjs'
import { switchMap, tap } from 'rxjs/operators'
import { SERVICE_INTERRUPTION_ERROR, SERVICE_UNAVAILABLE_ERROR } from '../app.constants'
import { LINKS_PATH } from '../applications/links/links.constants'
import { USER_PATH } from '../applications/users/user.constants'
import { UserService } from '../applications/users/user.service'
import { EVENT } from '../electron/constants/events'
import { Electron } from '../electron/electron.service'
import { LayoutService } from '../layout/layout.service'
import { StoreService } from '../store/store.service'
import { AUTH_PATHS } from './auth.constants'
import type { AuthOIDCQueryParams, AuthResult } from './auth.interface'
import { AUTH_RATE_LIMIT_ERROR_MESSAGE, getAuthRetryAfter, isDesktopRateLimitError } from './auth.utils'
import type { AuthLinkContext } from './interfaces/auth-link.interface'
import { AuthLinkService } from './auth-link.service'
import { linkHttpContext } from './utils/link-session'

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  public returnUrl: string
  public electron = inject(Electron)
  private authSettings: AuthOIDCSettings | false = null
  private exitingLink = false
  private readonly http = inject(HttpClient)
  private readonly router = inject(Router)
  private readonly store = inject(StoreService)
  private readonly userService = inject(UserService)
  private readonly layout = inject(LayoutService)
  private readonly authLink = inject(AuthLinkService)
  private readonly linkSessionResumes = new WeakMap<AuthLinkContext, Observable<void>>()

  private _refreshExpiration = parseInt(localStorage.getItem('refresh_expiration') || '0', 10) || 0

  get refreshExpiration(): number {
    return this._refreshExpiration
  }

  set refreshExpiration(value: number) {
    // allow 60 seconds for concurrent requests
    this._refreshExpiration = value !== 0 ? value + 60 : value
    localStorage.setItem('refresh_expiration', value.toString())
  }

  private _accessExpiration = parseInt(localStorage.getItem('access_expiration') || '0', 10) || 0

  get accessExpiration(): number {
    return this._accessExpiration
  }

  set accessExpiration(value: number) {
    // allow 60 seconds for concurrent requests
    this._accessExpiration = value !== 0 ? value + 60 : value
    localStorage.setItem('access_expiration', value.toString())
  }

  login(login: string, password: string): Observable<AuthResult> {
    return this.http.post<LoginResponseDto>(API_AUTH_LOGIN, { login, password }, { context: linkHttpContext(null) }).pipe(
      switchMap((r: LoginResponseDto) => {
        // 2FA - first step (code page)
        if (r.server.twoFaEnabled && r.user.twoFaEnabled) {
          this.accessExpiration = r.token.access_2fa_expiration
          this.refreshExpiration = this.accessExpiration
          return of<AuthResult>({ success: true, twoFaEnabled: true, message: null })
        }
        // Desktop Client Login
        if (this.electron.enabled) {
          return this.electron.register(login, password)
        }
        // Web Login
        this.initUserFromResponse(r)
        return of<AuthResult>({ success: true, message: null })
      }),
      catchError((e: HttpErrorResponse) => {
        console.error(e)
        const retryAfter = getAuthRetryAfter(e)
        return of<AuthResult>({
          success: false,
          message: e?.error?.message ?? e?.message,
          retryAfter
        })
      })
    )
  }

  logout() {
    const linkSession = this.authLink.context()
    if (linkSession) {
      this.logoutLink(linkSession)
      return
    }
    this.logoutAccount()
  }

  logoutAccount(expired = false, errorMsg?: string) {
    if (this.electron.enabled && errorMsg !== undefined) {
      this.layout.sendNotification('error', SERVICE_INTERRUPTION_ERROR, errorMsg)
      return
    }
    if (!errorMsg && this.store.userImpersonate()) {
      this.logoutImpersonateUser()
      return
    }
    if (!this.authLink.context()) {
      this.userService.disconnectWebSocket()
    }
    this.clearCookies()
      .pipe(
        finalize(() => {
          this.accessExpiration = 0
          this.refreshExpiration = 0
          // Account logout can complete after the user enters a link view.
          if (this.authLink.context()) return
          this.layout.clean()
          this.store.clean()
          this.router.navigate([AUTH_PATHS.BASE, AUTH_PATHS.LOGIN]).catch(console.error)
          if (errorMsg) {
            this.layout.sendNotification('error', SERVICE_INTERRUPTION_ERROR, errorMsg)
          } else if (expired) {
            this.layout.sendNotification('warning', 'Session has expired', 'Please sign in')
          }
        })
      )
      .subscribe({ error: (error: HttpErrorResponse) => console.error(error) })
  }

  initUserFromResponse(r: LoginResponseDto, impersonate = false) {
    if (r !== null) {
      this.accessExpiration = r.token.access_expiration
      this.refreshExpiration = r.token.refresh_expiration
      this.initUser(r, impersonate)
    }
  }

  isLogged() {
    return !this.refreshTokenHasExpired()
  }

  refreshToken(): Observable<boolean> {
    return this.http.post<LoginResponseDto>(API_AUTH_REFRESH, null, { context: linkHttpContext(null) }).pipe(
      map((r) => {
        this.initUserFromResponse(r)
        return true
      }),
      catchError((e: HttpErrorResponse) => {
        if (this.electron.enabled) {
          if (this.isTemporaryHttpError(e)) {
            return throwError(() => e)
          }
          return this.authDesktopClient()
        }
        this.logoutAccount(true)
        return throwError(() => e)
      })
    )
  }

  checkUserAuthAndLoad(returnUrl: string, authFromOIDC?: AuthOIDCQueryParams): Observable<boolean> {
    if (authFromOIDC) {
      if (this.authLink.context()) return of(this.authLink.reloadWithoutLink(returnUrl))
      this.authLink.clearStartupLink()
      // At this point, the auth cookies are already stored in the session.
      this.accessExpiration = parseInt(authFromOIDC.access_expiration)
      this.refreshExpiration = parseInt(authFromOIDC.refresh_expiration)
      if (this.electron.enabled) {
        return this.authOIDCDesktopClient()
      }
    } else {
      if (this.authLink.context()) return of(true)
      const uuid = this.authLink.startupUuid()
      if (uuid) return this.restoreLinkSession(uuid)
    }
    if (this.refreshTokenHasExpired()) {
      if (this.electron.enabled) {
        return this.authDesktopClient()
      }
      this.returnUrl = returnUrl.length > 1 ? returnUrl : null
      this.logoutAccount()
      return of(false)
    } else if (!this.store.user()) {
      return this.userService.loadUser().pipe(
        tap((r: Omit<LoginResponseDto, 'token'>) => this.initUser(r)),
        map(() => true),
        catchError((e: HttpErrorResponse) => {
          if (e.status === 401) {
            this.logoutAccount()
          } else {
            console.warn(e)
          }
          return of(false)
        })
      )
    }
    return of(true)
  }

  loginWith2Fa(verify: TwoFaVerifyDto): Observable<TwoFaResponseDto> {
    return this.http.post<TwoFaResponseDto>(API_TWO_FA_LOGIN_VERIFY, verify, { context: linkHttpContext(null) })
  }

  private initUser(r: Pick<LoginResponseDto, 'user' | 'server'>, impersonate = false): void {
    // An account request started before opening the link can complete in the link view.
    if (!r.user.isLink) {
      if (this.authLink.context()) return
      this.authLink.markAccountInitialized()
    }
    if (r.server) {
      this.store.server.set(r.server)
    }
    this.userService.initUser(r.user, impersonate)
  }

  initLinkUser(response: AuthLinkResponse, mode: 'open' | 'resume' = 'resume'): boolean {
    const active = this.authLink.context()
    if (this.exitingLink || !this.authLink.activate(response)) return false
    const contextChanged = active !== this.authLink.context()
    if (!contextChanged && mode === 'resume') return true
    if (active && contextChanged) this.userService.disconnectWebSocket()
    this.initUser(response)
    return true
  }

  handleLinkSessionError(session: AuthLinkContext, error: HttpErrorResponse): boolean {
    if (error.status !== 401 || this.exitingLink || this.authLink.context() !== session) return false

    this.closeLinkView()
    this.authLink.showError(session.uuid, error.error?.message, 'reload')
    return true
  }

  resumeLinkSession(session: AuthLinkContext): Observable<void> {
    if (this.exitingLink || this.authLink.context() !== session) return of(undefined)
    const pending = this.linkSessionResumes.get(session)
    if (pending) return pending

    // Concurrent failures share one resume-only request for the context that sent them.
    const resume = this.authLink.access(session.uuid, 'resume').pipe(
      map((response) => {
        if (this.authLink.context() === session) this.initLinkUser(response)
      }),
      catchError((error: HttpErrorResponse) => {
        this.handleLinkSessionError(session, error)
        return of(undefined)
      }),
      finalize(() => this.linkSessionResumes.delete(session)),
      shareReplay({ bufferSize: 1, refCount: false })
    )
    this.linkSessionResumes.set(session, resume)
    return resume
  }

  handlePublicLinkError(uuid: string, error: HttpErrorResponse, session: AuthLinkContext | null, replaceRateLimit = false): void {
    if (this.exitingLink) return
    if (session && session.uuid === uuid && this.handleLinkSessionError(session, error)) return
    if (error.status === 429) {
      this.authLink.showError(uuid, LINKS_PATH.RATE_LIMIT, replaceRateLimit ? 'replace' : 'push')
    } else {
      this.authLink.showError(uuid, error.error?.message)
    }
  }

  private restoreLinkSession(uuid: string): Observable<boolean> {
    // On reload, only resume a valid cookie. Opening a new session requires an action on the public page.
    return this.authLink.access(uuid, 'resume').pipe(
      map((response) => this.initLinkUser(response)),
      catchError((e: HttpErrorResponse) => {
        if (e.status === 401 && this.authLink.startupUuid() === uuid) this.authLink.clearStartupLink()
        this.handlePublicLinkError(uuid, e, null, true)
        return of(false)
      })
    )
  }

  private logoutLink(session: AuthLinkContext): void {
    this.authLink
      .logout(session)
      .pipe(
        catchError((error: HttpErrorResponse) => {
          const current = this.authLink.context()
          // A CSRF mismatch reaches the service after the interceptor's resume attempt.
          if (
            error.status === 403 &&
            error.error?.message === CSRF_ERROR.MISMATCH &&
            !this.exitingLink &&
            current &&
            current.uuid === session.uuid &&
            current.csrf !== session.csrf
          ) {
            return this.authLink.logout(current)
          }
          return throwError(() => error)
        }),
        catchError((e: HttpErrorResponse) => {
          if (this.exitingLink || this.authLink.context()?.uuid !== session.uuid) return EMPTY
          // A link may have expired before the logout request reached the server.
          if (e.status === 401) return of(undefined)
          this.layout.sendNotification('error', 'Logout', 'Link error', e)
          return EMPTY
        })
      )
      .subscribe(() => {
        if (this.exitingLink || this.authLink.context()?.uuid !== session.uuid) return
        this.closeLinkView()
        this.authLink.reloadWithoutLink(this.router.serializeUrl(this.router.createUrlTree([LINKS_PATH.LINK, session.uuid])))
      })
  }

  private closeLinkView(): void {
    // Keep the link identity until the document closes, including for any requests from dialogs that are still shutting down.
    this.exitingLink = true
    this.authLink.clearStartupLink()
    this.userService.disconnectWebSocket()
    this.layout.clean()
  }

  getAuthSettings(): Observable<AuthOIDCSettings | false> {
    // If OIDC authentication is not enabled, the route should return a 404.
    if (this.authSettings !== null) return of(this.authSettings)
    return this.http.get<AuthOIDCSettings>(API_AUTH_SETTINGS, { context: linkHttpContext(null) }).pipe(
      map((r): AuthOIDCSettings => {
        this.authSettings = r
        return r
      }),
      catchError((e: HttpErrorResponse) => {
        console.error(e)
        this.authSettings = false
        return of(false as const)
      })
    )
  }

  private logoutImpersonateUser() {
    this.http.post<LoginResponseDto>(API_ADMIN_IMPERSONATE_LOGOUT, null, { context: linkHttpContext(null) }).subscribe({
      next: (r: LoginResponseDto) => {
        this.userService.disconnectWebSocket()
        this.initUserFromResponse(r)
        this.router.navigate([USER_PATH.BASE, USER_PATH.ACCOUNT]).catch(console.error)
      },
      error: (e: HttpErrorResponse) => {
        console.error(e)
        if (this.electron.enabled && this.isTemporaryHttpError(e)) {
          return
        }
        this.store.userImpersonate.set(false)
        this.logoutAccount(true)
      }
    })
  }

  private authDesktopClient(): Observable<boolean> {
    return this.electron.authenticate().pipe(
      map((auth) => this.applyDesktopAuthCookie(auth)),
      catchError((e) => this.handleDesktopAuthError(e))
    )
  }

  private authOIDCDesktopClient(): Observable<boolean> {
    return this.electron.authenticate().pipe(
      map((auth) => this.applyDesktopAuthCookie(auth)),
      catchError((e) => {
        const message = this.desktopAuthErrorMessage(e)
        if (message === CLIENT_MISSING_ERROR || message === CLIENT_TOKEN_EXPIRED_ERROR) {
          // Use the authenticated browser session to register the desktop or renew its client token.
          return this.electron.registerAuthenticatedClient().pipe(
            switchMap((registration: SyncClientAuthenticatedRegistration) => {
              console.debug(`${this.authOIDCDesktopClient.name} - desktop client registration stored for ${registration.clientId}`)
              return this.authDesktopClient()
            }),
            catchError((registrationError) => {
              const registrationErrorMessage = this.desktopAuthErrorMessage(registrationError)
              console.error(`${this.authOIDCDesktopClient.name} - ${registrationErrorMessage}`)
              if (this.handleRetryableDesktopAuthError(registrationError)) {
                return of(false)
              }
              this.logoutAccount()
              return of(false)
            })
          )
        }
        console.error(`${this.authOIDCDesktopClient.name} - ${message}`)
        if (this.handleRetryableDesktopAuthError(e)) {
          return of(false)
        }
        this.notifyDesktopRateLimit(e)
        this.logoutAccount()
        return of(false)
      })
    )
  }

  private applyDesktopAuthCookie(r: LoginResponseDto): boolean {
    if (r === null) {
      throw new Error('Empty desktop authentication response')
    }
    this.initUserFromResponse(r)
    return true
  }

  private handleDesktopAuthError(e: unknown): Observable<boolean> {
    const message = this.desktopAuthErrorMessage(e)
    console.debug(`${this.authDesktopClient.name} - ${message}`)
    if (this.handleRetryableDesktopAuthError(e)) {
      return of(false)
    }
    this.notifyDesktopRateLimit(e)
    const expired = message === CLIENT_TOKEN_EXPIRED_ERROR
    if (!expired && message !== CLIENT_MISSING_ERROR) {
      this.electron.send(EVENT.SERVER.AUTHENTICATION_FAILED)
    }
    this.logoutAccount(expired)
    return of(false)
  }

  private desktopAuthErrorMessage(e: unknown): string {
    if (isDesktopRateLimitError(e)) return AUTH_RATE_LIMIT_ERROR_MESSAGE

    const rawMessage = (e as HttpErrorResponse)?.error?.message ?? (e as Error)?.message ?? e
    const message = Array.isArray(rawMessage) ? rawMessage.join(', ') : String(rawMessage)
    if (message.includes(CLIENT_TOKEN_EXPIRED_ERROR)) {
      return CLIENT_TOKEN_EXPIRED_ERROR
    }
    if (message.includes(CLIENT_MISSING_ERROR)) {
      return CLIENT_MISSING_ERROR
    }
    return message
  }

  private handleRetryableDesktopAuthError(e: unknown): boolean {
    const code = (e as { code?: string })?.code
    if (!code || !RETRYABLE_CONNECTION_ERROR_CODES.has(code)) return false

    this.layout.sendNotification('error', SERVICE_INTERRUPTION_ERROR, SERVICE_UNAVAILABLE_ERROR)
    return true
  }

  private isTemporaryHttpError(e: HttpErrorResponse): boolean {
    return e.status === 0 || e.status === 503
  }

  private notifyDesktopRateLimit(e: unknown) {
    if (isDesktopRateLimitError(e)) {
      this.layout.sendNotification('error', 'Authentication', AUTH_RATE_LIMIT_ERROR_MESSAGE)
    }
  }

  private refreshTokenHasExpired(): boolean {
    return this.refreshExpiration === 0 || currentTimeStamp() >= this.refreshExpiration
  }

  private clearCookies() {
    return this.http.post(API_AUTH_LOGOUT, null, { context: linkHttpContext(null) })
  }
}
