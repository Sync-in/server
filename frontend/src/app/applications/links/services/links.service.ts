import { HttpClient, HttpErrorResponse } from '@angular/common/http'
import { inject, Injectable } from '@angular/core'
import { Router } from '@angular/router'
import { LINK_ERROR, LINK_TYPE } from '@sync-in-server/backend/src/applications/links/constants/links'
import {
  API_PUBLIC_LINK_ACCESS,
  API_PUBLIC_LINK_AUTH,
  API_PUBLIC_LINK_DOWNLOAD,
  API_PUBLIC_LINK_VALIDATION
} from '@sync-in-server/backend/src/applications/links/constants/routes'
import type { CreateOrUpdateLinkDto } from '@sync-in-server/backend/src/applications/links/dto/create-or-update-link.dto'
import type { LinkGuest } from '@sync-in-server/backend/src/applications/links/interfaces/link-guest.interface'
import type { SpaceLink } from '@sync-in-server/backend/src/applications/links/interfaces/link-space.interface'
import {
  API_SHARES_LINKS,
  API_SHARES_LINKS_LIST,
  API_SHARES_LINKS_UUID,
  SHARES_ROUTE
} from '@sync-in-server/backend/src/applications/shares/constants/routes'
import { SPACE_OPERATION, SPACE_ROLE } from '@sync-in-server/backend/src/applications/spaces/constants/spaces'
import { MEMBER_TYPE } from '@sync-in-server/backend/src/applications/users/constants/member'
import type { UserPasswordDto } from '@sync-in-server/backend/src/applications/users/dto/user-properties.dto'
import type { LoginResponseDto } from '@sync-in-server/backend/src/authentication/dto/login-response.dto'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { ClipboardService } from 'ngx-clipboard'
import { catchError, EMPTY, map, Observable, of, throwError } from 'rxjs'
import { take } from 'rxjs/operators'
import { AuthService } from '../../../auth/auth.service'
import { downloadWithAnchor } from '../../../common/utils/functions'
import { LayoutService } from '../../../layout/layout.service'
import { FilesService } from '../../files/services/files.service'
import type { ShareModel } from '../../shares/models/share.model'
import type { SpaceModel } from '../../spaces/models/space.model'
import { SPACES_PATH } from '../../spaces/spaces.constants'
import { MemberModel } from '../../users/models/member.model'
import { LinkDialogComponent } from '../components/dialogs/link-dialog.component'
import { LINKS_PATH } from '../links.constants'
import { ShareLinkModel } from '../models/share-link.model'

@Injectable({
  providedIn: 'root'
})
export class LinksService {
  private readonly router = inject(Router)
  private readonly http = inject(HttpClient)
  private readonly layout = inject(LayoutService)
  private readonly authService = inject(AuthService)
  private readonly clipboard = inject(ClipboardService)
  private readonly filesService = inject(FilesService)

  shareLinksList(): Observable<ShareLinkModel[]> {
    return this.http.get<ShareLinkModel[]>(API_SHARES_LINKS_LIST).pipe(map((sls: Partial<ShareLinkModel>[]) => sls.map((s) => new ShareLinkModel(s))))
  }

  shareLink(shareId: ShareLinkModel['id']): Observable<ShareLinkModel> {
    return this.http.get<ShareLinkModel>(`${API_SHARES_LINKS}/${shareId}`).pipe(map((s: Partial<ShareLinkModel>) => new ShareLinkModel(s)))
  }

  shareLinkChild(shareId: ShareModel['id'], childId: ShareLinkModel['id']): Observable<ShareLinkModel> {
    return this.http
      .get<ShareLinkModel>(`${API_SHARES_LINKS}/${shareId}/${SHARES_ROUTE.CHILDREN}/${childId}`)
      .pipe(map((s: Partial<ShareLinkModel>) => new ShareLinkModel(s)))
  }

  linkFromSpaceOrShare(linkId: LinkGuest['id'], shareOrSpaceId: ShareModel['id'] | SpaceModel['id'], type: LINK_TYPE): Observable<LinkGuest> {
    return this.http.get<LinkGuest>(`${API_SHARES_LINKS}/${linkId}/${type}/${shareOrSpaceId}`)
  }

  linkValidation(uuid: string): Observable<SpaceLink | false> {
    return this.http.get<{ ok: boolean; error: string | null; link: SpaceLink }>(`${API_PUBLIC_LINK_VALIDATION}/${uuid}`).pipe(
      map((r: { ok: boolean; error: string | null; link: SpaceLink }) => {
        if (r.ok) {
          return r.link
        }
        if (r.error) {
          if (r.error === LINK_ERROR.UNAUTHORIZED) {
            this.router.navigate([`${LINKS_PATH.LINK}/${uuid}/${LINKS_PATH.AUTH}`]).catch(console.error)
          } else {
            this.router.navigate([`${LINKS_PATH.LINK}/${uuid}/${r.error}`]).catch(console.error)
          }
        }
        return false
      }),
      catchError((e: HttpErrorResponse): Observable<false> => {
        if (e.status === 429) {
          this.navigateToPublicLinkError(uuid, LINKS_PATH.RATE_LIMIT)
          return of(false)
        }
        this.authService.logout()
        return of(false)
      })
    )
  }

  linkAccessOrView(uuid: string, link: SpaceLink, viewFile = false) {
    this.http
      .get<LoginResponseDto>(`${API_PUBLIC_LINK_ACCESS}/${uuid}`)
      .pipe(
        catchError((e: HttpErrorResponse) => {
          if (e.status === 429) {
            this.navigateToPublicLinkError(uuid, LINKS_PATH.RATE_LIMIT)
          } else {
            console.error(e)
          }
          return EMPTY
        })
      )
      .subscribe((r) => {
        if (!r.token) {
          // Already authenticated
          this.authService.initUser(r)
        } else {
          // First authentication with token
          this.authService.initUserFromResponse(r)
        }
        if (viewFile) {
          this.filesService.open(`${SPACES_PATH.SHARES}/${link.share.alias}`).catch(console.error)
        } else if (link.space) {
          this.router.navigate([SPACES_PATH.SPACES_FILES, link.space.alias]).catch(console.error)
        } else {
          if (link.share.isDir) {
            this.router.navigate([SPACES_PATH.SPACES_SHARES, link.share.alias]).catch(console.error)
          } else {
            this.router.navigate([SPACES_PATH.SPACES_SHARES], { queryParams: { select: link.share.alias } }).catch(console.error)
          }
        }
      })
  }

  linkDownload(uuid: string) {
    downloadWithAnchor(`${API_PUBLIC_LINK_DOWNLOAD}/${uuid}`)
  }

  linkAuthentication(uuid: string, password: string): Observable<boolean> {
    return this.http.post<LoginResponseDto>(`${API_PUBLIC_LINK_AUTH}/${uuid}`, { password } as UserPasswordDto).pipe(
      map((r: LoginResponseDto) => {
        this.authService.initUserFromResponse(r)
        this.router.navigate([`${LINKS_PATH.LINK}/${uuid}`]).catch(console.error)
        return true
      }),
      catchError((e: HttpErrorResponse) => {
        if (e.status === 429) return throwError(() => e)
        if (e.error.message === LINK_ERROR.UNAUTHORIZED) {
          this.layout.sendNotification('error', 'Link', 'Bad password')
        } else {
          this.router.navigate([`${LINKS_PATH.LINK}/${uuid}/${e.error.message}`]).catch(console.error)
        }
        return of(false)
      })
    )
  }

  copyLinkToClipboard(uuid: string) {
    this.clipboard.copyFromContent(this.getPublicLinkUrl(uuid))
  }

  getPublicLinkUrl(uuid: string): string {
    return `${document.location.origin}/#/${LINKS_PATH.LINK}/${uuid}`
  }

  genUUID(): Observable<string> {
    return this.http.get<{ uuid: string }>(API_SHARES_LINKS_UUID).pipe(map((r) => r.uuid))
  }

  createLinkDialog(obj: ShareModel | SpaceModel, onLinkChange?: () => void) {
    /* create link when space/share is submitted */
    this.genUUID().subscribe((uuid: string) => {
      const modalRef: BsModalRef<LinkDialogComponent> = this.layout.openDialog(LinkDialogComponent, 'lg', {
        initialState: { link: { name: obj.name, uuid: uuid, isActive: true, nbAccess: 0 } } as LinkDialogComponent
      })
      this.subscribeToSubmitLinkModal(modalRef, obj, undefined, onLinkChange)
    })
  }

  updateLinkFromSpaceOrShare(
    linkId: LinkGuest['id'],
    shareOrSpaceId: ShareModel['id'] | SpaceModel['id'],
    type: LINK_TYPE,
    createOrUpdateLinkDto: CreateOrUpdateLinkDto
  ): Observable<LinkGuest> {
    return this.http.put<LinkGuest>(`${API_SHARES_LINKS}/${linkId}/${type}/${shareOrSpaceId}`, createOrUpdateLinkDto)
  }

  editLinkDialog(member: MemberModel, obj: ShareModel | SpaceModel, type: LINK_TYPE, onLinkChange?: () => void) {
    /* update link when space/share is submitted */
    if (obj.id === '' || member?.linkSettings?.uuid) {
      // update link on a new share
      const modalRef: BsModalRef<LinkDialogComponent> = this.layout.openDialog(LinkDialogComponent, 'lg', {
        initialState: { link: member.linkSettings } as LinkDialogComponent
      })
      this.subscribeToSubmitLinkModal(modalRef, obj, member, onLinkChange)
    } else {
      // update link on an existing share
      this.linkFromSpaceOrShare(member.linkId, obj.id, type).subscribe({
        next: (l: LinkGuest) => {
          const modalRef: BsModalRef<LinkDialogComponent> = this.layout.openDialog(LinkDialogComponent, 'lg', {
            initialState: { link: { ...l, permissions: member.permissions } } as LinkDialogComponent
          })
          this.subscribeToSubmitLinkModal(modalRef, obj, member, onLinkChange)
        },
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Link error', member.name || obj.name, e)
      })
    }
  }

  shareLinkGuestToMember(userId: LinkGuest['userId'], linkId: LinkGuest['id'], link: LinkGuest): MemberModel {
    return new MemberModel(
      {
        id: userId,
        linkId: linkId,
        name: link.name,
        description: link.email,
        createdAt: link.createdAt,
        permissions: link.permissions,
        type: MEMBER_TYPE.LINK,
        spaceRole: SPACE_ROLE.IS_MEMBER,
        linkSettings: link
      },
      [SPACE_OPERATION.SHARE_INSIDE, SPACE_OPERATION.SHARE_OUTSIDE]
    )
  }

  private subscribeToSubmitLinkModal(
    modalRef: BsModalRef<LinkDialogComponent>,
    obj: ShareModel | SpaceModel,
    member?: MemberModel,
    onLinkChange?: () => void
  ) {
    modalRef.content.submitEvent.pipe(take(1)).subscribe((diffLink: CreateOrUpdateLinkDto) => {
      if (Object.keys(diffLink).length) {
        const linkGuest: LinkGuest = Object.assign(modalRef.content.link, diffLink)
        // Keep draft identities stable and distinct after deleting another draft.
        let userId = linkGuest.userId ?? member?.id
        if (userId == null) {
          const memberIds = new Set(obj.links.map((link) => link.id))
          let draftId = -1
          while (memberIds.has(String(draftId))) draftId--
          userId = String(draftId)
        }
        const linkMember = this.shareLinkGuestToMember(userId, member?.linkId ?? userId, linkGuest)
        obj.links = [linkMember, ...obj.links.filter((link) => link.linkId !== linkMember.linkId)]
        onLinkChange?.()
      }
      modalRef.content.layout.closeDialog()
    })
  }

  private navigateToPublicLinkError(uuid: string, error: string) {
    this.router.navigate([`${LINKS_PATH.LINK}/${uuid}/${error}`]).catch(console.error)
  }
}
