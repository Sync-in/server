import { HttpErrorResponse } from '@angular/common/http'
import { Component, EventEmitter, inject, Input, OnInit, Output, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { LucideDynamicIcon, LucideLoader } from '@lucide/angular'
import { MEMBER_TYPE } from '@sync-in-server/backend/src/applications/users/constants/member'
import type { UserCreateOrUpdateGroupDto } from '@sync-in-server/backend/src/applications/users/dto/create-or-update-group.dto'
import { L10nTranslateDirective } from 'angular-l10n'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { LayoutService } from '../../../../layout/layout.service'
import { MemberModel } from '../../models/member.model'
import { USER_ICON } from '../../user.constants'
import { UserService } from '../../user.service'

@Component({
  selector: 'app-user-group-dialog',
  imports: [FormsModule, LucideDynamicIcon, L10nTranslateDirective, AutofocusDirective, TimeDateFormatPipe],
  templateUrl: 'user-group-dialog.component.html'
})
export class UserGroupDialogComponent implements OnInit {
  @Input() originalGroup: MemberModel
  @Input() fromAdmin = false
  @Output() groupChange = new EventEmitter<['add' | 'update', MemberModel]>()
  protected readonly layout = inject(LayoutService)
  protected group: MemberModel
  protected readonly icons = { GROUPS: USER_ICON.GROUPS, LucideLoader }
  protected readonly submitted = signal(false)
  protected readonly loading = signal(false)
  private readonly userService = inject(UserService)

  ngOnInit() {
    if (!this.originalGroup?.id) {
      this.group = new MemberModel({
        id: '',
        name: '',
        description: '',
        createdAt: null,
        modifiedAt: null,
        type: MEMBER_TYPE.PGROUP
      })
    } else {
      this.group = new MemberModel({
        id: this.originalGroup.id,
        name: this.originalGroup.name,
        description: this.originalGroup.description,
        createdAt: this.originalGroup.createdAt,
        modifiedAt: this.originalGroup.modifiedAt,
        type: this.originalGroup.type
      })
    }
  }

  protected canSubmit(dto?: UserCreateOrUpdateGroupDto): boolean {
    return (
      !this.submitted() &&
      this.group.isPersonalGroup &&
      !!this.group.name?.trim() &&
      Object.values(dto ?? this.makeDto()).some((value) => value !== undefined)
    )
  }

  onSubmit() {
    const dto = this.makeDto()
    if (!this.canSubmit(dto)) return
    this.loading.set(true)
    this.submitted.set(true)
    const editing = !!this.group.id
    const request = editing ? this.userService.updatePersonalGroup(this.originalGroup.id, dto) : this.userService.createPersonalGroup(dto)
    request.subscribe({
      next: (group) => {
        this.loading.set(false)
        this.groupChange.emit([editing ? 'update' : 'add', group])
        this.layout.sendNotification('success', editing ? 'Group updated' : 'Group created', group.name)
        this.layout.closeDialog()
      },
      error: (error: HttpErrorResponse) => this.onError(error)
    })
  }

  private makeDto(): UserCreateOrUpdateGroupDto {
    if (!this.group.id) return { name: this.group.name, description: this.group.description }
    return {
      name: this.group.name?.trim() !== this.originalGroup.name?.trim() ? this.group.name : undefined,
      description: (this.group.description ?? '') !== (this.originalGroup.description ?? '') ? this.group.description : undefined
    }
  }

  private onError(e: HttpErrorResponse) {
    this.layout.sendNotification('error', 'Group error', this.group.name, e)
    this.submitted.set(false)
    this.loading.set(false)
  }
}
