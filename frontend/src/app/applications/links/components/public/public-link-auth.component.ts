import { Component, inject, OnDestroy, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { ActivatedRoute, Params } from '@angular/router'
import { LucideDynamicIcon, LucideKeyRound, LucideLogIn } from '@lucide/angular'
import { USER_PASSWORD_MIN_LENGTH } from '@sync-in-server/backend/src/applications/users/constants/user'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { finalize } from 'rxjs/operators'
import { getAuthRetryAfter } from '../../../../auth/auth.utils'
import { createRetryCountdown } from '../../../../auth/utils/retry-countdown'
import { linkProtected } from '../../../files/files.constants'
import { LinksService } from '../../services/links.service'
import { PublicLinkHeaderComponent } from './public-link-header.component'

@Component({
  selector: 'app-public-link-auth',
  imports: [FormsModule, LucideDynamicIcon, L10nTranslatePipe, L10nTranslateDirective, PublicLinkHeaderComponent],
  templateUrl: 'public-link-auth.component.html'
})
export class PublicLinkAuthComponent implements OnDestroy {
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly linkProtected = linkProtected
  protected readonly icons = { LucideKeyRound, LucideLogIn }
  protected readonly passwordMinLength = USER_PASSWORD_MIN_LENGTH
  protected readonly password = signal('')
  protected readonly retryCountdown = createRetryCountdown(() => this.locale.language)
  protected readonly submitted = signal(false)
  private readonly activatedRoute = inject(ActivatedRoute)
  private readonly linksService = inject(LinksService)
  private uuid: string

  constructor() {
    this.activatedRoute.params.subscribe((params: Params) => (this.uuid = params.uuid))
  }

  ngOnDestroy() {
    this.retryCountdown.clear()
  }

  validPassword() {
    if (!this.password() || this.password().length < this.passwordMinLength || this.submitted() || this.retryCountdown.remaining() > 0) return

    this.submitted.set(true)
    this.linksService
      .linkAuthentication(this.uuid, this.password())
      .pipe(finalize(() => this.submitted.set(false)))
      .subscribe({
        next: () => this.password.set(''),
        error: (e) => {
          this.password.set('')
          const retryAfter = getAuthRetryAfter(e)
          if (retryAfter) this.retryCountdown.start(retryAfter)
        }
      })
  }
}
