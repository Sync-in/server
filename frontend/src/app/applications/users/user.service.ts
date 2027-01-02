import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { NOTIFICATIONS_WS } from '@sync-in-server/backend/src/applications/notifications/constants/websocket'
import { SPACE_OPERATION } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import { SYNC_ROUTE } from '@sync-in-server/backend/src/applications/sync/constants/routes'
import { AppStoreManifest } from '@sync-in-server/backend/src/applications/sync/interfaces/store-manifest.interface'
import {
  API_USERS_ME,
  API_USERS_MY_APP_PASSWORDS,
  API_USERS_MY_AVATAR,
  API_USERS_MY_FILE_VERSIONING,
  API_USERS_MY_GROUPS,
  API_USERS_MY_GROUPS_BROWSE,
  API_USERS_MY_GROUPS_LEAVE,
  API_USERS_MY_GUESTS,
  API_USERS_MY_LANGUAGE,
  API_USERS_MY_NOTIFICATION,
  API_USERS_MY_PASSWORD,
  API_USERS_MY_PREFERENCES,
  API_USERS_MY_STORAGE_INDEXING,
  USERS_ROUTE
} from '@sync-in-server/backend/src/applications/users/constants/routes'
import { USER_ONLINE_STATUS, USER_PERMISSION } from '@sync-in-server/backend/src/applications/users/constants/user'
import { USERS_WS } from '@sync-in-server/backend/src/applications/users/constants/websocket'
import type { UserCreateOrUpdateGroupDto } from '@sync-in-server/backend/src/applications/users/dto/create-or-update-group.dto'
import type {
  CreateUserDto,
  UpdateUserDto,
  UpdateUserFromGroupDto
} from '@sync-in-server/backend/src/applications/users/dto/create-or-update-user.dto'
import type { SearchMembersDto } from '@sync-in-server/backend/src/applications/users/dto/search-members.dto'
import {
  UserAppPasswordDto,
  UserFileVersioningDto,
  UserLanguageDto,
  UserNotificationDto,
  UserPreferencesDto,
  UserStorageIndexingDto,
  UserUpdatePasswordDto
} from '@sync-in-server/backend/src/applications/users/dto/user-properties.dto'
import type { GroupBrowse } from '@sync-in-server/backend/src/applications/users/interfaces/group-browse.interface'
import type { GroupMember } from '@sync-in-server/backend/src/applications/users/interfaces/group-member'
import type { GuestUser } from '@sync-in-server/backend/src/applications/users/interfaces/guest-user.interface'
import type { Member } from '@sync-in-server/backend/src/applications/users/interfaces/member.interface'
import type { UserPreferences } from '@sync-in-server/backend/src/applications/users/interfaces/user-preferences.interface'
import type { UserAppPassword } from '@sync-in-server/backend/src/applications/users/interfaces/user-secrets.interface'
import type {
  EventChangeOnlineStatus,
  EventUpdateOnlineStatus,
  UserOnline
} from '@sync-in-server/backend/src/applications/users/interfaces/websocket.interface'
import { LINK_CONTEXT_PARAMETER } from '@sync-in-server/backend/src/authentication/constants/auth'
import { API_TWO_FA_ADMIN_RESET_USER, API_TWO_FA_DISABLE, API_TWO_FA_ENABLE } from '@sync-in-server/backend/src/authentication/constants/routes'
import type { LoginResponseDto } from '@sync-in-server/backend/src/authentication/dto/login-response.dto'
import type { TwoFaVerifyWithPasswordDto } from '@sync-in-server/backend/src/authentication/providers/two-fa/auth-two-fa.dtos'
import type {
  TwoFaEnableResult,
  TwoFaSetup,
  TwoFaVerifyResult
} from '@sync-in-server/backend/src/authentication/providers/two-fa/auth-two-fa.interfaces'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { Socket } from 'ngx-socket-io'
import { catchError, EMPTY, map, Observable, of, tap } from 'rxjs'
import { AuthLinkService } from '../../auth/auth-link.service'
import { AppMenu, AppMenuEntry, isAppMenu, isAppMenuSeparator } from '../../layout/layout.interfaces'
import { LayoutService } from '../../layout/layout.service'
import { StoreService } from '../../store/store.service'
import { NotificationsService } from '../notifications/notifications.service'
import { RECENTS_PATH } from '../recents/recents.constants'
import { SPACES_MENU, SPACES_TITLE } from '../spaces/spaces.constants'
import { UserAuth2FaVerifyDialogComponent } from './components/dialogs/user-auth-2fa-verify-dialog.component'
import { UserType } from './interfaces/user.interface'
import { GroupBrowseModel } from './models/group-browse.model'
import { GuestUserModel } from './models/guest.model'
import { MemberModel } from './models/member.model'
import { UserOnlineModel } from './models/user-online.model'
import { myAvatarUrl } from './user.functions'

type Auth2FaVerifyDialogResult = false | HttpHeaders | undefined

@Injectable({ providedIn: 'root' })
export class UserService {
  private readonly http = inject(HttpClient)
  private readonly layout = inject(LayoutService)
  private readonly store = inject(StoreService)
  private readonly webSocket = inject(Socket)
  private readonly notifications = inject(NotificationsService)
  private readonly authLink = inject(AuthLinkService)
  private sessionVersion: symbol | null = null

  constructor() {
    this.fromWebSocketEvent('connect').subscribe(() => this.notifications.checkUnreadNotifications())
    this.fromWebSocketEvent('disconnect').subscribe(() => this.store.onlineUsers.set([]))
    this.fromWebSocketEvent(NOTIFICATIONS_WS.EVENTS.NOTIFICATION).subscribe(() => this.notifications.checkUnreadNotifications(true))
    this.fromWebSocketEvent<UserOnline>(USERS_WS.EVENTS.ONLINE_USER)
      .pipe(map((u: UserOnline) => new UserOnlineModel(u, this.authLink.context()?.uuid ?? null)))
      .subscribe((user) => this.newOnlineUser(user))
    this.fromWebSocketEvent<UserOnline[]>(USERS_WS.EVENTS.ONLINE_USERS)
      .pipe(map((users: UserOnline[]) => users.map((u) => new UserOnlineModel(u, this.authLink.context()?.uuid ?? null))))
      .subscribe((users) => this.setOnlineUsers(users))
    this.fromWebSocketEvent<EventUpdateOnlineStatus>(USERS_WS.EVENTS.ONLINE_STATUS).subscribe((event) => this.receiveOnlineStatus(event))
  }

  get user() {
    return this.store.user()
  }

  initUser(user: UserType, impersonate = false) {
    if (impersonate || (this.store.user() && this.store.user().id !== user.id)) {
      this.disconnectWebSocket()
      this.store.clearSearch()
    }
    this.refreshAvatar()
    this.layout.setLanguage(user.language).catch(console.error)
    if (!user.isLink) this.layout.setThemePreference(user.preferences.theme)
    this.store.userImpersonate.set(impersonate || user.impersonated)
    this.store.user.set(user)
    this.checkQuota(this.user)
    this.connectWebSocket()
  }

  loadUser(): Observable<Omit<LoginResponseDto, 'token'>> {
    return this.http.get<Omit<LoginResponseDto, 'token'>>(API_USERS_ME)
  }

  refreshUser() {
    // A response for the previous session must not overwrite the current user.
    const requestSessionVersion = this.sessionVersion
    this.loadUser().subscribe({
      next: (r: Omit<LoginResponseDto, 'token'>) => {
        if (!requestSessionVersion || requestSessionVersion !== this.sessionVersion) return
        if (r.user.id !== this.store.user()?.id) {
          this.initUser(r.user)
          return
        }
        if (!r.user.isLink) this.layout.setThemePreference(r.user.preferences.theme)
        this.store.user.set(r.user)
      },
      error: (e: HttpErrorResponse) => console.error(e)
    })
  }

  connectWebSocket() {
    this.sessionVersion ??= Symbol()
    const linkContext = this.authLink.context()?.uuid
    this.webSocket.ioSocket.io.opts.query = {
      onlineStatus: this.user.onlineStatus,
      ...(linkContext && { [LINK_CONTEXT_PARAMETER]: linkContext })
    }
    this.webSocket.connect()
  }

  disconnectWebSocket() {
    this.sessionVersion = null
    this.webSocket.ioSocket.sendBuffer.length = 0
    this.webSocket.disconnect()
  }

  private fromWebSocketEvent<T = unknown>(eventName: string): Observable<T> {
    return new Observable<T>((subscriber) => {
      const listener = (...args: unknown[]) => subscriber.next(args[0] as T)
      this.webSocket.on(eventName, listener)
      return () => this.webSocket.removeListener(eventName, listener)
    })
  }

  setOnlineUsers(users: UserOnlineModel[]) {
    this.store.onlineUsers.set(users)
  }

  newOnlineUser(user: UserOnlineModel) {
    if (this.store.onlineUsers().find((u) => u.id === user.id)) {
      this.receiveOnlineStatus({ userId: user.id, status: user.onlineStatus })
    } else {
      this.store.onlineUsers.update((users: UserOnlineModel[]) => [user, ...users])
    }
  }

  userHavePermission(application: USER_PERMISSION): boolean {
    if (this.user.isAdmin) {
      return true
    }
    if (this.user) {
      return this.user.applications.indexOf(application) !== -1
    }
    return false
  }

  browseGroup(name?: string): Observable<GroupBrowseModel> {
    // Encode the raw name as a single segment to preserve literal escapes such as %23.
    return this.http
      .get<GroupBrowse>(`${API_USERS_MY_GROUPS_BROWSE}${name ? `/${encodeURIComponent(name)}` : ''}`)
      .pipe(map((browse) => new GroupBrowseModel(browse)))
  }

  createPersonalGroup(userCreateOrUpdateGroupDto: UserCreateOrUpdateGroupDto): Observable<MemberModel> {
    return this.http.post<GroupMember>(API_USERS_MY_GROUPS, userCreateOrUpdateGroupDto).pipe(map((g) => new MemberModel(g)))
  }

  updatePersonalGroup(groupId: string, userCreateOrUpdateGroupDto: UserCreateOrUpdateGroupDto): Observable<MemberModel> {
    return this.http.put<GroupMember>(`${API_USERS_MY_GROUPS}/${groupId}`, userCreateOrUpdateGroupDto).pipe(map((g) => new MemberModel(g)))
  }

  leavePersonalGroup(groupId: string): Observable<void> {
    return this.http.delete<void>(`${API_USERS_MY_GROUPS_LEAVE}/${groupId}`)
  }

  addUsersToGroup(groupId: string, userIds: string[]): Observable<void> {
    return this.http.patch<void>(`${API_USERS_MY_GROUPS}/${groupId}/${USERS_ROUTE.USERS}`, userIds)
  }

  deletePersonalGroup(groupId: string): Observable<void> {
    return this.http.delete<void>(`${API_USERS_MY_GROUPS}/${groupId}`)
  }

  updateUserFromPersonalGroup(groupId: string, userId: string, updateUserFromGroupDto: UpdateUserFromGroupDto): Observable<void> {
    return this.http.patch<void>(`${API_USERS_MY_GROUPS}/${groupId}/${USERS_ROUTE.USERS}/${userId}`, updateUserFromGroupDto)
  }

  removeUserFromGroup(groupId: string, userId: string): Observable<void> {
    return this.http.delete<void>(`${API_USERS_MY_GROUPS}/${groupId}/${USERS_ROUTE.USERS}/${userId}`)
  }

  listGuests(): Observable<GuestUserModel[]> {
    return this.http.get<GuestUser[]>(API_USERS_MY_GUESTS).pipe(map((guests) => guests.map((g) => new GuestUserModel(g))))
  }

  getGuest(guestId: string): Observable<GuestUserModel> {
    return this.http.get<GuestUser>(`${API_USERS_MY_GUESTS}/${guestId}`).pipe(map((g) => new GuestUserModel(g)))
  }

  createGuest(createUserDto: CreateUserDto): Observable<GuestUserModel> {
    return this.http.post<GuestUser>(API_USERS_MY_GUESTS, createUserDto).pipe(map((g) => new GuestUserModel(g)))
  }

  updateGuest(guestId: string, updateUserDto: UpdateUserDto): Observable<GuestUserModel | null> {
    return this.http.put<GuestUser>(`${API_USERS_MY_GUESTS}/${guestId}`, updateUserDto).pipe(map((g) => (g ? new GuestUserModel(g) : null)))
  }

  deleteGuest(guestId: string): Observable<void> {
    return this.http.delete<void>(`${API_USERS_MY_GUESTS}/${guestId}`)
  }

  genAvatar() {
    this.http.patch(API_USERS_MY_AVATAR, null).subscribe({
      next: () => this.refreshAvatar(),
      error: (e) => this.layout.sendNotification('error', 'Configuration', 'Avatar', e)
    })
  }

  uploadAvatar(file: File) {
    const formData: FormData = new FormData()
    formData.append('file', file)
    this.http.put(API_USERS_MY_AVATAR, formData).subscribe({
      next: () => this.refreshAvatar(),
      error: (e) => this.layout.sendNotification('error', 'Configuration', 'Avatar', e)
    })
  }

  changePassword(userPasswordDto: UserUpdatePasswordDto, twoFaHeaders: HttpHeaders | undefined): Observable<any> {
    return this.http.put(API_USERS_MY_PASSWORD, userPasswordDto, twoFaHeaders ? { headers: twoFaHeaders } : undefined)
  }

  changeLanguage(userLanguageDto: UserLanguageDto): Observable<any> {
    return this.http.put(API_USERS_MY_LANGUAGE, userLanguageDto)
  }

  changeNotification(userNotificationDto: UserNotificationDto): Observable<any> {
    return this.http.put(API_USERS_MY_NOTIFICATION, userNotificationDto)
  }

  changePreferences(patch: UserPreferencesDto): Observable<UserPreferences> {
    const userId = this.user.id
    return this.http.patch<UserPreferences>(API_USERS_MY_PREFERENCES, patch).pipe(
      catchError((e: HttpErrorResponse) => {
        const message =
          patch.theme !== undefined
            ? 'Unable to update theme preference'
            : patch.editor !== undefined
              ? 'Unable to update editor preference'
              : patch.showHiddenFiles !== undefined
                ? 'Unable to update hidden files preference'
                : patch.singleClickNavigation !== undefined
                  ? 'Unable to update single-click preference'
                  : patch.sidebarQuickAccessVisibility !== undefined || patch.sidebarQuickAccessPosition !== undefined
                    ? 'Unable to update sidebar preference'
                    : 'Unable to update notification preference'
        this.layout.sendNotification('error', 'Configuration', message, e)
        return EMPTY
      }),
      tap(() => {
        const user = this.user
        if (user?.id !== userId) return
        const preferences = { ...user.preferences, ...patch }
        this.store.user.set({ ...user, preferences })
        if (patch.theme !== undefined) this.layout.setThemePreference(preferences.theme)
      })
    )
  }

  changeStorageIndexing(userStorageIndexingDto: UserStorageIndexingDto): Observable<any> {
    return this.http.put(API_USERS_MY_STORAGE_INDEXING, userStorageIndexingDto)
  }

  changeFileVersioning(dto: UserFileVersioningDto): Observable<void> {
    return this.http.put<void>(API_USERS_MY_FILE_VERSIONING, dto)
  }

  changeOnlineStatus(status: USER_ONLINE_STATUS, store: boolean = true) {
    if (!this.sessionVersion) return
    this.webSocket.emit(USERS_WS.EVENTS.ONLINE_STATUS, { status: status, store: store } satisfies EventChangeOnlineStatus)
  }

  receiveOnlineStatus(userOnlineStatus: EventUpdateOnlineStatus) {
    if (this.user.id === userOnlineStatus.userId) {
      this.user.onlineStatus = userOnlineStatus.status
      this.store.user.set(this.user)
    } else if (this.store.onlineUsers().length) {
      this.store.onlineUsers.update((users) =>
        users.map((user) =>
          user.id === userOnlineStatus.userId
            ? ({
                ...user,
                onlineStatus: userOnlineStatus.status
              } as UserOnlineModel)
            : user
        )
      )
    }
  }

  searchMembers(search: SearchMembersDto, omitPermissions: SPACE_OPERATION[] = []): Observable<MemberModel[]> {
    return this.http.request<Member[]>('search', USERS_ROUTE.BASE, { body: search }).pipe(
      map((members: Member[]) => members.map((m: Member) => new MemberModel(m, omitPermissions))),
      catchError(() => of([]))
    )
  }

  getDefaultLandingPath(): string {
    this.setMenusVisibility([SPACES_MENU])
    return SPACES_MENU.link || RECENTS_PATH.BASE
  }

  setMenusVisibility(menus: AppMenuEntry[]) {
    for (const menu of menus) {
      if (isAppMenuSeparator(menu)) {
        continue
      }
      if (menu.id) {
        menu.hide = !this.userHavePermission(menu.id)
        if (menu.hide) continue
      }
      if (menu.checks?.length) {
        menu.hide = !menu.checks.map((check) => (check.negate ? !this[check.prop][check.value] : this[check.prop][check.value])).every((r) => !!r)
      }
      if (menu.submenus?.length) {
        this.setMenusVisibility(menu.submenus)
      }
      menu.hasSubmenus = !!menu.submenus?.some((submenu) => isAppMenu(submenu) && !submenu.hide)
      // updates the files menu link based on user permissions
      if (menu.title === SPACES_TITLE.FILES) {
        const defaultMenu = this.findFirstVisibleMenu(menu.submenus, true) ?? this.findFirstVisibleMenu(menu.submenus)
        if (defaultMenu) {
          menu.link = defaultMenu.link
        }
      }
    }
  }

  private findFirstVisibleMenu(menus: AppMenuEntry[] | undefined, defaultLinkCandidate = false): AppMenu | undefined {
    return menus?.find((menu): menu is AppMenu => isAppMenu(menu) && !menu.hide && (!defaultLinkCandidate || !!menu.defaultLinkCandidate))
  }

  refreshAvatar() {
    this.store.userAvatarUrl.set(myAvatarUrl(this.authLink.context()?.uuid ?? null))
  }

  checkAppStoreAvailability() {
    this.http.get<AppStoreManifest>(`${SYNC_ROUTE.BASE}/${SYNC_ROUTE.APP_STORE}`).subscribe({
      next: (manifest: AppStoreManifest) => this.store.appStoreManifest.set(manifest),
      error: (e: HttpErrorResponse) => console.error(e)
    })
  }

  getEditorProviderPreference(): UserPreferences['editor'] {
    return this.user?.preferences?.editor ?? null
  }

  setEditorProviderPreference(editorProvider: UserPreferences['editor']) {
    this.changePreferences({ editor: editorProvider }).subscribe()
  }

  listAppPasswords(): Observable<Omit<UserAppPassword, 'password'>[]> {
    return this.http.get<Omit<UserAppPassword, 'password'>[]>(API_USERS_MY_APP_PASSWORDS)
  }

  generateAppPassword(userAppPasswordDto: UserAppPasswordDto, twoFaHeaders: HttpHeaders): Observable<UserAppPassword> {
    return this.http.post<UserAppPassword>(API_USERS_MY_APP_PASSWORDS, userAppPasswordDto, { headers: twoFaHeaders })
  }

  deleteAppPassword(name: string, twoFaHeaders: HttpHeaders): Observable<void> {
    return this.http.delete<void>(`${API_USERS_MY_APP_PASSWORDS}/${name}`, { headers: twoFaHeaders })
  }

  init2Fa(): Observable<TwoFaSetup> {
    return this.http.get<TwoFaSetup>(API_TWO_FA_ENABLE)
  }

  enable2Fa(twoFaVerifyWithPasswordDto: TwoFaVerifyWithPasswordDto): Observable<TwoFaEnableResult> {
    return this.http.post<TwoFaEnableResult>(API_TWO_FA_ENABLE, twoFaVerifyWithPasswordDto)
  }

  disable2Fa(twoFaVerifyDto: TwoFaVerifyWithPasswordDto): Observable<TwoFaVerifyResult> {
    return this.http.post<TwoFaVerifyResult>(API_TWO_FA_DISABLE, twoFaVerifyDto)
  }

  adminResetUser2Fa(userId: string, twoFaHeaders: HttpHeaders): Observable<TwoFaVerifyResult> {
    return this.http.post<TwoFaVerifyResult>(`${API_TWO_FA_ADMIN_RESET_USER}/${userId}`, null, { headers: twoFaHeaders })
  }

  async auth2FaVerifyDialog(withPassword: true, passwordFallback?: boolean): Promise<false | HttpHeaders>
  async auth2FaVerifyDialog(withPassword: false, passwordFallback: true): Promise<false | HttpHeaders>
  async auth2FaVerifyDialog(withPassword?: false, passwordFallback?: false): Promise<Auth2FaVerifyDialogResult>
  async auth2FaVerifyDialog(withPassword = false, passwordFallback = false): Promise<Auth2FaVerifyDialogResult> {
    // returns: false (dialog closed), undefined (no check), `HttpHeaders` (code and/or password to check)
    const TwoFaEnabled = this.store.server().twoFaEnabled && this.user.twoFaEnabled
    const requirePassword = withPassword || (passwordFallback && !TwoFaEnabled)
    if (requirePassword || TwoFaEnabled) {
      return new Promise((resolve) => {
        const modalRef: BsModalRef<UserAuth2FaVerifyDialogComponent> = this.layout.openDialog(
          UserAuth2FaVerifyDialogComponent,
          'xs',
          { initialState: { withPassword: requirePassword, withTwoFaEnabled: TwoFaEnabled } },
          { keyboard: false }
        )
        modalRef.content.isValid = (result: false | HttpHeaders) => {
          resolve(result)
        }
      })
    }
    return undefined
  }

  private checkQuota(user: UserType) {
    if (user.isGuest || user.isLink) return
    if (user.storageQuota) {
      const remaining: number = Math.round((100 / user.storageQuota) * (user.storageQuota - user.storageUsage))
      if (remaining <= 1) {
        this.layout.sendNotification('error', 'Storage Quota', 'No more space available', null, { disableTimeOut: true, closeButton: true })
      } else if (remaining <= 5) {
        this.layout.sendNotification('warning', 'Storage Quota', this.layout.translateString('available_space_is_low', { nb: remaining }), null, {
          disableTimeOut: true,
          closeButton: true
        })
      } else if (remaining <= 10) {
        this.layout.sendNotification('info', 'Storage Quota', this.layout.translateString('available_space_is_low', { nb: remaining }), null, {
          disableTimeOut: true,
          closeButton: true
        })
      }
    }
  }
}
