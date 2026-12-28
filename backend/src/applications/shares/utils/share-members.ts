import { ACTION } from '../../../common/constants.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import type { ShareMemberDto } from '../dto/create-or-update-share.dto.js'
import type { AppliedMemberChange } from '../interfaces/share-permissions.interface.js'

export function savedMembersForPropagation<T extends Pick<ShareMemberDto, 'id' | 'type'>>(
  previousMembers: T[],
  applied: AppliedMemberChange<T>[]
): T[] {
  const memberKey = (member: Pick<T, 'id' | 'type'>): string =>
    `${member.type === MEMBER_TYPE.USER || member.type === MEMBER_TYPE.GUEST ? 'user' : 'group'}:${member.id}`
  const membersByKey = new Map(previousMembers.map((member) => [memberKey(member), member]))
  // Replay successful writes in order so partial updates preserve fields from earlier writes.
  for (const change of applied) {
    const key = memberKey(change.member)
    switch (change.action) {
      case ACTION.ADD:
        membersByKey.set(key, change.member)
        break
      case ACTION.UPDATE: {
        const member = membersByKey.get(key)
        if (member) membersByKey.set(key, { ...member, ...change.changes })
        break
      }
      case ACTION.DELETE:
        membersByKey.delete(key)
        break
    }
  }
  return [...membersByKey.values()]
}
