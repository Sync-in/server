import { HttpClient, HttpErrorResponse, HttpParams, HttpResponse } from '@angular/common/http'
import { inject, Injectable, signal } from '@angular/core'
import { TAR_EXTENSION, TAR_GZ_EXTENSION } from '@sync-in-server/backend/src/applications/files/core/constants/compress'
import { FILE_OPERATION, FORCE_AS_FILE_OWNER, SEND_FILE_ERROR_MSG } from '@sync-in-server/backend/src/applications/files/core/constants/operations'
import {
  API_FILES_FAVORITES,
  API_FILES_OPERATION,
  API_FILES_OPERATION_GET_PROPS,
  API_FILES_OPERATION_MAKE,
  API_FILES_RECENTS,
  API_FILES_SEARCH,
  API_FILES_TASK_OPERATION,
  API_FILES_TASK_OPERATION_COMPRESS,
  API_FILES_TASK_OPERATION_DECOMPRESS,
  API_FILES_TASK_OPERATION_DOWNLOAD,
  API_FILES_TASKS_DOWNLOAD
} from '@sync-in-server/backend/src/applications/files/core/constants/routes'
import type {
  CompressFileDto,
  CopyMoveFileDto,
  DownloadFileDto,
  MakeFileDto,
  SearchFilesDto
} from '@sync-in-server/backend/src/applications/files/operations/dto/file-operations.dto'
import type { CopyMoveFileResponse } from '@sync-in-server/backend/src/applications/files/core/interfaces/copy-move-file.interface'
import type {
  FileLockProps,
  FileProps,
  FilePropsWithPermissions
} from '@sync-in-server/backend/src/applications/files/core/interfaces/file-props.interface'
import type { FileTree } from '@sync-in-server/backend/src/applications/files/core/interfaces/file-tree.interface'
import type { FileTask } from '@sync-in-server/backend/src/applications/files/tasks/models/file-task'
import {
  COLLABORA_EDITOR,
  COLLABORA_ONLINE_EXTENSIONS
} from '@sync-in-server/backend/src/applications/files/editors/collabora-online/collabora-online.constants'
import type { FileEditorProviders } from '@sync-in-server/backend/src/applications/files/editors/file-editor-providers.interface'
import {
  EURO_OFFICE_EDITOR,
  ONLY_OFFICE_EDITOR,
  ONLY_OFFICE_EXTENSIONS
} from '@sync-in-server/backend/src/applications/files/editors/only-office/only-office.constants'
import type { FileContent } from '@sync-in-server/backend/src/applications/files/search/schemas/file-content.interface'
import type { FileFavorite, FileFavoriteIdentity } from '@sync-in-server/backend/src/applications/files/favorites/schemas/file-favorite.interface'
import type { FileRecent } from '@sync-in-server/backend/src/applications/files/recents/schemas/file-recent.interface'
import {
  API_FILES_VERSIONS,
  API_FILES_VERSIONS_DELETE,
  API_FILES_VERSIONS_DELETE_ALL,
  API_FILES_VERSIONS_DOWNLOAD,
  API_FILES_VERSIONS_NAME,
  API_FILES_VERSIONS_RESTORE,
  API_FILES_VERSIONS_RESTORE_COPY
} from '@sync-in-server/backend/src/applications/files/versions/constants/routes'
import type {
  FileVersionListItem,
  FileVersionsPage
} from '@sync-in-server/backend/src/applications/files/versions/interfaces/file-version-access.interface'
import { API_SPACES_TREE } from '@sync-in-server/backend/src/applications/spaces/constants/routes'
import { SPACE_OPERATION, SPACE_REPOSITORY } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import { encodeUrl, forbiddenChars, isProvisionalId, isValidFileName, unicodeCaselessIdentity } from '@sync-in-server/backend/src/common/shared'
import { BsModalRef } from 'ngx-bootstrap/modal'
import {
  BehaviorSubject,
  catchError,
  defer,
  EMPTY,
  filter,
  firstValueFrom,
  map,
  Observable,
  of,
  shareReplay,
  Subject,
  switchMap,
  take,
  tap,
  timer
} from 'rxjs'
import { AuthLinkService } from '../../../auth/auth-link.service'
import { linkRequestUrl } from '../../../auth/utils/link-session'
import { downloadWithAnchor, uniqueNameFromCollection } from '../../../common/utils/functions'
import { TAB_MENU } from '../../../layout/layout.interfaces'
import { LayoutService } from '../../../layout/layout.service'
import { StoreService } from '../../../store/store.service'
import { UserService } from '../../users/user.service'
import type { FilesTreeNode } from '../components/sidebar/interfaces/files-tree-node.interface'
import { FilesLockDialogComponent } from '../components/dialogs/files-lock-dialog.component'
import { FilesOverwriteDialogComponent } from '../components/dialogs/files-overwrite-dialog.component'
import type { FilesViewerDialogComponent as FilesViewerDialogComponentState } from '../components/dialogs/files-viewer-dialog.component'
import { FilesViewerSelectDialog } from '../components/dialogs/files-viewer-select-dialog.component'
import { fileLockPropsToString } from '../components/utils/file-lock.utils'
import { PHOTOPEA_FORMAT_BY_EXTENSION, PHOTOPEA_OPENABLE_EXTENSIONS, PHOTOPEA_PROJECT_EXTENSIONS } from '../constants/photopea.constants'
import { MAX_CLIENT_EDITOR_FILE_SIZE, SHORT_MIME } from '../files.constants'
import type { FilesOverwriteAction } from '../interfaces/files-dialog.interface'
import type { FileModelChange, FileModelChangeKind } from '../interfaces/file-model-change.interface'
import type { FileOpenOptions, ResolvedFile } from '../interfaces/file-open.interface'
import type { FileChangeHandler, FileViewerChoice, ImageViewer, ViewerHookResult } from '../interfaces/file-viewer.interface'
import { FileContentModel } from '../models/file-content.model'
import { FileFavoriteModel } from '../models/file-favorite.model'
import { FileRecentModel } from '../models/file-recent.model'
import { FileModel } from '../models/file.model'
import { FilesTasksService } from './files-tasks.service'

@Injectable({ providedIn: 'root' })
export class FilesService {
  // Tree section
  public readonly treeNodeSelected = signal<FilesTreeNode | null>(null)
  private readonly treeCopyMoveRequested = new BehaviorSubject(false)
  public readonly treeCopyMoveOn = this.treeCopyMoveRequested.pipe(filter(Boolean))
  // Selection section
  public readonly fileSelectionRemove = new Subject<FileModel>()
  public readonly fileSelectionClear = new Subject<void>()
  private readonly fileModelChangeSubject = new Subject<FileModelChange>()
  public readonly fileModelChanged = this.fileModelChangeSubject.asObservable()
  // Clipboard section
  public clipboardAction: 'copyPaste' | 'cutPaste' = 'copyPaste'
  // Files
  public currentRoute: string
  private readonly editorMetadataReconciliationDelay = 2_000
  private readonly fileSizeLimitExceededMessage = 'File size limit exceeded'
  private readonly textBinaryProbeBytes = 4096
  private readonly http = inject(HttpClient)
  private readonly layout = inject(LayoutService)
  private readonly store = inject(StoreService)
  private readonly filesTasksService = inject(FilesTasksService)
  private readonly userService = inject(UserService)
  private readonly authLink = inject(AuthLinkService)

  createFileModel(props: FileProps, basePath: string, inShare: boolean): FileModel {
    return new FileModel(props, basePath, inShare, this.store.server().files.editors, this.authLink.context()?.uuid ?? null)
  }

  openTreeCopyMove() {
    this.layout.showRSideBarTab(TAB_MENU.TREE, true)
    this.treeCopyMoveRequested.next(true)
  }

  consumeTreeCopyMove() {
    this.treeCopyMoveRequested.next(false)
  }

  getTreeNode(nodePath: string, showFiles = false): Promise<FileTree[]> {
    return firstValueFrom(
      this.http.get<FileTree[]>(`${API_SPACES_TREE}/${nodePath}`, { params: showFiles ? new HttpParams().set('showFiles', showFiles) : null })
    )
  }

  addToClipboard(files: FileModel[]) {
    if (!files.length) return
    const clipboard = this.store.filesClipboard()
    if (!clipboard.length) {
      this.layout.showRSideBarTab(TAB_MENU.CLIPBOARD, true)
      this.store.filesClipboard.set(files)
    } else {
      const uniq = files.filter((f: FileModel) => !clipboard.includes(f))
      if (uniq.length) {
        this.store.filesClipboard.set([...uniq, ...clipboard])
      }
    }
  }

  removeFromClipboard(file: FileModel) {
    this.store.filesClipboard.update((files) => files.filter((f: FileModel) => f.id !== file.id))
  }

  clearClipboard() {
    this.store.filesClipboard.set([])
  }

  onPasteClipboard(action?: 'copyPaste' | 'cutPaste') {
    const operation = action ? action : this.clipboardAction
    const clipboard = this.store.filesClipboard()
    if (clipboard.length) {
      const dirPath: string = this.currentRoute
      this.copyMove([...clipboard], dirPath, operation === 'copyPaste' ? FILE_OPERATION.COPY : FILE_OPERATION.MOVE).catch(console.error)
      this.clearClipboard()
    }
  }

  download(file: FileModel) {
    downloadWithAnchor(file.browserDataUrl())
  }

  listVersions(encodedPath: string, limit: number, before?: string) {
    return this.http.get<FileVersionsPage>(`${API_FILES_VERSIONS}/${encodedPath}`, {
      params: { limit, ...(before && { before }) }
    })
  }

  versionDownloadUrl(encodedPath: string, revisionId: string): string {
    return `${API_FILES_VERSIONS_DOWNLOAD}/${revisionId}/${encodedPath}`
  }

  revisionPreviewFile(file: FileModel, version: FileVersionListItem): FileModel {
    // Viewers can update their file model. Keep revision metadata separate from the current file.
    const preview = Object.assign(Object.create(FileModel.prototype) as FileModel, file, {
      lock: undefined,
      markdownFragment: undefined,
      revisionPreview: {
        revisionId: version.revisionId,
        url: this.versionDownloadUrl(file.encodedPath, version.revisionId),
        capturedAt: version.capturedAt,
        name: version.name
      }
    })
    preview.updateSize(version.size)
    return preview
  }

  async checkVersionPreview(file: FileModel): Promise<boolean> {
    try {
      await this.checkViewerAvailability(file)
      const result = await this.viewerHook(file)
      if (result.action === 'open') return true
      this.offerDownload(file, result.message)
    } catch (error) {
      this.sendOpenDocumentError(file, error)
    }
    return false
  }

  canOpenRevision(file: FileModel | undefined): boolean {
    if (!file?.isViewable || !file.shortMime) return false
    if (file.shortMime !== SHORT_MIME.DOCUMENT) return true

    const { collabora, office } = this.compatibleOfficeEditors(file)
    return collabora || office !== null
  }

  restoreVersion(encodedPath: string, revisionId: string) {
    return this.http.post<void>(`${API_FILES_VERSIONS_RESTORE}/${revisionId}/${encodedPath}`, null)
  }

  restoreVersionAsCopy(encodedPath: string, revisionId: string, name: string) {
    return this.http.post<{ path: string }>(`${API_FILES_VERSIONS_RESTORE_COPY}/${revisionId}/${encodedPath}`, { name })
  }

  setVersionName(encodedPath: string, revisionId: string, name: string | null) {
    return this.http.patch<void>(`${API_FILES_VERSIONS_NAME}/${revisionId}/${encodedPath}`, { name })
  }

  deleteVersion(encodedPath: string, revisionId: string) {
    return this.http.delete<void>(`${API_FILES_VERSIONS_DELETE}/${revisionId}/${encodedPath}`)
  }

  deleteAllVersions(encodedPath: string, expectedRevisionId: string) {
    return this.http.delete<void>(`${API_FILES_VERSIONS_DELETE_ALL}/${expectedRevisionId}/${encodedPath}`)
  }

  offerDownload(file: FileModel, reason = 'No preview available for this file') {
    const message = `
      <div>${this.layout.translateString(reason)}</div>
      <div class="mt-3 fw-bold">${this.layout.translateString('Click to download')}</div>
    `
    const notification = this.layout.sendNotification('info', file.name, message, null, { enableHtml: true }, true)
    if (notification) {
      notification.onTap.pipe(take(1)).subscribe(() => this.download(file))
    }
  }

  async copyMove(files: FileModel[], dstDirectory: string, type: FILE_OPERATION.COPY | FILE_OPERATION.MOVE): Promise<void> {
    if (!files.length) return
    const taskSession = this.filesTasksService.captureTaskSession()
    if (!taskSession) return
    let overwrite = false
    let filesToProcess = files
    const renamedDestinationNames = new Map<FileModel, string>()
    const dstFiles = await this.getTreeNode(dstDirectory, true)
    const destinationNames = new Set(dstFiles.map((file) => unicodeCaselessIdentity(file.name)))
    const exist: FileModel[] = files.filter((file) => destinationNames.has(unicodeCaselessIdentity(file.name)))
    if (exist.length > 0) {
      const action = await this.openOverwriteDialog(exist)
      if (action === 'cancel') return
      overwrite = action === 'overwrite'
      if (action === 'skip') {
        filesToProcess = files.filter((file) => !exist.includes(file))
        if (!filesToProcess.length) return
      }
      if (action === 'keepBoth') {
        const reservedFiles: { name: string }[] = [...dstFiles, ...files.filter((file) => !exist.includes(file))]
        for (const file of exist) {
          const destinationName = uniqueNameFromCollection(file.name, 'name', reservedFiles, {
            isDirectory: file.isDir,
            incrementExistingSuffix: true
          })
          renamedDestinationNames.set(file, destinationName)
          reservedFiles.push({ name: destinationName })
        }
      }
    }
    if (taskSession !== this.filesTasksService.captureTaskSession()) return
    const isMove = type === FILE_OPERATION.MOVE
    for (const file of filesToProcess) {
      if (isMove) file.isBeingDeleted = true
      const op: CopyMoveFileDto = { dstDirectory: dstDirectory, dstName: renamedDestinationNames.get(file), overwrite: overwrite }
      this.http.request<FileTask>(type, file.taskUrl, { body: op }).subscribe({
        next: (t: FileTask) => this.filesTasksService.addTask(t, taskSession),
        error: (e: HttpErrorResponse) => {
          if (isMove) file.isBeingDeleted = false
          this.layout.sendNotification('error', type === 'move' ? 'Move failed' : 'Copy failed', file.name, e)
        }
      })
    }
  }

  rename(file: FileModel, name: string, overwrite = false): Observable<CopyMoveFileResponse> {
    if (!this.isValidName(name)) return EMPTY
    const dstDirectory = file.path.split('/').slice(0, -1).join('/') || '.'
    const op: CopyMoveFileDto = { dstDirectory: dstDirectory, dstName: name, overwrite: overwrite }
    return this.http.request<CopyMoveFileResponse>(FILE_OPERATION.MOVE, file.dataUrl, { body: op })
  }

  delete(files: FileModel[]) {
    const taskSession = this.filesTasksService.captureTaskSession()
    for (const file of files) {
      file.isBeingDeleted = true
      this.http.delete<FileTask>(file.taskUrl).subscribe({
        next: (t: FileTask) => this.filesTasksService.addTask(t, taskSession),
        error: (e: HttpErrorResponse) => {
          file.isBeingDeleted = false
          this.layout.sendNotification('error', 'Deletion failed', file.name, e)
        }
      })
    }
  }

  emptyTrash(alias: string, displayName: string): Observable<FileTask> {
    return this.trackCreatedTask(
      () => this.http.delete<FileTask>(`${API_FILES_TASK_OPERATION}/${SPACE_REPOSITORY.TRASH}/${encodeURIComponent(alias)}`),
      displayName
    )
  }

  make(type: 'file' | 'directory', name: string, dirPath: string, asCallBack: true): Observable<any>
  make(type: 'file' | 'directory', name: string, dirPath?: string, asCallBack?: false, openAfterCreate?: boolean): void
  make(type: 'file' | 'directory', name: string, dirPath: string = null, asCallBack = false, openAfterCreate = false): Observable<any> | void {
    if (!this.isValidName(name)) return
    dirPath = dirPath || this.currentRoute
    const op: MakeFileDto = { type: type }
    if (asCallBack) {
      return this.http.post(`${API_FILES_OPERATION_MAKE}/${dirPath}/${name}`, op)
    } else {
      this.http.post(`${API_FILES_OPERATION_MAKE}/${dirPath}/${name}`, op).subscribe({
        next: () => this.store.filesOnEvent.next({ filePath: dirPath, fileName: name, focus: true, reload: true, openAfterCreate }),
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Creation failed', name, e)
      })
    }
  }

  compress(op: CompressFileDto, directoryPath: string) {
    const outputExtension = op.extension === TAR_EXTENSION && op.compression ? TAR_GZ_EXTENSION : op.extension
    this.trackCreatedTask(() =>
      this.http.post<FileTask>(`${API_FILES_TASK_OPERATION_COMPRESS}/${directoryPath}/${op.name}.${outputExtension}`, op)
    ).subscribe({
      error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Compression failed', op.name, e)
    })
  }

  decompress(file: FileModel) {
    this.trackCreatedTask(() => this.http.post<FileTask>(`${API_FILES_TASK_OPERATION_DECOMPRESS}/${file.encodedPath}`, null)).subscribe({
      error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Compression failed', file.name, e)
    })
  }

  downloadFromUrl(url: string, name: string, directoryPath: string) {
    if (!this.isValidName(name)) return
    const op: DownloadFileDto = { url: url }
    this.trackCreatedTask(() => this.http.post<FileTask>(`${API_FILES_TASK_OPERATION_DOWNLOAD}/${directoryPath}/${name}`, op)).subscribe({
      error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Download failed', url, e)
    })
  }

  downloadTaskArchive(taskId: string) {
    downloadWithAnchor(linkRequestUrl(`${API_FILES_TASKS_DOWNLOAD}/${taskId}`, this.authLink.context()?.uuid ?? null))
  }

  listFavorites(): Observable<FileFavoriteModel[]> {
    return this.http.get<FileFavorite[]>(API_FILES_FAVORITES).pipe(map((files) => files.map((file) => new FileFavoriteModel(file))))
  }

  addFavorite(file: FileModel): Observable<FileFavoriteIdentity> {
    return this.http.post<FileFavoriteIdentity>(`${API_FILES_FAVORITES}/${file.encodedPath}`, { fileId: file.id })
  }

  removeFavorite(fileId: string): Observable<void> {
    return this.http.request<void>('delete', API_FILES_FAVORITES, { body: { fileId } })
  }

  toggleFavorite(file: FileModel): Observable<boolean> {
    if (file.isFavorite) {
      return this.removeFavorite(file.id).pipe(
        tap(() => this.updateFavoriteState(file, false)),
        map(() => false)
      )
    }
    return this.addFavorite(file).pipe(
      tap(({ fileId }) => {
        if (isProvisionalId(file.id)) file.id = fileId
        this.updateFavoriteState(file, true)
      }),
      map(() => true)
    )
  }

  private updateFavoriteState(file: FileModel, isFavorite: boolean) {
    const favoriteChanged = file.isFavorite !== isFavorite
    file.isFavorite = isFavorite
    file.updateNbBadges()
    if (favoriteChanged) this.emitFileModelChange(file, 'favorite')
    if (this.store.filesSelection().includes(file)) {
      this.store.filesSelection.update((files) => [...files])
    }
  }

  loadRecents() {
    this.http
      .get<FileRecent[]>(API_FILES_RECENTS)
      .pipe(map((fs) => fs.map((f) => new FileRecentModel(f))))
      .subscribe({
        next: (fs: FileRecentModel[]) => this.store.filesRecents.set(fs),
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Files', 'Unable to load', e)
      })
  }

  search(search: SearchFilesDto): Observable<FileContentModel[]> {
    return this.http.request<FileContent[]>('search', API_FILES_SEARCH, { body: search }).pipe(map((fs) => fs.map((f) => new FileContentModel(f))))
  }

  lock(file: FileModel): Observable<FileLockProps> {
    return this.http.request<FileLockProps>(FILE_OPERATION.LOCK, file.dataUrl)
  }

  unlock(file: FileModel, forceAsFileOwner = false): Observable<void> {
    const params = forceAsFileOwner ? new HttpParams().set(FORCE_AS_FILE_OWNER, 'true') : null
    return this.http.request<void>(FILE_OPERATION.UNLOCK, file.dataUrl, { params: params })
  }

  unlockRequest(file: FileModel): Observable<void> {
    return this.http.request<void>(FILE_OPERATION.UNLOCK, `${API_FILES_OPERATION}/${FILE_OPERATION.UNLOCK_REQUEST}/${file.encodedPath}`)
  }

  getFileProps(filePath: string): Observable<FilePropsWithPermissions> {
    return this.http.get<FilePropsWithPermissions>(`${API_FILES_OPERATION_GET_PROPS}/${encodeUrl(filePath)}`)
  }

  async open(filePath: string, options: FileOpenOptions = {}): Promise<void> {
    let resolved: ResolvedFile | undefined
    try {
      resolved = await this.resolveFile(filePath)
      const file = resolved.file
      if (options.expectedShortMime && file.shortMime !== options.expectedShortMime) throw new Error('Document not found')
      if (options.fragment !== undefined) file.markdownFragment = options.fragment
      if (file.isViewable || file.isEditable) {
        await this.openViewerAfterAvailabilityCheck(file, [file], resolved.permissions)
      } else {
        this.offerDownload(file)
      }
    } catch (error) {
      this.sendOpenDocumentError(resolved?.file ?? (filePath.split('/').pop() || filePath), error)
    }
  }

  getSize(file: Pick<FileModel, 'path'>): Observable<number> {
    return this.http.get<{ size: number }>(`${API_FILES_OPERATION}/${FILE_OPERATION.GET_SIZE}/${encodeUrl(file.path)}`).pipe(map((r) => r.size))
  }

  getSizeLazy(file: FileModel): Observable<number | undefined> {
    return (file.dirSize ??= this.getSize(file).pipe(
      tap((size) => {
        const sizeChanged = file.size !== size
        file.updateSize(size)
        if (sizeChanged) this.emitFileModelChange(file, 'size')
      }),
      catchError(() => of(undefined)),
      shareReplay(1)
    ))
  }

  notifyFileLockChange(file: FileModel): void {
    file.updateNbBadges()
    this.emitFileModelChange(file, 'lock')
  }

  notifyFileCommentsChange(file: FileModel): void {
    this.emitFileModelChange(file, 'comments')
  }

  notifyFileContentChange(file: FileModel): void {
    this.emitFileModelChange(file, 'content')
  }

  openLockDialog(file: FileModel): void {
    this.layout.openDialog(FilesLockDialogComponent, null, {
      initialState: { file }
    })
  }

  async openOverwriteDialog(files: File[] | FileModel[], renamedTo?: string): Promise<FilesOverwriteAction> {
    const modalRef: BsModalRef<FilesOverwriteDialogComponent> = this.layout.openDialog(FilesOverwriteDialogComponent, null, {
      initialState: { files, renamedTo } as FilesOverwriteDialogComponent
    })
    return new Promise<FilesOverwriteAction>((resolve) => {
      let resolved = false
      const subAction = modalRef.content!.action.subscribe((action: FilesOverwriteAction) => {
        resolved = true
        cleanup()
        resolve(action)
      })
      // Triggered when the modal is closed (close button, backdrop click, ESC key, or programmatic hide)
      const subHidden = modalRef.onHidden?.subscribe(() => {
        if (!resolved) {
          cleanup()
          resolve('cancel')
        }
      })
      const cleanup = () => {
        subAction.unsubscribe()
        subHidden?.unsubscribe()
      }
    })
  }

  private async openSelectViewerDialog(file: FileModel, viewerKind: FileViewerChoice['kind'] = 'office'): Promise<FileViewerChoice | null> {
    const modalRef: BsModalRef<FilesViewerSelectDialog> = this.layout.openDialog(FilesViewerSelectDialog, null, {
      initialState: { file, viewerKind } satisfies Partial<FilesViewerSelectDialog>
    })
    const dialog = modalRef.content
    if (!dialog || !modalRef.onHidden) return null
    await firstValueFrom(modalRef.onHidden, { defaultValue: undefined })
    return dialog.selectedViewer
  }

  private canOpenWithPhotopea(file: FileModel): boolean {
    return (
      !file.revisionPreview &&
      !file.isDir &&
      this.store.server().files.editors.photopea != null &&
      (file.isImage || PHOTOPEA_OPENABLE_EXTENSIONS.has(file.getExtension()))
    )
  }

  async openViewerDialog(
    file: FileModel,
    directoryFiles: FileModel[],
    permissions: string,
    fileChangeHandler?: FileChangeHandler,
    sourceFile?: FileModel
  ): Promise<void> {
    try {
      if (this.reuseLocalViewer(file, permissions, fileChangeHandler)) return

      // Fetch the current file's permissions so the viewer can return from a read-only revision to edit mode.
      const [response, viewerPermissions] = await Promise.all([
        this.checkViewerAvailability(file),
        file.revisionPreview && sourceFile
          ? firstValueFrom(
              this.getFileProps(sourceFile.path).pipe(
                map((props) => props.permissions),
                catchError(() => of(''))
              )
            )
          : permissions
      ])
      if (response && this.syncFileMetadata(file, response)) fileChangeHandler?.(file)
      await this.openViewerAfterAvailabilityCheck(file, directoryFiles, viewerPermissions, fileChangeHandler, sourceFile)
    } catch (error) {
      this.sendOpenDocumentError(file, error)
    }
  }

  private checkViewerAvailability(file: FileModel): Promise<HttpResponse<unknown> | null> {
    return this.useTextProbeAsAvailabilityCheck(file) && !this.canOpenWithPhotopea(file)
      ? Promise.resolve(null)
      : firstValueFrom(this.http.head(file.dataUrl, { observe: 'response' }))
  }

  reconcileMetadataAfterEditorClose(file: FileModel, fileChangeHandler?: FileChangeHandler, delay = this.editorMetadataReconciliationDelay): void {
    const fileDirectory = file.path.split('/').slice(0, -1).join('/')
    timer(delay)
      .pipe(
        filter(() => this.currentRoute === fileDirectory),
        switchMap(() => this.http.head(file.dataUrl, { observe: 'response' })),
        catchError(() => EMPTY)
      )
      .subscribe((response) => {
        if (this.syncFileMetadata(file, response)) fileChangeHandler?.(file)
      })
  }

  private async openViewerAfterAvailabilityCheck(
    file: FileModel,
    directoryFiles: FileModel[],
    permissions: string,
    fileChangeHandler?: FileChangeHandler,
    sourceFile?: FileModel
  ): Promise<void> {
    const photopeaAvailable = this.canOpenWithPhotopea(file)
    const openDirectlyInPhotopea = photopeaAvailable && (PHOTOPEA_PROJECT_EXTENSIONS.has(file.getExtension()) || !file.isImage)
    const hookResult = openDirectlyInPhotopea ? null : await this.viewerHook(file)
    if (hookResult?.action === 'offerDownload') {
      this.offerDownload(file, hookResult.message)
      return
    }

    const canModify = permissions.includes(SPACE_OPERATION.MODIFY)
    const officeEditorProvider = this.store.server().files.editors.onlyoffice ? ONLY_OFFICE_EDITOR : EURO_OFFICE_EDITOR
    const canChoosePdfViewer =
      !file.revisionPreview &&
      hookResult?.shortMime === SHORT_MIME.PDF &&
      file.isEditable &&
      this.store.server().files.editors[officeEditorProvider] &&
      canModify &&
      !file.lock?.isExclusive
    const editorProvider: FileEditorProviders = { collabora: false, drawio: false, eurooffice: false, onlyoffice: false }
    let imageViewer: ImageViewer = openDirectlyInPhotopea ? 'photopea' : 'preview'
    let hookedShortMime = hookResult?.shortMime
    if (canChoosePdfViewer || (photopeaAvailable && hookedShortMime === SHORT_MIME.IMAGE)) {
      const existingViewer: FilesViewerDialogComponentState | undefined = this.layout.modalRefs.get(file.viewerDialogId())?.content
      if (existingViewer && this.layout.restoreDialog(file.viewerDialogId())) {
        existingViewer.fileChangeHandler = fileChangeHandler
        return
      }
      const viewerKind = canChoosePdfViewer ? 'pdf' : 'image'
      const choice = await this.openSelectViewerDialog(file, viewerKind)
      if (choice?.kind !== viewerKind) return
      if (choice.kind === 'image') {
        imageViewer = choice.viewer
      } else if (choice.viewer === 'office') {
        editorProvider[officeEditorProvider] = true
        hookedShortMime = SHORT_MIME.DOCUMENT
      }
    }

    if (imageViewer === 'photopea') hookedShortMime = SHORT_MIME.IMAGE
    // Client-side editable viewers use this flag; office editors enforce permissions on the backend.
    const canEditViewer =
      (!file.revisionPreview || !!sourceFile) && canModify && (imageViewer === 'preview' || PHOTOPEA_FORMAT_BY_EXTENSION.has(file.getExtension()))
    const isWriteable = canEditViewer && !(sourceFile ?? file).lock?.isExclusive
    const { FilesViewerDialogComponent } = await import('../components/dialogs/files-viewer-dialog.component')
    // Another request may have opened the file while the viewer was loading.
    if (this.reuseLocalViewer(file, permissions, fileChangeHandler, hookedShortMime)) return

    const dialogId = file.viewerDialogId(hookedShortMime)
    // Restore the existing viewer before warning about an exclusive lock.
    if (file.lock?.isExclusive) {
      const existingViewer = this.layout.modalRefs.get(dialogId)?.content
      if (existingViewer instanceof FilesViewerDialogComponent && this.layout.restoreDialog(dialogId)) {
        existingViewer.fileChangeHandler = fileChangeHandler
        return
      }
    }
    if (hookResult?.shortMime === SHORT_MIME.DOCUMENT) {
      const { collabora, office } = this.compatibleOfficeEditors(file)
      if (!collabora && !office) return void this.offerDownload(file)
      if (collabora && office) {
        const userEditorPreference = this.userService.getEditorProviderPreference()
        if (userEditorPreference === COLLABORA_EDITOR || userEditorPreference === office) {
          editorProvider[userEditorPreference] = true
        } else {
          const choice = await this.openSelectViewerDialog(file)
          if (choice?.kind !== 'office' || (choice.viewer !== COLLABORA_EDITOR && choice.viewer !== office)) return
          editorProvider[choice.viewer] = true
        }
      } else {
        editorProvider.collabora = collabora
        if (office) editorProvider[office] = true
      }
    }

    // Office settings report lock conflicts when the user has permission to edit.
    const officeChecksLock = canModify && (editorProvider.collabora || editorProvider.onlyoffice || editorProvider.eurooffice)
    if (
      file.lock?.isExclusive &&
      !officeChecksLock &&
      ((canEditViewer && (imageViewer === 'photopea' || file.isEditable)) || file.lock.owner.login !== this.store.user()?.login)
    ) {
      this.layout.sendNotification('info', 'The file is locked', fileLockPropsToString(file.lock))
    }

    const modalRef = this.layout.openDialog(FilesViewerDialogComponent, 'full', {
      id: dialogId,
      initialState: {
        currentFile: file,
        sourceFile,
        directoryFiles,
        isWriteable,
        hookedShortMime,
        editorProvider,
        imageViewer,
        fileChangeHandler
      } satisfies Partial<FilesViewerDialogComponentState>
    })
    modalRef.content!.fileChangeHandler = fileChangeHandler
  }

  private reuseLocalViewer(file: FileModel, permissions: string, fileChangeHandler?: FileChangeHandler, shortMime: string = file.shortMime): boolean {
    if (!file.supportsLocalVersionBrowsing(shortMime)) return false
    const viewer: FilesViewerDialogComponentState | undefined = this.layout.modalRefs.get(file.path)?.content
    if (!viewer?.showRequestedFile || !this.layout.restoreDialog(file.path)) return false

    viewer.showRequestedFile(file, permissions.includes(SPACE_OPERATION.MODIFY), fileChangeHandler)
    return true
  }

  private compatibleOfficeEditors(file: FileModel) {
    // Match enabled office editors against the file extension.
    const editors = this.store.server().files.editors
    const extension = file.getExtension()
    const officeProvider = editors.onlyoffice ? ONLY_OFFICE_EDITOR : EURO_OFFICE_EDITOR
    return {
      collabora: editors.collabora && COLLABORA_ONLINE_EXTENSIONS.has(extension),
      office: editors[officeProvider] && ONLY_OFFICE_EXTENSIONS.has(extension) ? officeProvider : null
    }
  }

  sendOpenDocumentError(file: FileModel | string, e: HttpErrorResponse | any): void {
    // Availability checks do not include a body or custom message.
    if (e?.status) {
      e.message = e.status in SEND_FILE_ERROR_MSG ? SEND_FILE_ERROR_MSG[e.status] : e.statusText
    }
    this.layout.sendNotification('error', 'Unable to open document', typeof file === 'string' ? file : file.name, e)
  }

  private trackCreatedTask(request: () => Observable<FileTask>, displayName?: string): Observable<FileTask> {
    return defer(() => {
      const taskSession = this.filesTasksService.captureTaskSession()
      return request().pipe(tap((task) => this.filesTasksService.addTask(task, taskSession, displayName)))
    })
  }

  private async resolveFile(filePath: string): Promise<ResolvedFile> {
    const pathSegments = filePath.split('/')
    const inSharesRepository = pathSegments[0] === SPACE_REPOSITORY.SHARES
    const basePath = inSharesRepository && pathSegments.length === 2 ? SPACE_REPOSITORY.SHARES : pathSegments.slice(0, 2).join('/')
    const response = await firstValueFrom(this.getFileProps(filePath))
    const file = this.createFileModel(response.file, basePath, inSharesRepository)
    // Anchored roots and shares can expose a DB path different from the visible requested path.
    file.path = filePath
    file.isRoot = Boolean(response.root)
    file.rootAlias = response.root?.alias
    return { file, permissions: pathSegments[0] === SPACE_REPOSITORY.TRASH ? '' : response.permissions }
  }

  private syncFileMetadata(file: FileModel, response: HttpResponse<unknown>): boolean {
    const lastModified = response.headers.get('last-modified')
    const contentLength = response.headers.get('content-length')
    const mtime = lastModified ? Date.parse(lastModified) : NaN
    const size = contentLength !== null ? Number(contentLength) : NaN
    const mtimeChanged = Number.isFinite(mtime) && mtime !== Math.floor(file.mtime / 1_000) * 1_000
    const sizeChanged = Number.isFinite(size) && size !== file.size
    if (!mtimeChanged && !sizeChanged) return false
    if (Number.isFinite(mtime)) {
      file.mtime = mtime
      file.updateHTimeAgo(mtime)
    }
    if (Number.isFinite(size)) file.updateSize(size)
    return true
  }

  private emitFileModelChange(file: FileModel, kind: FileModelChangeKind): void {
    this.fileModelChangeSubject.next({ file, kind })
  }

  private async viewerHook(file: FileModel): Promise<ViewerHookResult> {
    if (file.shortMime === SHORT_MIME.DIAGRAM && file.size >= MAX_CLIENT_EDITOR_FILE_SIZE) {
      return { action: 'offerDownload', message: this.fileSizeLimitExceededMessage }
    }
    if (file.shortMime === SHORT_MIME.TEXT || file.shortMime === SHORT_MIME.MARKDOWN) {
      if (file.shortMime === SHORT_MIME.TEXT && (await this.hasBinaryContent(file))) {
        return { action: 'offerDownload', message: 'This file contains binary data that can not be read' }
      }
      if (file.size >= MAX_CLIENT_EDITOR_FILE_SIZE) {
        return { action: 'offerDownload', message: this.fileSizeLimitExceededMessage }
      }
      return { action: 'open', shortMime: file.shortMime }
    }
    return { action: 'open', shortMime: file.shortMime }
  }

  private useTextProbeAsAvailabilityCheck(file: FileModel): boolean {
    return file.shortMime === SHORT_MIME.TEXT && file.isTextProbeRequired && file.size > 0
  }

  private async hasBinaryContent(file: FileModel): Promise<boolean> {
    if (!file.isTextProbeRequired || file.size === 0) return false
    const content = await firstValueFrom(
      this.http.get(file.dataUrl, {
        headers: { Range: `bytes=0-${this.textBinaryProbeBytes - 1}` },
        responseType: 'arraybuffer'
      })
    )
    return this.looksBinary(new Uint8Array(content))
  }

  private looksBinary(bytes: Uint8Array): boolean {
    if (!bytes.length) return false
    let controlBytes = 0
    for (const byte of bytes) {
      if (byte === 0) return true
      if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) {
        controlBytes++
      }
    }
    return controlBytes / bytes.length > 0.02
  }

  private isValidName(fileName: string): boolean {
    try {
      isValidFileName(fileName)
      return true
    } catch (e: any) {
      this.layout.sendNotification('error', 'Rename', `${this.layout.translateString(e.message)} : ${forbiddenChars}`)
      return false
    }
  }
}
