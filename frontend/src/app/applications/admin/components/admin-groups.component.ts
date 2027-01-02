import { KeyValuePipe } from '@angular/common'
import { HttpErrorResponse } from '@angular/common/http'
import { Component, computed, inject, signal, viewChild } from '@angular/core'
import { ActivatedRoute, Data, Router, UrlSegment } from '@angular/router'
import {
  LucideArrowDown,
  LucideArrowUp,
  LucideDynamicIcon,
  LucideKeyRound,
  LucidePencil,
  LucidePlus,
  LucideRotateCw,
  LucideTrash,
  LucideUserMinus,
  LucideUserRoundPlus
} from '@lucide/angular'
import { ContextMenuComponent, ContextMenuModule } from '@perfectmemory/ngx-contextmenu'
import { GROUP_VISIBILITY } from '@sync-in-server/backend/src/applications/users/constants/group'
import { MEMBER_TYPE } from '@sync-in-server/backend/src/applications/users/constants/member'
import { USER_GROUP_ROLE } from '@sync-in-server/backend/src/applications/users/constants/user'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { BsDropdownDirective, BsDropdownMenuDirective, BsDropdownToggleDirective } from 'ngx-bootstrap/dropdown'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { TooltipDirective } from 'ngx-bootstrap/tooltip'
import { filter, take } from 'rxjs/operators'
import { BadgeMembersComponent } from '../../../common/components/badge-members.component'
import { VirtualScrollComponent } from '../../../common/components/virtual-scroll.component'
import { TapDirective } from '../../../common/directives/tap.directive'
import { TableHeaderConfig } from '../../../common/interfaces/table.interface'
import { TimeDateFormatPipe } from '../../../common/pipes/time-date-format.pipe'
import { filterArray, originalOrderKeyValue, pathFromRoutes } from '../../../common/utils/functions'
import { SortSettings, SortTable } from '../../../common/utils/sort-table'
import { LayoutService } from '../../../layout/layout.service'
import { NavbarSearchService } from '../../../layout/navbar/services/navbar-search.service'
import { UserGroupDialogComponent } from '../../users/components/dialogs/user-group-dialog.component'
import type { GroupBrowseModel } from '../../users/models/group-browse.model'
import { MemberModel } from '../../users/models/member.model'
import { USER_ICON } from '../../users/user.constants'
import { ADMIN_GROUP_VIEWS, ADMIN_ICON, ADMIN_PATH } from '../admin.constants'
import { AdminService } from '../admin.service'
import type { AdminGroupView } from '../interfaces/admin-group-view.interface'
import type { AdminGroupModel } from '../models/admin-group.model'
import { AdminGroupAddUsersDialogComponent } from './dialogs/admin-group-add-users-dialog.component'
import { AdminGroupDeleteDialogComponent } from './dialogs/admin-group-delete-dialog.component'
import { AdminGroupDialogComponent } from './dialogs/admin-group-dialog.component'
import { AdminGroupEditUserDialogComponent } from './dialogs/admin-group-edit-user-dialog.component'

@Component({
  selector: 'app-admin-groups',
  imports: [
    ContextMenuModule,
    LucideDynamicIcon,
    KeyValuePipe,
    L10nTranslateDirective,
    L10nTranslatePipe,
    VirtualScrollComponent,
    TooltipDirective,
    TimeDateFormatPipe,
    BsDropdownDirective,
    BsDropdownToggleDirective,
    BsDropdownMenuDirective,
    TapDirective,
    BadgeMembersComponent
  ],
  templateUrl: 'admin-groups.component.html'
})
export class AdminGroupsComponent {
  readonly scrollView = viewChild.required<VirtualScrollComponent<MemberModel>>(VirtualScrollComponent)
  readonly mainContextMenu = viewChild.required<ContextMenuComponent<any>>('MainContextMenu')
  readonly targetContextMenu = viewChild.required<ContextMenuComponent<any>>('TargetContextMenu')
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly navbarSearch = inject(NavbarSearchService)
  protected readonly originalOrderKeyValue = originalOrderKeyValue
  protected readonly icons = {
    GROUPS: USER_ICON.GROUPS,
    LucideRotateCw,
    LucidePlus,
    LucideTrash,
    LucidePencil,
    LucideArrowDown,
    LucideArrowUp,
    LucideKeyRound,
    LucideUserRoundPlus,
    LucideUserMinus
  }
  // Sort
  protected tableHeaders: Record<'name' | 'type' | 'members' | 'createdAndModified', TableHeaderConfig> = {
    name: {
      label: 'Name',
      width: 30,
      textCenter: false,
      class: '',
      show: true,
      sortable: true
    },
    type: {
      label: 'Type',
      width: 10,
      textCenter: true,
      class: 'd-none d-md-table-cell',
      show: true,
      sortable: true
    },
    members: {
      label: 'Members',
      width: 10,
      class: 'd-none d-lg-table-cell',
      textCenter: true,
      show: true
    },
    createdAndModified: {
      label: 'Created & Modified',
      width: 12,
      textCenter: true,
      class: 'd-none d-lg-table-cell',
      newly: 'newly',
      show: true,
      sortable: true
    }
  }
  private readonly router = inject(Router)
  private readonly activatedRoute = inject(ActivatedRoute)
  protected readonly groupViews = (Object.keys(ADMIN_GROUP_VIEWS) as AdminGroupView[]).map((key) => ({ key, label: ADMIN_GROUP_VIEWS[key].label }))
  protected readonly groupView = signal<AdminGroupView>(ADMIN_PATH.GROUPS)
  protected readonly personalGroupsView = computed(() => this.groupView() === ADMIN_PATH.PGROUPS)
  protected readonly groupVisibilityLabels = {
    [GROUP_VISIBILITY.VISIBLE]: 'Visible',
    [GROUP_VISIBILITY.PRIVATE]: 'Private',
    [GROUP_VISIBILITY.PERMISSIONS]: 'Permissions'
  }
  protected readonly loading = signal(false)
  protected readonly currentGroup = signal<GroupBrowseModel['parentGroup']>(undefined)
  protected readonly canCreateGroup = computed(() => !this.personalGroupsView() || !this.currentGroup())
  protected readonly selected = signal<MemberModel>(null)
  protected readonly members = signal<MemberModel[]>([])
  private readonly layout = inject(LayoutService)
  private readonly adminService = inject(AdminService)
  protected readonly filteredMembers = computed(() => {
    const search = this.navbarSearch.viewFilter()
    if (!search) return this.members()

    const matches = filterArray(search, this.members())
    if (this.personalGroupsView()) return matches

    const labels = Object.entries(this.groupVisibilityLabels).map(([visibility, label]) => ({
      visibility: Number(visibility),
      text: `${label} ${this.layout.translateString(label)}`
    }))
    const matchingVisibilities = new Set(filterArray(search, labels, 'text').map(({ visibility }) => visibility))
    if (!matchingVisibilities.size) return matches

    const matchingMembers = new Set(matches)
    return this.members().filter((member) => matchingMembers.has(member) || (member.isGroup && matchingVisibilities.has(member.visibility)))
  })
  private readonly sortSettings: SortSettings = {
    default: [{ prop: 'name', type: 'string' }],
    name: [{ prop: 'name', type: 'string' }],
    type: [
      // The final stable sort keeps the member type primary and visibility secondary.
      { prop: 'visibility', type: 'number' },
      { prop: 'type', type: 'string' }
    ],
    createdAndModified: [
      { prop: 'createdAt', type: 'date' },
      { prop: 'modifiedAt', type: 'date' }
    ]
  }
  protected sortTable = new SortTable(this.constructor.name, this.sortSettings)
  // States
  private focusOnSelect: string

  constructor() {
    this.activatedRoute.data.subscribe((route: Data) => {
      this.groupView.set(route.groupView as AdminGroupView)
      this.setEnv(route.routes as UrlSegment[])
    })
    this.activatedRoute.queryParams.subscribe((params) => (this.focusOnSelect = params.select))
    this.layout.setBreadcrumbIcon(ADMIN_ICON.GROUPS)
  }

  onGroupView(view: AdminGroupView) {
    this.router.navigate([ADMIN_PATH.BASE, view]).catch(console.error)
  }

  refresh() {
    this.loadGroups(this.currentGroup()?.name)
  }

  browse(m: MemberModel) {
    if (m.isGroup) {
      this.router.navigate([m.name], { relativeTo: this.activatedRoute }).catch(console.error)
    }
  }

  onSelect(member: MemberModel = null) {
    this.selected.set(member)
  }

  onMemberActivate(member: MemberModel) {
    this.onSelect(member)
    this.browse(member)
  }

  onContextMenu(ev: any) {
    ev.preventDefault()
    ev.stopPropagation()
    this.layout.openContextMenu(ev, this.mainContextMenu())
  }

  onTargetContextMenu(ev: any, member: MemberModel) {
    ev.preventDefault()
    if (ev.type === 'contextmenu') {
      ev.stopPropagation()
    }
    this.onSelect(member)
    this.layout.openContextMenu(ev, this.targetContextMenu())
  }

  sortBy(column: string, toUpdate = true, collection?: MemberModel[]) {
    this.members.set(this.sortTable.sortBy(column, toUpdate, collection || this.members()))
  }

  addUserToGroupDialog() {
    const modalRef: BsModalRef<AdminGroupAddUsersDialogComponent> = this.layout.openDialog(AdminGroupAddUsersDialogComponent, 'md', {
      initialState: {
        parentGroup: this.currentGroup(),
        currentMemberIds: this.members()
          .filter((m) => m.isUser)
          .map((u) => u.id)
      } as AdminGroupAddUsersDialogComponent
    })
    modalRef.content.hasChanges
      .pipe(
        filter((hasChanges: boolean) => hasChanges),
        take(1)
      )
      .subscribe(() => this.refresh())
  }

  openCreateGroupDialog() {
    if (!this.canCreateGroup()) return
    if (this.personalGroupsView()) {
      const modalRef: BsModalRef<UserGroupDialogComponent> = this.layout.openDialog(UserGroupDialogComponent, 'md')
      modalRef.content.groupChange.pipe(take(1)).subscribe((r) => {
        const [action, g] = r
        if (action === 'add') {
          g.setGroupRole(USER_GROUP_ROLE.MANAGER)
          g.counts = { users: 1 }
          this.sortBy(this.sortTable.sortParam.column, false, this.members().concat(g))
          this.onSelect(g)
        }
      })
      return
    }
    const modalRef: BsModalRef<AdminGroupDialogComponent> = this.layout.openDialog(AdminGroupDialogComponent, 'lg', {
      initialState: { parentGroup: this.currentGroup() } as AdminGroupDialogComponent
    })
    modalRef.content.groupChange.pipe(take(1)).subscribe((change) => this.onAdminGroupSaved(change))
  }

  openDialog(remove = false) {
    if (remove) {
      const modalRef: BsModalRef<AdminGroupDeleteDialogComponent> = this.layout.openDialog(AdminGroupDeleteDialogComponent, 'md', {
        initialState: { parentGroup: this.currentGroup(), member: this.selected() } as AdminGroupDeleteDialogComponent
      })
      modalRef.content.wasDeleted
        .pipe(
          filter((wasDeleted: boolean) => wasDeleted),
          take(1)
        )
        .subscribe(() => {
          if (!this.currentGroup()) {
            this.loadGroups()
          } else if (this.selected().counts?.groups) {
            this.loadGroups(this.currentGroup().name)
          } else {
            this.sortBy(
              this.sortTable.sortParam.column,
              false,
              this.members().filter((member: MemberModel) => this.selected().mid !== member.mid)
            )
            this.onSelect()
          }
        })
    } else {
      // edit
      if (this.selected().isGroup) {
        if (this.personalGroupsView()) {
          const modalRef: BsModalRef<UserGroupDialogComponent> = this.layout.openDialog(UserGroupDialogComponent, 'lg', {
            initialState: { originalGroup: this.selected(), fromAdmin: true } as UserGroupDialogComponent
          })
          modalRef.content.groupChange.pipe(take(1)).subscribe((r) => {
            const [action, g] = r
            if (action === 'update') {
              Object.assign(this.selected(), {
                name: g.name,
                description: g.description,
                modifiedAt: g.modifiedAt
              })
              this.members.update((members) => [...members])
            }
          })
        } else {
          this.adminService.getGroup(this.selected().id).subscribe({
            next: (group: AdminGroupModel) => {
              const modalRef: BsModalRef<AdminGroupDialogComponent> = this.layout.openDialog(AdminGroupDialogComponent, 'lg', {
                initialState: { group } as AdminGroupDialogComponent
              })
              modalRef.content.groupChange.pipe(take(1)).subscribe((change) => this.onAdminGroupSaved(change))
            },
            error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Edit group', this.selected().name, e)
          })
        }
      } else {
        const modalRef: BsModalRef<AdminGroupEditUserDialogComponent> = this.layout.openDialog(AdminGroupEditUserDialogComponent, 'md', {
          initialState: { user: this.selected(), parentGroup: this.currentGroup() } as AdminGroupEditUserDialogComponent
        })
        modalRef.content.userChange.subscribe(() => this.members.update((members) => [...members]))
      }
    }
  }

  private onAdminGroupSaved([action, group]: ['add' | 'update', AdminGroupModel]) {
    if (this.currentGroup()?.id !== (group.parent?.id ?? undefined)) {
      // Let the destination list select the saved group after loading its members.
      this.router
        .navigate([`${ADMIN_PATH.BASE}/${ADMIN_PATH.GROUPS}`, group.parent?.name ?? ''], { queryParams: { select: group.name } })
        .catch(console.error)
      return
    }
    if (action === 'add') {
      const member = new MemberModel({ ...group, type: MEMBER_TYPE.GROUP })
      this.sortBy(this.sortTable.sortParam.column, false, this.members().concat(member))
      this.onSelect(member)
      return
    }
    // The selection can change while the edit dialog loads. Find the row by the saved group ID.
    const member = this.members().find((member) => member.isGroup && member.id === group.id)
    if (member) {
      const updatedMember = new MemberModel({ ...member, ...group, type: member.type })
      this.sortBy(
        this.sortTable.sortParam.column,
        false,
        this.members().map((item) => (item === member ? updatedMember : item))
      )
      if (this.selected()?.mid === member.mid) this.onSelect(updatedMember)
    }
  }

  private setEnv(routes: UrlSegment[]) {
    const groupPath = `/${ADMIN_PATH.BASE}/${this.groupView()}`
    let currentGroupName: string
    if (!routes.length) {
      this.layout.setBreadcrumbNav({
        url: `${groupPath}/${ADMIN_GROUP_VIEWS[this.groupView()].title}`,
        splicing: 2,
        translating: true,
        sameLink: true
      })
    } else {
      currentGroupName = routes[routes.length - 1].path
      this.layout.setBreadcrumbNav({
        url: `${groupPath}${pathFromRoutes(routes)}`,
        firstLink: groupPath,
        splicing: 1,
        translating: false,
        sameLink: false,
        mutateLevel: {
          0: {
            setTitle: ADMIN_GROUP_VIEWS[this.groupView()].title,
            translateTitle: true
          }
        }
      })
    }
    this.loadGroups(currentGroupName)
  }

  private loadGroups(currentGroupName?: string) {
    this.loading.set(true)
    this.onSelect()
    this.adminService.browseGroup(currentGroupName, this.groupView()).subscribe({
      next: (browse: GroupBrowseModel) => {
        this.currentGroup.set(browse.parentGroup)
        this.sortBy(this.sortTable.sortParam.column, false, browse.members)
        if (this.focusOnSelect) {
          this.focusOn(this.focusOnSelect)
        } else {
          this.scrollView().scrollInto(-1)
        }
        this.loading.set(false)
      },
      error: (e: HttpErrorResponse) => {
        this.members.set([])
        this.layout.sendNotification('error', 'Groups', e.error.message)
        this.onSelect()
        this.loading.set(false)
      }
    })
  }

  private focusOn(select: string) {
    const member = this.members().find((item) => item.isGroup && item.name === select)
    if (member) {
      setTimeout(() => this.scrollView().scrollInto(member), 100)
      this.onSelect(member)
    }
  }
}
