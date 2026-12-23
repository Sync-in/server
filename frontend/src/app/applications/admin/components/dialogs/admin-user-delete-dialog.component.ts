import { HttpErrorResponse, HttpStatusCode } from '@angular/common/http'
import { Component, EventEmitter, inject, Input, Output, signal } from '@angular/core'
import { FormsModule, ReactiveFormsModule } from '@angular/forms'
import { LucideDynamicIcon, LucideTriangleExclamationPoint, LucideUserMinus } from '@lucide/angular'
import { USER_ERROR_CODE } from '@sync-in-server/backend/src/applications/users/constants/errors'
import type { DeleteUserDto } from '@sync-in-server/backend/src/applications/users/dto/delete-user.dto'
import { L10nTranslateDirective } from 'angular-l10n'
import { CapitalizePipe } from '../../../../common/pipes/capitalize.pipe'
import { LayoutService } from '../../../../layout/layout.service'
import { UserService } from '../../../users/user.service'
import { AdminService } from '../../admin.service'
import { AdminUserModel } from '../../models/admin-user.model'

@Component({
  selector: 'app-admin-user-delete-dialog',
  imports: [LucideDynamicIcon, L10nTranslateDirective, ReactiveFormsModule, CapitalizePipe, FormsModule],
  templateUrl: 'admin-user-delete-dialog.component.html'
})
export class AdminUserDeleteDialogComponent {
  @Input({ required: true }) user: AdminUserModel
  @Output() wasDeleted = new EventEmitter<boolean>()
  protected readonly submitted = signal(false)
  protected readonly icons = { LucideTriangleExclamationPoint, LucideUserMinus }
  protected readonly deleteSpace = signal(false)
  protected readonly guestLogins = signal<string[]>([])
  private readonly layout = inject(LayoutService)
  private readonly adminService = inject(AdminService)
  private readonly userService = inject(UserService)

  onClose() {
    this.wasDeleted.emit(false)
    this.layout.closeDialog()
  }

  async onSubmit() {
    this.submitted.set(true)
    this.guestLogins.set([])
    const auth2FaHeaders = await this.userService.auth2FaVerifyDialog(true)
    if (auth2FaHeaders === false) {
      this.onClose()
      return
    }
    this.adminService.deleteUser(this.user.id, { deleteSpace: this.deleteSpace() } satisfies DeleteUserDto, auth2FaHeaders).subscribe({
      next: () => {
        this.wasDeleted.emit(true)
        this.layout.sendNotification('success', 'Delete user', this.user.login)
        this.onClose()
      },
      error: (e: HttpErrorResponse) => {
        this.submitted.set(false)
        if (
          e.status === HttpStatusCode.Conflict &&
          e.error?.code === USER_ERROR_CODE.LAST_GUEST_MANAGER &&
          Array.isArray(e.error.guestLogins) &&
          e.error.guestLogins.length
        ) {
          this.guestLogins.set(e.error.guestLogins)
          return
        }
        this.layout.sendNotification('error', 'Delete user', this.user.login, e)
      }
    })
  }
}
