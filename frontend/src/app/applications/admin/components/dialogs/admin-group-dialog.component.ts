import { KeyValuePipe } from '@angular/common'
import { HttpErrorResponse } from '@angular/common/http'
import { Component, EventEmitter, inject, Input, OnInit, Output, signal } from '@angular/core'
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms'
import { LucideDynamicIcon, LucidePencil, LucidePlus, LucideSettings, LucideShieldCheck } from '@lucide/angular'
import { GROUP_VISIBILITY } from '@sync-in-server/backend/src/applications/users/constants/group'
import { USER_PERMISSION, USER_PERMS_SEP } from '@sync-in-server/backend/src/applications/users/constants/user'
import type { CreateOrUpdateGroupDto } from '@sync-in-server/backend/src/applications/users/dto/create-or-update-group.dto'
import type { AdminSearchMembersDto } from '@sync-in-server/backend/src/applications/users/dto/search-members.dto'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { TabDirective, TabHeadingDirective, TabsetComponent } from 'ngx-bootstrap/tabs'
import { Observable } from 'rxjs'
import { SelectComponent } from '../../../../common/components/select/select.component'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { originalOrderKeyValue } from '../../../../common/utils/functions'
import { LayoutService } from '../../../../layout/layout.service'
import { USER_ICON } from '../../../users/user.constants'
import { AdminService } from '../../admin.service'
import { AdminGroupModel } from '../../models/admin-group.model'
import { AdminPermissionsComponent } from '../utils/admin-permissions.component'

@Component({
  selector: 'app-admin-group-dialog',
  imports: [
    LucideDynamicIcon,
    L10nTranslateDirective,
    ReactiveFormsModule,
    AutofocusDirective,
    AdminPermissionsComponent,
    KeyValuePipe,
    SelectComponent,
    L10nTranslatePipe,
    TimeDateFormatPipe,
    TabDirective,
    TabHeadingDirective,
    TabsetComponent
  ],
  templateUrl: 'admin-group-dialog.component.html'
})
export class AdminGroupDialogComponent implements OnInit {
  @Input() group: AdminGroupModel = null
  @Input() parentGroup: Pick<AdminGroupModel, 'id' | 'name' | 'type'> = null
  @Output() groupChange = new EventEmitter<['add' | 'update', AdminGroupModel]>()
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly layout = inject(LayoutService)
  protected readonly icons = { GROUPS: USER_ICON.GROUPS, LucidePencil, LucidePlus, LucideSettings, LucideShieldCheck }
  protected readonly submitted = signal(false)
  protected readonly originalOrderKeyValue = originalOrderKeyValue
  protected readonly allVisibilities = {
    Visible: GROUP_VISIBILITY.VISIBLE,
    Private: GROUP_VISIBILITY.PRIVATE,
    Permissions: GROUP_VISIBILITY.PERMISSIONS
  }
  protected groupForm: FormGroup<{
    name: FormControl<string>
    description: FormControl<string>
    visibility: FormControl<GROUP_VISIBILITY>
    applications: FormControl<USER_PERMISSION[]>
    parent: FormControl<AdminGroupModel['parent']>
  }>
  private readonly adminService = inject(AdminService)

  ngOnInit() {
    this.groupForm = new FormGroup({
      name: new FormControl<string>(this.group?.name || '', Validators.required),
      description: new FormControl<string>(this.group?.description || ''),
      visibility: new FormControl<GROUP_VISIBILITY>(this.group?.visibility ?? GROUP_VISIBILITY.VISIBLE),
      applications: new FormControl<USER_PERMISSION[]>(this.group?.applications || []),
      parent: new FormControl<AdminGroupModel['parent']>(this.group ? this.group.parent : this.parentGroup)
    })
  }

  updateApplications(apps: USER_PERMISSION[]) {
    this.groupForm.controls.applications.setValue(apps)
  }

  onSetParent(item: AdminGroupModel['parent']) {
    this.groupForm.controls.parent.setValue(item ? { id: item.id, name: item.name, description: item.description } : null)
  }

  protected readonly searchGroups = (query: string): Observable<AdminGroupModel['parent'][]> => {
    const search: AdminSearchMembersDto = {
      search: query,
      onlyGroups: true,
      excludePersonalGroups: true,
      ignoreGroupIds: [this.group?.id, this.groupForm.value.parent?.id].filter((id) => id !== null && id !== undefined)
    }
    return this.adminService.searchMembers(search)
  }

  protected canSubmit(dto?: CreateOrUpdateGroupDto): boolean {
    return !this.submitted() && this.groupForm.valid && (!this.group || Object.values(dto ?? this.makeDto()).some((value) => value !== undefined))
  }

  onSubmit() {
    const dto = this.makeDto()
    if (!this.canSubmit(dto)) return
    this.submitted.set(true)
    const editing = !!this.group?.id
    const request = editing ? this.adminService.updateGroup(this.group.id, dto) : this.adminService.createGroup(dto)
    request.subscribe({
      next: (group) => {
        this.groupChange.emit([editing ? 'update' : 'add', group])
        this.layout.sendNotification('success', editing ? 'Group updated' : 'Group created', this.groupForm.value.name)
        this.layout.closeDialog()
      },
      error: (error: HttpErrorResponse) => this.onError(error)
    })
  }

  private makeDto(): CreateOrUpdateGroupDto {
    const formValue = this.groupForm.getRawValue()
    const dto = {
      name: formValue.name,
      description: formValue.description,
      visibility: formValue.visibility,
      permissions: formValue.applications.join(USER_PERMS_SEP),
      parentId: formValue.parent?.id ?? null
    }
    if (!this.group) return dto
    // Keep explicit clears such as a null parent or an empty permissions string.
    return {
      name: dto.name?.trim() !== this.group.name ? dto.name : undefined,
      description: dto.description !== (this.group.description ?? '') ? dto.description : undefined,
      visibility: dto.visibility !== this.group.visibility ? dto.visibility : undefined,
      permissions: dto.permissions !== this.group.permissions ? dto.permissions : undefined,
      parentId: dto.parentId !== (this.group.parent?.id ?? null) ? dto.parentId : undefined
    }
  }

  private onError(e: HttpErrorResponse) {
    this.layout.sendNotification('error', 'Group error', this.groupForm.value.name, e)
    this.submitted.set(false)
  }
}
