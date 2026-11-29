import { KeyValuePipe } from '@angular/common'
import { Component, effect, inject, OnInit, signal, untracked, viewChild } from '@angular/core'
import { Router } from '@angular/router'
import {
  LucideArrowDown,
  LucideArrowUp,
  LucideCalendarCheck,
  LucideCalendarX,
  LucideDynamicIcon,
  LucideFastForward,
  LucideFlaskConical,
  LucideInfo,
  LucideMapPin,
  LucidePencil,
  LucidePlay,
  LucidePlus,
  LucideRepeat2,
  LucideRotateCw,
  LucideShuffle,
  LucideSquare,
  LucideTriangleExclamationPoint
} from '@lucide/angular'
import { ContextMenuComponent, ContextMenuModule } from '@perfectmemory/ngx-contextmenu'
import { SYNC_PATH_CONFLICT_MODE, SYNC_PATH_MODE } from '@sync-in-server/backend/src/applications/sync/constants/sync'
import { L10N_LOCALE, L10nLocale, L10nTranslateDirective, L10nTranslatePipe } from 'angular-l10n'
import { BsDropdownDirective, BsDropdownMenuDirective, BsDropdownToggleDirective } from 'ngx-bootstrap/dropdown'
import { TooltipDirective } from 'ngx-bootstrap/tooltip'
import { VirtualScrollComponent } from '../../../common/components/virtual-scroll.component'
import { TapDirective } from '../../../common/directives/tap.directive'
import { TableHeaderConfig } from '../../../common/interfaces/table.interface'
import { CapitalizePipe } from '../../../common/pipes/capitalize.pipe'
import { SearchFilterPipe } from '../../../common/pipes/search.pipe'
import { originalOrderKeyValue } from '../../../common/utils/functions'
import { SortSettings, SortTable } from '../../../common/utils/sort-table'
import { LayoutService } from '../../../layout/layout.service'
import { NavbarSearchService } from '../../../layout/navbar/services/navbar-search.service'
import { StoreService } from '../../../store/store.service'
import { CLIENT_SCHEDULER_STATE } from '../constants/client'
import { SyncStatus } from '../interfaces/sync-status.interface'
import { SyncTask } from '../interfaces/sync-task.interface'
import { SyncPathModel } from '../models/sync-path.model'
import { SyncService } from '../services/sync.service'
import { SYNC_ICON, SYNC_PATH, SYNC_TITLE } from '../sync.constants'
import { SyncPathReportDialogComponent } from './dialogs/sync-path-report.dialog.component'
import { SyncPathSettingsDialogComponent } from './dialogs/sync-path-settings.dialog.component'
import { SyncPathDirectionIconComponent } from './utils/sync-path-direction-icon.component'
import { SyncPathSchedulerComponent } from './utils/sync-path-scheduler.component'
import { LiveTimeAgoPipe } from '../../../common/pipes/time-ago-live.pipe'
import { ToBytesPipe } from '../../../common/pipes/to-bytes.pipe'

@Component({
  selector: 'app-sync-paths',
  imports: [
    TooltipDirective,
    L10nTranslatePipe,
    BsDropdownDirective,
    BsDropdownToggleDirective,
    BsDropdownMenuDirective,
    ContextMenuModule,
    SearchFilterPipe,
    SyncPathDirectionIconComponent,
    LucideDynamicIcon,
    KeyValuePipe,
    L10nTranslateDirective,
    SyncPathSchedulerComponent,
    VirtualScrollComponent,
    CapitalizePipe,
    LiveTimeAgoPipe,
    ToBytesPipe,
    TapDirective
  ],
  templateUrl: 'sync-paths.component.html'
})
export class SyncPathsComponent implements OnInit {
  protected readonly scrollView = viewChild<VirtualScrollComponent<SyncPathModel>>(VirtualScrollComponent)
  readonly syncPathContextMenu = viewChild.required<ContextMenuComponent<any>>('SyncPathContextMenu')
  readonly mainContextMenu = viewChild.required<ContextMenuComponent<any>>('MainContextMenu')
  // data
  private readonly syncsInProgress = signal<SyncStatus[]>([])
  protected readonly syncPathSelected = signal<SyncPathModel | null>(null)
  protected readonly allSyncsRunning = signal(false)

  protected readonly locale = inject<L10nLocale>(L10N_LOCALE)
  protected readonly store = inject(StoreService)
  protected readonly navbarSearch = inject(NavbarSearchService)
  protected readonly originalOrderKeyValue = originalOrderKeyValue
  protected readonly icons = {
    LucideCalendarX,
    LucideCalendarCheck,
    LucideArrowDown,
    LucideArrowUp,
    LucideRotateCw,
    LucidePlus,
    LucidePencil,
    LucideSquare,
    LucidePlay,
    LucideFastForward,
    LucideRepeat2,
    LucideShuffle,
    LucideMapPin,
    CLIENT: SYNC_ICON.CLIENT,
    SERVER: SYNC_ICON.SERVER,
    LucideInfo,
    LucideTriangleExclamationPoint,
    LucideFlaskConical
  }
  // Sort
  protected tableHeaders: Record<'name' | 'size' | 'mode' | 'conflictMode' | 'diffMode' | 'scheduler' | 'filters' | 'lastSync', TableHeaderConfig> = {
    name: {
      label: 'Name',
      width: 25,
      textCenter: false,
      class: '',
      show: true,
      sortable: true
    },
    mode: {
      label: 'Direction',
      width: 10,
      textCenter: true,
      class: '',
      show: true,
      sortable: true
    },
    conflictMode: {
      label: 'Conflict',
      width: 6,
      textCenter: true,
      class: 'd-none d-md-table-cell',
      show: true,
      sortable: true
    },
    diffMode: {
      label: 'Mode',
      width: 6,
      textCenter: true,
      class: 'd-none d-md-table-cell',
      show: true,
      sortable: true
    },
    scheduler: {
      label: 'Scheduler',
      width: 12,
      textCenter: true,
      class: '',
      show: true
    },
    filters: {
      label: 'Filters',
      width: 5,
      textCenter: true,
      class: 'd-none d-lg-table-cell',
      show: true,
      sortable: true
    },
    size: {
      label: 'Size',
      width: 8,
      textCenter: true,
      class: 'd-none d-md-table-cell',
      show: true
    },
    lastSync: {
      label: 'Synced',
      width: 14,
      textCenter: true,
      class: '',
      newly: 'newly',
      show: true,
      sortable: true
    }
  }
  // constants
  protected readonly SYNC_PATH_MODE = SYNC_PATH_MODE
  protected readonly CLIENT_SCHEDULER_STATE = CLIENT_SCHEDULER_STATE
  protected readonly SYNC_PATH_CONFLICT_MODE = SYNC_PATH_CONFLICT_MODE
  private readonly router = inject(Router)
  private readonly layout = inject(LayoutService)
  private readonly syncService = inject(SyncService)
  private readonly sortSettings: SortSettings = {
    default: [{ prop: 'settings.name', type: 'string' }],
    name: [{ prop: 'settings.name', type: 'string' }],
    diffMode: [{ prop: 'settings.diffMode', type: 'string' }],
    conflictMode: [{ prop: 'settings.conflictMode', type: 'string' }],
    mode: [{ prop: 'settings.mode', type: 'string' }],
    filters: [{ prop: 'settings.filters', type: 'length' }],
    lastSync: [{ prop: 'lastSync', type: 'date' }]
  }
  protected sortTable = new SortTable(this.constructor.name, this.sortSettings)
  private focusOnPathId: number = null
  private focusOnPathSettings = false

  constructor() {
    this.layout.setBreadcrumbIcon(SYNC_ICON.SYNC)
    this.layout.setBreadcrumbNav({
      url: `/${SYNC_PATH.BASE}/${SYNC_PATH.PATHS}/${SYNC_TITLE.SYNCS}`,
      splicing: 2,
      translating: true,
      sameLink: true
    })
    effect(() => {
      const syncPaths = this.store.clientSyncPaths()
      untracked(() => this.onSelect(syncPaths.find((s) => s.id === this.syncPathSelected()?.id)))
    })
    effect(() => {
      const syncs = this.store.clientSyncsWithErrors()
      untracked(() => this.onSyncErrors(syncs))
    })
    effect(() => {
      const syncs = this.store.clientSyncs()
      untracked(() => this.onSync(syncs))
    })
    effect(() => {
      const syncTask = this.store.clientSyncTask()
      untracked(() => this.onSyncTask(syncTask))
    })
    this.checkRouteState()
  }

  ngOnInit() {
    if (this.focusOnPathId) {
      const syncPath = this.store.clientSyncPaths().find((s) => s.id === this.focusOnPathId)
      if (syncPath) {
        this.onSelect(syncPath)
        setTimeout(() => this.scrollView()?.scrollInto(syncPath), 200)
        if (this.focusOnPathSettings) {
          setTimeout(() => this.openSettingsDialog(), 500)
        }
      }
    }
  }

  onSelect(syncPath: SyncPathModel = null) {
    this.syncPathSelected.set(syncPath)
  }

  onSync(syncs: SyncStatus[]) {
    this.syncsInProgress.set(syncs)
    this.store.clientSyncPaths.update((syncPaths) => {
      for (const syncPath of syncPaths) {
        if (this.syncsInProgress().find((s) => s.syncPathId === syncPath.id)) {
          if (!syncPath.inSync) {
            syncPath.setStatus(true)
          }
        } else {
          if (syncPath.inSync) {
            syncPath.settings.lastSync = new Date()
          }
          syncPath.setStatus(false)
        }
      }
      return [...syncPaths]
    })
    if (this.allSyncsRunning() && !this.syncsInProgress().length) {
      this.allSyncsRunning.set(false)
    }
  }

  onSyncErrors(syncs: SyncStatus[]) {
    this.store.clientSyncPaths.update((syncPaths) => {
      for (const syncPath of syncPaths) {
        const sync = syncs.find((s) => s.syncPathId === syncPath.id)
        const mainError = sync ? sync.mainError : null
        if (syncPath.mainError !== mainError) {
          syncPath.mainError = mainError
          syncPath.setStatus(false)
        }
        syncPath.lastErrors = sync ? sync.lastErrors : []
      }
      return [...syncPaths]
    })
  }

  onSyncTask(syncTask: SyncTask) {
    this.store.clientSyncPaths.update((syncPaths) => {
      const syncPath = syncPaths.find((path) => path.id === syncTask.syncPathId)
      if (!syncPath) return syncPaths
      syncPath.nbSyncTasks = syncTask.nbTasks
      return [...syncPaths]
    })
  }

  onRefresh() {
    this.onSelect()
    this.syncService.refreshPaths().catch(console.error)
  }

  doSync(run: boolean) {
    this.syncService.doSync(run, [this.syncPathSelected()!.id], false)
  }

  doAllSyncs(run: boolean, async = true) {
    let ids: number[] = []
    if (run) {
      this.allSyncsRunning.set(run)
      ids = this.store
        .clientSyncPaths()
        .filter((s: SyncPathModel) => s.settings.enabled && !s.inSync)
        .map((s) => s.id)
    }
    this.syncService.doSync(run, ids, false, async)
  }

  setScheduler(state: CLIENT_SCHEDULER_STATE) {
    if (state !== this.store.clientScheduler()) {
      this.syncService.setClientScheduler(state)
    }
  }

  openReportDialog() {
    this.layout.openDialog(SyncPathReportDialogComponent, 'xl', {
      id: this.syncPathSelected()!.id,
      initialState: { syncPath: this.syncPathSelected() } as SyncPathReportDialogComponent
    })
  }

  openSettingsDialog() {
    this.layout.openDialog(SyncPathSettingsDialogComponent, 'md', {
      initialState: { syncPathSelected: this.syncPathSelected() } as SyncPathSettingsDialogComponent
    })
  }

  onSyncPathActivate(syncPath: SyncPathModel) {
    this.onSelect(syncPath)
    this.openSettingsDialog()
  }

  goToPath(local = true) {
    this.syncService.goToPath(this.syncPathSelected()!, local)
  }

  addToSync() {
    this.router.navigate([SYNC_PATH.BASE, SYNC_PATH.WIZARD]).catch(console.error)
  }

  sortBy(column: string, toUpdate = true, collection?: SyncPathModel[]) {
    this.store.clientSyncPaths.set(this.sortTable.sortBy(column, toUpdate, collection || this.store.clientSyncPaths()))
  }

  onSyncPathContextMenu(event: any, syncPath: SyncPathModel) {
    event.preventDefault()
    if (event.type === 'contextmenu') {
      event.stopPropagation()
    }
    this.onSelect(syncPath)
    this.layout.openContextMenu(event, this.syncPathContextMenu())
  }

  onContextMenu(event: MouseEvent) {
    event.preventDefault()
    event.stopPropagation()
    this.layout.openContextMenu(event, this.mainContextMenu())
  }

  showErrors(syncPath: SyncPathModel) {
    this.router.navigate([SYNC_PATH.BASE, SYNC_PATH.TRANSFERS], { state: { id: syncPath.id } }).catch(console.error)
  }

  private checkRouteState() {
    const routeState = this.router.currentNavigation()?.extras.state as { id: number; withSettings: boolean }
    if (routeState?.id) {
      this.focusOnPathId = routeState.id
      this.focusOnPathSettings = routeState.withSettings
    }
  }
}
