import { HttpErrorResponse } from '@angular/common/http'
import { Component, EventEmitter, inject, Injector, Input, OnInit, Output, signal } from '@angular/core'
import { FormsModule } from '@angular/forms'
import {
  LucideAnchor,
  LucideDynamicIcon,
  LucideLoader,
  LucidePencil,
  LucidePlus,
  LucideSettings,
  LucideUserRoundKey,
  LucideUsersRound
} from '@lucide/angular'
import { LINK_TYPE } from '@sync-in-server/backend/src/applications/links/constants/links'
import { SPACE_MAX_DISABLED_DAYS, SPACE_OPERATION, SPACE_ROLE } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import { SpaceProps } from '@sync-in-server/backend/src/applications/spaces/models/space-props.model'
import type { SpaceRootProps } from '@sync-in-server/backend/src/applications/spaces/models/space-root-props.model'
import { USER_ROLE } from '@sync-in-server/backend/src/applications/users/constants/user'
import type { AdminSearchMembersDto, SearchMembersDto } from '@sync-in-server/backend/src/applications/users/dto/search-members.dto'
import { L10nTranslateDirective } from 'angular-l10n'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { TabsModule } from 'ngx-bootstrap/tabs'
import { Observable, Subject } from 'rxjs'
import { take } from 'rxjs/operators'
import { StorageQuotaComponent } from '../../../../common/components/storage-quota.component'
import { StorageUsageComponent } from '../../../../common/components/storage-usage.component'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { TimeAddPipe } from '../../../../common/pipes/time-add.pipe'
import { TimeAgoPipe } from '../../../../common/pipes/time-ago.pipe'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { TimeDurationPipe } from '../../../../common/pipes/time-duration.pipe'
import { LayoutService } from '../../../../layout/layout.service'
import { FilesTreeDialogComponent, FileTreeEvent } from '../../../files/components/dialogs/files-tree-dialog.component'
import { LinksService } from '../../../links/services/links.service'
import { UserSearchComponent } from '../../../users/components/utils/user-search.component'
import { UserType } from '../../../users/interfaces/user.interface'
import { MemberModel, ownerToMember } from '../../../users/models/member.model'
import { UserService } from '../../../users/user.service'
import { SpaceModel, SpaceRootModel } from '../../models/space.model'
import { SpacesService } from '../../services/spaces.service'
import { SPACES_ICON } from '../../spaces.constants'
import { SpaceManageRootsComponent } from '../utils/space-manage-roots.component'
import { ExternalFilePathEvent, SpaceRootPathDialogComponent } from './space-root-path-dialog.component'
import { StoreService } from '../../../../store/store.service'
import { AdminService } from '../../../admin/admin.service'

@Component({
  selector: 'app-space-dialog',
  imports: [
    L10nTranslateDirective,
    TimeAgoPipe,
    TimeAddPipe,
    TimeDurationPipe,
    TimeDateFormatPipe,
    LucideDynamicIcon,
    TabsModule,
    FormsModule,
    AutofocusDirective,
    StorageQuotaComponent,
    UserSearchComponent,
    SpaceManageRootsComponent,
    StorageUsageComponent
  ],
  templateUrl: 'space-dialog.component.html'
})
export class SpaceDialogComponent implements OnInit {
  @Input({ required: true }) space: SpaceModel = new SpaceModel({
    id: '',
    name: '',
    createdAt: new Date(),
    enabled: true,
    versionsEnabled: true,
    storageUsage: 0,
    storageQuota: null
  } as SpaceProps)
  @Input() fromAdmin = false
  @Output() spaceChange = new EventEmitter<['add' | 'update' | 'delete', SpaceModel]>()
  protected readonly layout = inject(LayoutService)
  protected readonly icons = {
    SPACES: SPACES_ICON.SPACES,
    LINKS: SPACES_ICON.LINKS,
    LucidePencil,
    LucideAnchor,
    LucideUserRoundKey,
    LucidePlus,
    LucideLoader,
    LucideSettings,
    LucideUsersRound
  }
  protected readonly SPACE_MAX_DISABLED_DAYS = SPACE_MAX_DISABLED_DAYS
  // states
  protected readonly addRootFileEvent = new Subject<FileTreeEvent | ExternalFilePathEvent>()
  protected readonly tabView = signal<undefined | 'roots' | 'members' | 'links'>(undefined)
  protected readonly allowedLinkPermissions: SPACE_OPERATION[] = [SPACE_OPERATION.ADD, SPACE_OPERATION.DELETE, SPACE_OPERATION.MODIFY]
  protected readonly editManagers = signal(false)
  protected readonly confirmDeletion = signal(false)
  protected readonly loading = signal(false)
  protected readonly submitted = signal(false)
  protected readonly viewSpace = signal<SpaceModel>(undefined, { equal: () => false })
  private readonly injector = inject(Injector)
  private memberSearchService!: Pick<UserService, 'searchMembers'> | Pick<AdminService, 'searchMembers'>
  protected readonly store = inject(StoreService)
  private readonly spacesService = inject(SpacesService)
  private readonly linksService = inject(LinksService)
  protected readonly user: UserType = this.store.user()

  ngOnInit() {
    this.memberSearchService = this.fromAdmin ? this.injector.get(AdminService) : this.injector.get(UserService)
    this.viewSpace.set(this.space)
    if (!this.space.id) {
      this.space.managers.unshift(ownerToMember(this.user, SPACE_ROLE.IS_MANAGER))
    }
  }

  searchManagers(query: string): Observable<MemberModel[]> {
    const search: SearchMembersDto = {
      search: query,
      ignoreUserIds: [
        ...this.space.managers.map((m: MemberModel) => m.id),
        ...this.space.members.filter((m: MemberModel) => m.isUser).map((m: MemberModel) => m.id)
      ],
      onlyUsers: true,
      usersRole: USER_ROLE.USER
    }
    return this.memberSearchService.searchMembers(search)
  }

  searchMembers(query: string): Observable<MemberModel[]> {
    const search: AdminSearchMembersDto = {
      search: query,
      excludePermissionGroups: this.fromAdmin || undefined,
      ignoreUserIds: [
        ...this.space.managers.map((m: MemberModel) => m.id),
        ...this.space.members.filter((m: MemberModel) => m.isUser).map((m: MemberModel) => m.id)
      ],
      ignoreGroupIds: this.space.members.filter((m: MemberModel) => m.isGroup).map((m: MemberModel) => m.id)
    }
    return this.memberSearchService.searchMembers(search)
  }

  openSelectRootDialog() {
    const modalRef: BsModalRef<FilesTreeDialogComponent> = this.layout.openDialog(FilesTreeDialogComponent, 'xl', {
      initialState: {
        currentRoots: this.space.roots.filter((r: SpaceRootModel) => r.owner.id === this.user.id) as SpaceRootProps[]
      } as FilesTreeDialogComponent
    })
    modalRef.content.submitEvent.pipe(take(1)).subscribe((file: FileTreeEvent) => this.addRootFileEvent.next(file))
  }

  openAdminRootDialog() {
    const modalRef: BsModalRef<SpaceRootPathDialogComponent> = this.layout.openDialog(SpaceRootPathDialogComponent, null, {
      initialState: { currentRoots: this.space.roots.filter((r: SpaceRootModel) => r.externalPath) } as SpaceRootPathDialogComponent
    })
    modalRef.content.submitEvent.pipe(take(1)).subscribe((file: ExternalFilePathEvent) => this.addRootFileEvent.next(file))
  }

  openEditLinkDialog(member: MemberModel) {
    this.linksService.editLinkDialog(member, this.space, LINK_TYPE.SPACE, () => this.viewSpace.set(this.space))
  }

  openCreateLinkDialog() {
    this.linksService.createLinkDialog(this.space, () => this.viewSpace.set(this.space))
  }

  setSpaceStatus(status: boolean) {
    this.space.enabled = status
    this.space.disabledAt = status ? null : new Date()
  }

  toggleSpaceStatusFromCard() {
    this.setSpaceStatus(!this.space.enabled)
  }

  toggleFullTextSearchFromCard() {
    if (!this.store.server().files.contentIndexingEnabled) return
    this.space.storageIndexing = !this.space.storageIndexing
  }

  toggleVersioningFromCard() {
    if (!this.store.server().files.versionsEnabled) return
    this.space.versionsEnabled = !this.space.versionsEnabled
  }

  onCancel() {
    if (this.confirmDeletion()) {
      this.confirmDeletion.set(false)
    } else {
      this.layout.closeDialog()
    }
  }

  onSubmit() {
    this.loading.set(true)
    this.submitted.set(true)
    if (this.confirmDeletion()) {
      if (this.space.id === '') {
        this.layout.closeDialog()
        return
      }
      this.spacesService.deleteSpace(this.space.id, { deleteNow: true }).subscribe({
        next: () => {
          this.loading.set(false)
          this.spaceChange.emit(['delete', this.space])
          this.layout.closeDialog()
        },
        error: (e: HttpErrorResponse) => {
          this.onError()
          this.layout.sendNotification('error', 'Delete space', this.space.name, e)
        }
      })
    } else {
      if (this.space.id === '') {
        this.spacesService.createSpace(this.space).subscribe({
          next: (space: SpaceModel) => {
            this.loading.set(false)
            this.space = space
            this.spaceChange.emit(['add', space])
            this.layout.closeDialog()
          },
          error: (e: HttpErrorResponse) => {
            this.onError()
            this.layout.sendNotification('error', 'Create space', this.space.name, e)
          }
        })
      } else {
        this.spacesService.updateSpace(this.space).subscribe({
          next: (space: SpaceModel) => {
            this.loading.set(false)
            if (space) {
              this.space = space
              this.spaceChange.emit(['update', space])
            } else {
              this.spaceChange.emit(['delete', this.space])
            }
            this.layout.closeDialog()
          },
          error: (e: HttpErrorResponse) => {
            this.onError()
            this.layout.sendNotification('error', 'Edit space', this.space.name, e)
          }
        })
      }
    }
  }

  cantSubmit() {
    const canDeleteWithoutManagers = this.confirmDeletion() && this.space.id !== '' && this.user.isAdmin
    return this.submitted() || !this.space.name || (!this.space.managers.length && !canDeleteWithoutManagers)
  }

  private onError() {
    this.confirmDeletion.set(false)
    this.submitted.set(false)
    this.loading.set(false)
  }
}
