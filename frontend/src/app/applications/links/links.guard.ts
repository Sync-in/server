import { inject } from '@angular/core'
import { CanActivateChildFn, CanActivateFn, RedirectCommand, Router } from '@angular/router'
import { catchError, map, of } from 'rxjs'
import { AuthLinkService } from '../../auth/auth-link.service'
import { LINKS_PATH } from './links.constants'
import { LinksService } from './services/links.service'

export const linkDocumentGuard: CanActivateChildFn = (route, state) => inject(AuthLinkService).openPublicPage(route.params.uuid, state.url)

export const linkAuthGuard: CanActivateFn = (route) => {
  const router = inject(Router)
  // Another tab may have signed in. Only the status is needed to choose the page.
  return inject(AuthLinkService)
    .checkSession(route.params.uuid)
    .pipe(
      map(() => new RedirectCommand(router.createUrlTree([LINKS_PATH.LINK, route.params.uuid]), { replaceUrl: true })),
      catchError(() => of(true))
    )
}

export const LinkGuard: CanActivateFn = (route) => {
  return inject(LinksService)
    .linkValidation(route.params.uuid)
    .pipe(
      map((link) => {
        if (link === false) return false
        route.data = { ...route.data, link }
        return true
      })
    )
}
