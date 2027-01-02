import { HttpErrorResponse } from '@angular/common/http'
import { Component, EventEmitter, inject, Injector, Input, OnInit, Output, signal } from '@angular/core'
import { FormsModule, ReactiveFormsModule } from '@angular/forms'
import { LucideDynamicIcon, LucideLoader, LucidePlus, LucideSettings, LucideUserRoundKey, LucideUsersRound } from '@lucide/angular'
import type { FileSpace } from '@sync-in-server/backend/src/applications/files/core/interfaces/file-space.interface'
import { LINK_TYPE } from '@sync-in-server/backend/src/applications/links/constants/links'
import { SPACE_ALIAS, SPACE_OPERATION } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import type { AdminSearchMembersDto } from '@sync-in-server/backend/src/applications/users/dto/search-members.dto'
import { L10nTranslateDirective } from 'angular-l10n'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { TabsModule } from 'ngx-bootstrap/tabs'
import { Observable } from 'rxjs'
import { take } from 'rxjs/operators'
import { BadgePermissionsComponent } from '../../../../common/components/badge-permissions.component'
import { StorageQuotaComponent } from '../../../../common/components/storage-quota.component'
import { StorageUsageComponent } from '../../../../common/components/storage-usage.component'
import { AutofocusDirective } from '../../../../common/directives/auto-focus.directive'
import { TimeDateFormatPipe } from '../../../../common/pipes/time-date-format.pipe'
import { pathSlice } from '../../../../common/utils/functions'
import { LayoutService } from '../../../../layout/layout.service'
import { FilesTreeDialogComponent, FileTreeEvent } from '../../../files/components/dialogs/files-tree-dialog.component'
import { mimeDirectory } from '../../../files/files.constants'
import { FileModel } from '../../../files/models/file.model'
import { LinksService } from '../../../links/services/links.service'
import { ExternalFilePathEvent, SpaceRootPathDialogComponent } from '../../../spaces/components/dialogs/space-root-path-dialog.component'
import type { SpaceModel } from '../../../spaces/models/space.model'
import { SpacesService } from '../../../spaces/services/spaces.service'
import { SPACES_ICON } from '../../../spaces/spaces.constants'
import { UserSearchComponent } from '../../../users/components/utils/user-search.component'
import { MemberModel } from '../../../users/models/member.model'
import { UserService } from '../../../users/user.service'
import { ShareModel } from '../../models/share.model'
import { SharesService } from '../../services/shares.service'
import { ShareFileNameComponent } from '../utils/share-file-name.component'
import { ShareRepositoryComponent } from '../utils/share-repository.component'
import { StoreService } from '../../../../store/store.service'
import { UserType } from '../../../users/interfaces/user.interface'
import { AdminService } from '../../../admin/admin.service'

@Component({
  selector: 'app-share-dialog',
  imports: [
    LucideDynamicIcon,
    L10nTranslateDirective,
    TimeDateFormatPipe,
    TabsModule,
    AutofocusDirective,
    ReactiveFormsModule,
    FormsModule,
    UserSearchComponent,
    ShareRepositoryComponent,
    ShareFileNameComponent,
    BadgePermissionsComponent,
    StorageQuotaComponent,
    StorageUsageComponent
  ],
  templateUrl: 'share-dialog.component.html'
})
export class ShareDialogComponent implements OnInit {
  @Input() share: ShareModel
  @Input() file: FileSpace & Pick<FileModel, 'root'>
  @Input() parentShareId: ShareModel['id'] | null = null
  @Input() parentSpaceId: SpaceModel['id'] | null = null
  @Input() isSharesRepo = false
  @Input() inSharesList = false
  @Input() allowFilesOptions = true
  @Input() externalOnly = false
  @Input() fromAdmin = false
  @Output() shareChange = new EventEmitter<['add' | 'update' | 'delete', ShareModel]>()
  protected readonly layout = inject(LayoutService)
  protected readonly icons = {
    SHARED: SPACES_ICON.SHARED_WITH_OTHERS,
    LINKS: SPACES_ICON.LINKS,
    LucidePlus,
    LucideLoader,
    LucideUserRoundKey,
    LucideUsersRound,
    LucideSettings
  }
  protected readonly tabView = signal<undefined | 'members' | 'links'>(undefined)
  protected readonly allowedPermissions = signal<Partial<`${SPACE_OPERATION}`>[]>([])
  protected readonly confirmDeletion = signal(false)
  protected readonly loading = signal(false)
  protected readonly submitted = signal(false)
  protected readonly viewShare = signal<ShareModel>(undefined, { equal: () => false })
  private readonly injector = inject(Injector)
  private memberSearchService!: Pick<UserService, 'searchMembers'> | Pick<AdminService, 'searchMembers'>
  protected readonly store = inject(StoreService)
  private readonly sharesService = inject(SharesService)
  private readonly linksService = inject(LinksService)
  private readonly spacesService = inject(SpacesService)
  protected readonly user: UserType = this.store.user()

  ngOnInit() {
    this.memberSearchService = this.fromAdmin ? this.injector.get(AdminService) : this.injector.get(UserService)
    if (!this.share) {
      // new share
      ;[this.share, this.parentShareId] = this.sharesService.initShareFromFile(this.user, this.file, this.isSharesRepo, this.inSharesList)
    }
    this.setShare(this.share)
  }

  searchMembers(query: string): Observable<MemberModel[]> {
    const search: AdminSearchMembersDto = {
      search: query,
      excludePermissionGroups: this.fromAdmin || undefined,
      ignoreUserIds: [
        this.user.id,
        ...(this.share.parent?.ownerId ? [this.share.parent.ownerId] : []),
        ...this.share.members.filter((m: MemberModel) => m.isUser).map((m: MemberModel) => m.id)
      ],
      ignoreGroupIds: this.share.members.filter((m: MemberModel) => m.isGroup).map((m: MemberModel) => m.id)
    }
    return this.memberSearchService.searchMembers(search, [SPACE_OPERATION.SHARE_INSIDE])
  }

  openSelectRootDialog() {
    const modalRef: BsModalRef<FilesTreeDialogComponent> = this.layout.openDialog(FilesTreeDialogComponent, 'xl', {
      initialState: {
        toggleNodesAtStartup: false,
        allowSpaces: true,
        mustHaveShareOutsidePermission: true
      } as FilesTreeDialogComponent
    })
    modalRef.content.submitEvent.pipe(take(1)).subscribe((file: FileTreeEvent) => {
      const fileSplit: string[] = file.path.split('/')
      const f: FileSpace = {
        id: file.id,
        name: file.name,
        path: pathSlice(file.path, 2),
        permissions: file.permissions,
        mime: file.mime,
        ownerId: fileSplit[1] === SPACE_ALIAS.PERSONAL ? this.user.id : null,
        inTrash: false,
        isDir: file.mime === mimeDirectory,
        space: { alias: fileSplit[1], name: fileSplit[1], root: { alias: '', name: '' } }
      }
      const share = { ...this.share, file: f, externalPath: null }
      share.name = share.file.name
      this.setShare(new ShareModel(share))
    })
  }

  openAdminRootDialog() {
    const modalRef: BsModalRef<SpaceRootPathDialogComponent> = this.layout.openDialog(SpaceRootPathDialogComponent, null, {
      initialState: { withRootName: false } as SpaceRootPathDialogComponent
    })
    modalRef.content.submitEvent.pipe(take(1)).subscribe((file: ExternalFilePathEvent) => {
      const share = { ...this.share, file: null, externalPath: file.externalPath, name: file.externalPath.split('/').at(-1) }
      this.setShare(new ShareModel(share))
    })
  }

  openEditLinkDialog(member: MemberModel) {
    this.linksService.editLinkDialog(member, this.share, LINK_TYPE.SHARE, () => this.viewShare.set(this.share))
  }

  openCreateLinkDialog() {
    this.linksService.createLinkDialog(this.share, () => this.viewShare.set(this.share))
  }

  setShareStatus(status: boolean) {
    this.share.enabled = status
    this.share.disabledAt = status ? null : new Date()
  }

  toggleShareStatusFromCard() {
    this.setShareStatus(!this.share.enabled)
  }

  toggleFullTextSearchFromCard() {
    if (!this.store.server().files.contentIndexingEnabled) return
    this.share.storageIndexing = !this.share.storageIndexing
  }

  toggleVersioningFromCard() {
    if (!this.store.server().files.versionsEnabled) return
    this.share.versionsEnabled = !this.share.versionsEnabled
  }

  cantSubmit() {
    return this.submitted() || (!this.share.externalPath && (this.externalOnly || !this.share.file))
  }

  onSubmit() {
    this.loading.set(true)
    this.submitted.set(true)
    if (this.confirmDeletion()) {
      // delete
      const deleteShare: Observable<void> = this.parentShareId
        ? this.sharesService.deleteShareChild(this.parentShareId, this.share.id)
        : this.parentSpaceId
          ? this.spacesService.deleteSpaceShare(this.parentSpaceId, this.share.id)
          : this.sharesService.deleteShare(this.share.id)
      deleteShare.subscribe({
        next: () => {
          this.loading.set(false)
          this.shareChange.emit(['delete', this.share])
          this.layout.closeDialog()
        },
        error: (e: HttpErrorResponse) => {
          this.onError()
          this.layout.sendNotification('error', 'Delete share', this.share.name, e)
        }
      })
    } else if (this.share.id === '') {
      // create
      this.sharesService.createShare(this.share).subscribe({
        next: (share: ShareModel) => {
          this.loading.set(false)
          this.setShare(share)
          this.shareChange.emit(['add', share])
          this.layout.closeDialog()
        },
        error: (e: HttpErrorResponse) => {
          this.onError()
          this.layout.sendNotification('error', 'Create share', this.share.name, e)
        }
      })
    } else {
      // update
      const updateShare: Observable<ShareModel> = this.parentShareId
        ? this.sharesService.updateShareChild(this.parentShareId, this.share.id, this.share)
        : this.parentSpaceId
          ? this.spacesService.updateSpaceShare(this.parentSpaceId, this.share)
          : this.sharesService.updateShare(this.share)
      updateShare.subscribe({
        next: (share: ShareModel) => {
          this.loading.set(false)
          this.setShare(share)
          this.shareChange.emit(['update', share])
          this.layout.closeDialog()
        },
        error: (e: HttpErrorResponse) => {
          this.onError()
          this.layout.sendNotification('error', 'Edit share', this.share.name, e)
        }
      })
    }
  }

  onCancel() {
    if (this.confirmDeletion()) {
      this.confirmDeletion.set(false)
    } else {
      this.layout.closeDialog()
    }
  }

  private onError() {
    this.confirmDeletion.set(false)
    this.submitted.set(false)
    this.loading.set(false)
  }

  private setShare(share: ShareModel) {
    this.share = share
    this.viewShare.set(share)
    this.allowedPermissions.set(Object.keys(share.hPerms) as `${SPACE_OPERATION}`[])
  }
}
