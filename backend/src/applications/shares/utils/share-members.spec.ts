import { ACTION } from '../../../common/constants.js'
import { SPACE_OPERATION, SPACE_ROLE } from '../../spaces/constants/spaces.js'
import { MEMBER_TYPE } from '../../users/constants/member.js'
import { savedMembersForPropagation } from './share-members.js'

describe(savedMembersForPropagation.name, () => {
  it('combines successive role and permission updates for a space member', () => {
    const member = {
      id: '2',
      type: MEMBER_TYPE.USER,
      spaceRole: SPACE_ROLE.IS_MANAGER,
      permissions: SPACE_OPERATION.MODIFY
    }

    const savedMembers = savedMembersForPropagation(
      [member],
      [
        { action: ACTION.UPDATE, member: { id: member.id, type: member.type }, changes: { spaceRole: SPACE_ROLE.IS_MEMBER } },
        { action: ACTION.UPDATE, member: { id: member.id, type: member.type }, changes: { permissions: SPACE_OPERATION.ADD } }
      ]
    )

    expect(savedMembers).toEqual([{ ...member, spaceRole: SPACE_ROLE.IS_MEMBER, permissions: SPACE_OPERATION.ADD }])
  })
})
