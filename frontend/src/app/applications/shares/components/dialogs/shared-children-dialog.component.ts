import { NgTemplateOutlet } from '@angular/common'
import { HttpErrorResponse } from '@angular/common/http'
import { Component, EventEmitter, inject, Input, OnInit, Output, signal } from '@angular/core'
import { LucideDynamicIcon } from '@lucide/angular'
import type { ShareChild } from '@sync-in-server/backend/src/applications/shares/models/share-child.model'
import { L10nTranslateDirective } from 'angular-l10n'
import { BsModalRef } from 'ngx-bootstrap/modal'
import { Observable } from 'rxjs'
import { take } from 'rxjs/operators'
import { AutoResizeDirective } from '../../../../common/directives/auto-resize.directive'
import { TapDirective } from '../../../../common/directives/tap.directive'
import { LayoutService } from '../../../../layout/layout.service'
import { LinkDialogComponent } from '../../../links/components/dialogs/link-dialog.component'
import { ShareLinkModel } from '../../../links/models/share-link.model'
import { LinksService } from '../../../links/services/links.service'
import { SpaceModel } from '../../../spaces/models/space.model'
import { SpacesService } from '../../../spaces/services/spaces.service'
import { SPACES_ICON } from '../../../spaces/spaces.constants'
import { UserAvatarComponent } from '../../../users/components/utils/user-avatar.component'
import { ShareChildModel } from '../../models/share-child.model'
import type { ShareFileModel } from '../../models/share-file.model'
import { ShareModel } from '../../models/share.model'
import { SharesService } from '../../services/shares.service'
import { ShareDialogComponent } from './share-dialog.component'

@Component({
  selector: 'app-shared-children-dialog',
  templateUrl: 'shared-children-dialog.component.html',
  imports: [AutoResizeDirective, NgTemplateOutlet, L10nTranslateDirective, LucideDynamicIcon, TapDirective, UserAvatarComponent],
  styleUrls: ['shared-children-dialog.component.scss']
})
export class SharedChildrenDialogComponent implements OnInit {
  @Input() share: Pick<ShareFileModel, 'id' | 'name'>
  @Input() space: SpaceModel
  @Input() fromAdmin = false
  @Output() sharesCountEvent = new EventEmitter<number>()
  protected readonly layout = inject(LayoutService)
  protected readonly icons = { SHARES: SPACES_ICON.SHARES, LINKS: SPACES_ICON.LINKS }
  protected readonly childShares = signal<ShareChildModel[]>([])
  protected readonly childSharesLength = signal(0)
  protected readonly selected = signal<ShareChildModel>(undefined)
  private readonly sharesService = inject(SharesService)
  private readonly linksService = inject(LinksService)
  private readonly spacesService = inject(SpacesService)

  ngOnInit() {
    this.loadChildShares()
  }

  loadChildShares() {
    let req: Observable<ShareChild[]>
    if (this.share) {
      req = this.sharesService.listChildShares(this.share.id)
    } else if (this.space) {
      req = this.spacesService.listSpaceShares(this.space.id)
    } else {
      console.error('share or space not defined')
      return
    }
    req.subscribe({
      next: (shares: ShareChild[]) => {
        this.childSharesLength.set(shares.length)
        this.sharesCountEvent.emit(shares.length)
        this.setShares(shares.map((s) => new ShareChildModel(s)))
      },
      error: (e: HttpErrorResponse) => {
        this.childShares.set([])
        this.childSharesLength.set(0)
        this.layout.sendNotification('error', 'Child shares', e.error.message)
      }
    })
  }

  onSelect(share: ShareChildModel) {
    this.selected.set(share)
  }

  onShareActivate(share: ShareChildModel) {
    this.onSelect(share)
    this.openChildShare()
  }

  openChildShare() {
    const childShare = this.selected()
    if (!childShare) return
    if (childShare.isShareLink) {
      let req: Observable<ShareLinkModel>
      if (this.share) {
        req = this.linksService.shareLinkChild(this.share.id, childShare.id)
      } else if (this.space) {
        req = this.spacesService.getSpaceShareLink(this.space.id, childShare.id)
      } else {
        console.error('share or space not defined')
        return
      }
      req.subscribe({
        next: (share: ShareLinkModel) => {
          const modalRef: BsModalRef<LinkDialogComponent> = this.layout.openDialog(LinkDialogComponent, 'lg', {
            initialState: { share: share } as LinkDialogComponent
          })
          modalRef.content.shareChange.pipe(take(1)).subscribe((r: ['update' | 'delete', ShareLinkModel] | ['add', ShareModel]) => {
            const [action, s] = r
            if (action === 'update') {
              childShare.name = s.name
              this.childShares.update((shares) => [...shares])
            } else {
              this.loadChildShares()
            }
          })
        },
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Edit children shares', childShare.name, e)
      })
    } else {
      let req: Observable<ShareModel>
      if (this.share) {
        req = this.sharesService.getShareChild(this.share.id, childShare.id)
      } else if (this.space) {
        req = this.spacesService.getSpaceShare(this.space.id, childShare.id)
      } else {
        console.error('share or space not defined')
        return
      }
      req.subscribe({
        next: (share: ShareModel) => {
          const modalRef: BsModalRef<ShareDialogComponent> = this.layout.openDialog(ShareDialogComponent, 'lg', {
            initialState: {
              ...(this.share ? { parentShareId: this.share.id } : {}),
              ...(this.space ? { parentSpaceId: this.space.id } : {}),
              share: share,
              fromAdmin: this.fromAdmin
            } as ShareDialogComponent
          })
          modalRef.content.shareChange.pipe(take(1)).subscribe((r: ['update' | 'delete' | string, ShareModel]) => {
            const [action, s] = r
            if (action === 'update') {
              childShare.name = s.name
              childShare.alias = s.alias
              this.childShares.update((shares) => [...shares])
            } else {
              this.loadChildShares()
            }
          })
        },
        error: (e: HttpErrorResponse) => this.layout.sendNotification('error', 'Edit children shares', childShare.name, e)
      })
    }
  }

  private setShares(shares: ShareChildModel[]) {
    const childrenByParentId = new Map<ShareChild['id'], ShareChildModel[]>()
    for (const share of shares) {
      const parentId = share.parentId ?? ''
      const children = childrenByParentId.get(parentId)
      if (children) {
        children.push(share)
      } else {
        childrenByParentId.set(parentId, [share])
      }
    }
    for (const share of shares) {
      share.children = childrenByParentId.get(share.id)
    }
    this.childShares.set(childrenByParentId.get(this.share?.id ?? '') ?? [])
  }
}
