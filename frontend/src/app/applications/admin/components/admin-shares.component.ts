import { KeyValuePipe } from '@angular/common'
import { HttpErrorResponse } from '@angular/common/http'
import { afterNextRender, Component, computed, DestroyRef, inject, Injector, signal, viewChild } from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import { LucideArrowDown, LucideArrowUp, LucideDynamicIcon, LucidePencil, LucidePlus, LucideRotateCw } from '@lucide/angular'
import { ContextMenuComponent, ContextMenuModule } from '@perfectmemory/ngx-contextmenu'
import type { AdminExternalShare } from '@sync-in-server/backend/src/applications/shares/interfaces/admin-external-share.interface'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { TooltipDirective } from 'ngx-bootstrap/tooltip'
import { type Subscription, take, takeUntil } from 'rxjs'
import { BadgeMembersComponent } from '../../../common/components/badge-members.component'
import { StorageUsageComponent } from '../../../common/components/storage-usage.component'
import { VirtualScrollComponent } from '../../../common/components/virtual-scroll.component'
import { TapDirective } from '../../../common/directives/tap.directive'
import type { TableHeaderConfig } from '../../../common/interfaces/table.interface'
import { SearchFilterPipe } from '../../../common/pipes/search.pipe'
import { TimeAgoPipe } from '../../../common/pipes/time-ago.pipe'
import { TimeDateFormatPipe } from '../../../common/pipes/time-date-format.pipe'
import { ToBytesPipe } from '../../../common/pipes/to-bytes.pipe'
import { originalOrderKeyValue } from '../../../common/utils/functions'
import { SortSettings, SortTable } from '../../../common/utils/sort-table'
import { LayoutService } from '../../../layout/layout.service'
import { NavbarSearchService } from '../../../layout/navbar/services/navbar-search.service'
import { ShareDialogComponent } from '../../shares/components/dialogs/share-dialog.component'
import { SharedChildrenDialogComponent } from '../../shares/components/dialogs/shared-children-dialog.component'
import type { ShareModel } from '../../shares/models/share.model'
import { SharesService } from '../../shares/services/shares.service'
import { ADMIN_ICON, ADMIN_PATH, ADMIN_TITLE } from '../admin.constants'
import { AdminService } from '../admin.service'

@Component({
  selector: 'app-admin-shares',
  imports: [
    KeyValuePipe,
    L10nTranslateDirective,
    L10nTranslatePipe,
    LucideDynamicIcon,
    TooltipDirective,
    ContextMenuModule,
    SearchFilterPipe,
    VirtualScrollComponent,
    TapDirective,
    BadgeMembersComponent,
    StorageUsageComponent,
    TimeAgoPipe,
    TimeDateFormatPipe,
    ToBytesPipe
  ],
  templateUrl: 'admin-shares.component.html'
})
export class AdminSharesComponent {
  protected readonly scrollView = viewChild<VirtualScrollComponent<AdminExternalShare>>(VirtualScrollComponent)
  private readonly mainContextMenu = viewChild.required<ContextMenuComponent<AdminExternalShare>>('MainContextMenu')
  private readonly targetContextMenu = viewChild.required<ContextMenuComponent<AdminExternalShare>>('TargetContextMenu')
  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly navbarSearch = inject(NavbarSearchService)
  protected readonly originalOrderKeyValue = originalOrderKeyValue
  protected readonly icons = {
    SHARES: ADMIN_ICON.SHARES,
    LucideArrowDown,
    LucideArrowUp,
    LucidePencil,
    LucidePlus,
    LucideRotateCw
  }
  protected readonly tableHeaders: Record<
    'name' | 'location' | 'storage' | 'members' | 'info' | 'status' | 'modified',
    Omit<TableHeaderConfig, 'show'>
  > = {
    name: { label: 'Name', width: 25, textCenter: false, class: '', sortable: true },
    location: { label: 'External location', width: 23, textCenter: false, class: 'd-none d-md-table-cell', sortable: true },
    storage: { label: 'Storage Space', width: 18, textCenter: true, class: 'd-none d-md-table-cell', sortable: true },
    members: { label: 'Members', width: 11, textCenter: true, class: 'd-none d-lg-table-cell' },
    info: { label: 'Info', width: 6, textCenter: true, class: 'd-none d-lg-table-cell' },
    status: { label: 'Status', width: 8, textCenter: true, class: 'd-none d-lg-table-cell', sortable: true },
    modified: { label: 'Modified', width: 9, textCenter: true, class: 'd-none d-lg-table-cell', sortable: true }
  }
  protected readonly loading = signal(false)
  protected readonly shares = signal<AdminExternalShare[]>([])
  private readonly selectedId = signal<AdminExternalShare['id'] | null>(null)
  protected readonly selected = computed(() => this.shares().find((share) => share.id === this.selectedId()) ?? null)
  protected readonly storageUsage = computed(() => this.shares().reduce((sum, share) => sum + (share.storageUsage ?? 0), 0))
  private readonly layout = inject(LayoutService)
  private readonly adminService = inject(AdminService)
  private readonly sharesService = inject(SharesService)
  private readonly destroyRef = inject(DestroyRef)
  private readonly injector = inject(Injector)
  private loadRequest?: Subscription
  private readonly sortSettings: SortSettings = {
    default: [{ prop: 'name', type: 'string' }],
    name: [{ prop: 'name', type: 'string' }],
    location: [{ prop: 'externalPath', type: 'string' }],
    storage: [{ prop: 'storageUsage', type: 'number' }],
    status: [{ prop: 'enabled', type: 'number' }],
    modified: [{ prop: 'modifiedAt', type: 'date' }]
  }
  protected readonly sortTable = new SortTable(this.constructor.name, this.sortSettings)

  constructor() {
    this.layout.setBreadcrumbIcon(ADMIN_ICON.SHARES)
    this.layout.setBreadcrumbNav({
      url: `/${ADMIN_PATH.BASE}/${ADMIN_PATH.SHARES}/${ADMIN_TITLE.SHARES}`,
      splicing: 2,
      translating: true,
      sameLink: true
    })
    this.loadShares()
  }

  protected loadShares(focusId?: AdminExternalShare['id']) {
    this.loadRequest?.unsubscribe()
    this.loading.set(true)
    this.loadRequest = this.adminService
      .listExternalShares()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (shares) => {
          this.sortBy(this.sortTable.sortParam.column, false, shares)
          if (focusId) this.selectedId.set(focusId)
          const selection = this.selected()
          if (!selection) this.selectedId.set(null)
          if (focusId && selection) {
            afterNextRender(() => this.scrollView()?.scrollInto(selection), { injector: this.injector })
          }
          this.loading.set(false)
        },
        error: (error: HttpErrorResponse) => {
          this.loading.set(false)
          this.layout.sendNotification('error', ADMIN_TITLE.SHARES, error.error?.message ?? error.message)
        }
      })
  }

  protected sortBy(column: string, toUpdate = true, shares = this.shares()) {
    this.shares.set(this.sortTable.sortBy(column, toUpdate, shares))
  }

  protected onSelect(share: AdminExternalShare) {
    this.selectedId.set(share.id)
  }

  protected onContextMenu(event: MouseEvent, share?: AdminExternalShare) {
    event.preventDefault()
    event.stopPropagation()
    if (share) this.onSelect(share)
    this.layout.openContextMenu(event, share ? this.targetContextMenu() : this.mainContextMenu())
  }

  protected openShareDialog(share?: ShareModel) {
    const modalRef: BsModalRef<ShareDialogComponent> = this.layout.openDialog(ShareDialogComponent, 'lg', {
      initialState: { share, fromAdmin: true, externalOnly: true }
    })
    modalRef.content.shareChange
      .pipe(take(1), takeUntil(modalRef.onHidden!), takeUntilDestroyed(this.destroyRef))
      .subscribe(([action, saved]) => this.loadShares(action === 'delete' ? undefined : saved.id))
  }

  protected openEditDialog(share = this.selected()) {
    if (!share) return
    this.onSelect(share)
    this.sharesService
      .getShare(share.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => this.openShareDialog(detail),
        error: (error: HttpErrorResponse) => this.layout.sendNotification('error', 'Edit share', share.name, error)
      })
  }

  protected openChildShareDialog(share = this.selected()) {
    if (!share?.counts.shares) return
    this.onSelect(share)
    const modalRef: BsModalRef<SharedChildrenDialogComponent> = this.layout.openDialog(SharedChildrenDialogComponent, null, {
      initialState: { share, fromAdmin: true }
    })
    modalRef.content.sharesCountEvent
      .pipe(takeUntil(modalRef.onHidden!), takeUntilDestroyed(this.destroyRef))
      .subscribe((shares) =>
        this.shares.update((items) => items.map((item) => (item.id === share.id ? { ...item, counts: { ...item.counts, shares } } : item)))
      )
  }
}
