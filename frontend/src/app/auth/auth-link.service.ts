import { Location } from '@angular/common'
import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { inject, Injectable, signal } from '@angular/core'
import { Router } from '@angular/router'
import { LINK_ERROR } from '@sync-in-server/backend/src/applications/links/constants/links'
import { API_PUBLIC_LINK_ACCESS, API_PUBLIC_LINK_AUTH, API_PUBLIC_LINK_LOGOUT } from '@sync-in-server/backend/src/applications/links/constants/routes'
import type { UserPasswordDto } from '@sync-in-server/backend/src/applications/users/dto/user-properties.dto'
import { LINK_CONTEXT_PARAMETER } from '@sync-in-server/backend/src/authentication/constants/auth'
import type { AuthLinkResponse } from '@sync-in-server/backend/src/authentication/interfaces/auth-link.interface'
import { catchError, throwError } from 'rxjs'
import { LINK_ERROR_TRANSLATION, LINKS_PATH } from '../applications/links/links.constants'
import { SKIP_TRANSPORT_RECOVERY } from './auth.constants'
import type { AuthLinkContext } from './interfaces/auth-link.interface'
import { linkHttpContext } from './utils/link-session'

@Injectable({ providedIn: 'root' })
export class AuthLinkService {
  private readonly activeLinkStorageKey = 'activeShareLinkUuid'
  private readonly resetLinkParameter = 'resetLinkSession'
  private readonly http = inject(HttpClient)
  private readonly location = inject(Location)
  private readonly router = inject(Router)
  private readonly activeSession = signal<AuthLinkContext | null>(null)
  private accountInitialized = false
  private reloadScheduled = false
  readonly context = this.activeSession.asReadonly()

  constructor() {
    const url = new URL(window.location.href)
    if (url.searchParams.get(this.resetLinkParameter) === '1') {
      this.clearStartupLink()
      url.searchParams.delete(this.resetLinkParameter)
      window.history.replaceState(window.history.state, '', url)
    }
  }

  markAccountInitialized(): void {
    this.accountInitialized = true
  }

  startupUuid(): string | null {
    return this.accountInitialized || this.reloadScheduled ? null : sessionStorage.getItem(this.activeLinkStorageKey)
  }

  clearStartupLink(): void {
    sessionStorage.removeItem(this.activeLinkStorageKey)
  }

  openPublicPage(uuid: string, url: string): boolean {
    if (this.reloadScheduled) return false
    if (this.context()?.uuid === uuid) return true
    // Load the public page in a fresh document before the visitor opens another share.
    if (this.context() || this.accountInitialized) return this.reloadWithoutLink(url)
    if (this.startupUuid() !== uuid) this.clearStartupLink()
    return true
  }

  reloadWithoutLink(url: string): false {
    if (!this.reloadScheduled) {
      this.reloadScheduled = true
      // Changing the hash alone keeps Angular alive. Clear the selection in the destination so cancelling the navigation preserves the source.
      const target = new URL(this.location.prepareExternalUrl(url), window.location.href)
      target.searchParams.set(this.resetLinkParameter, '1')
      window.setTimeout(() => {
        this.reloadScheduled = false
        window.location.replace(target)
      })
    }
    return false
  }

  access(uuid: string, mode: 'open' | 'resume' = 'open') {
    // An opening request may already have consumed an access when the connection drops.
    const options = mode === 'resume' ? this.strictAccessOptions(uuid) : { context: linkHttpContext(null, true).set(SKIP_TRANSPORT_RECOVERY, true) }
    return this.http.get<AuthLinkResponse>(`${API_PUBLIC_LINK_ACCESS}/${uuid}`, options)
  }

  checkSession(uuid: string) {
    return this.http.head<void>(`${API_PUBLIC_LINK_ACCESS}/${uuid}`, this.strictAccessOptions(uuid))
  }

  authenticate(uuid: string, password: string) {
    // Another tab can have signed in since this password form was opened.
    return this.access(uuid, 'resume').pipe(
      catchError((error: HttpErrorResponse) =>
        error.status === 401
          ? this.http.post<AuthLinkResponse>(`${API_PUBLIC_LINK_AUTH}/${uuid}`, { password } satisfies UserPasswordDto, {
              // Retrying could count another access or password attempt.
              context: linkHttpContext(null, true).set(SKIP_TRANSPORT_RECOVERY, true)
            })
          : throwError(() => error)
      )
    )
  }

  logout(session: AuthLinkContext) {
    return this.http.post<void>(`${API_PUBLIC_LINK_LOGOUT}/${session.uuid}`, null, { context: linkHttpContext(session, true) })
  }

  activate(response: AuthLinkResponse): boolean {
    const active = this.context()
    if (this.accountInitialized || this.reloadScheduled || (active && active.uuid !== response.linkContext)) return false
    // The cookie is shared with other tabs and may have been replaced after they signed in again.
    if (active?.csrf !== response.csrf) this.activeSession.set({ uuid: response.linkContext, csrf: response.csrf })
    sessionStorage.setItem(this.activeLinkStorageKey, response.linkContext)
    return true
  }

  showError(uuid: string, reason: string, navigation: 'push' | 'replace' | 'reload' = 'replace'): void {
    const path = [LINKS_PATH.LINK, uuid]
    if (reason !== LINK_ERROR.UNAUTHORIZED) {
      path.push(Object.hasOwn(LINK_ERROR_TRANSLATION, reason) ? reason : LINKS_PATH.UNAVAILABLE)
    }
    const url = this.router.createUrlTree(path)
    if (navigation === 'reload') this.reloadWithoutLink(this.router.serializeUrl(url))
    else this.router.navigateByUrl(url, { replaceUrl: navigation === 'replace' }).catch(console.error)
  }

  private strictAccessOptions(uuid: string) {
    // An explicit selector requires an existing cookie and never opens a new session.
    return { context: linkHttpContext(null, true), params: { [LINK_CONTEXT_PARAMETER]: uuid } }
  }
}
