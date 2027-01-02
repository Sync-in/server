# Groups

Groups in the `users` module bring accounts together for application permissions and for access to spaces and shares.

## Group types

- Administrators create administrative groups (`GROUP_TYPE.USER`), which can carry application permissions. Regular users and administrators can
  be members.
- A new personal group (`GROUP_TYPE.PERSONAL`) starts as `PRIVATE`, and its creator becomes a `MANAGER`. Personal groups can include guests as well as
  regular users and administrators. The personal group form exposes the name and description.
- Permission groups are administrative groups with `PERMISSIONS` visibility. They grant application permissions without making their membership
  discoverable through the group. The stored visibility value remains `2`. This change requires no data migration.

## Administrative group hierarchy

The hierarchy organizes administrative groups. Membership and permissions are resolved from each user's direct group memberships. Deleting a group
reattaches its immediate children to its parent. If the deleted group was a root, its immediate children become root groups.
Personal groups are listed in a flat view. Navigation ignores any stored links between personal and administrative groups.

In **Administration → Groups → Administrative**, all three visibility levels share the same hierarchy. Each group appears under its assigned parent,
or at the root if it has none. Permission groups have a green icon, and their visibility appears in the **Type** column.

**New → New group** opens the group form. The **Type** field offers **Visible**, **Private**, and **Permissions** for both
creation and editing. A group can be assigned a parent at any of the three visibility levels, and administrators can change that parent. Changing
only the visibility preserves the stored parent and existing space and share assignments.

## Membership roles

`USER_GROUP_ROLE` values (`MEMBER` and `MANAGER`) describe membership inside a group and are independent of account roles.

Creating a personal group requires `PERSONAL_GROUPS_ADMIN`. A regular user's management rights on an existing personal group come from their
`MANAGER` membership role. Managers can edit or delete the group and manage its members. The user-facing membership operations preserve the last
manager of a personal group.

## Visibility

`GROUP_VISIBILITY` controls whether a group can be discovered. Each group has its own visibility, independent of its parent or child groups.

| Visibility    | User-facing member search |
|---------------|---------------------------|
| `VISIBLE`     | The group is discoverable even by users outside it. This is the default for administrative groups. |
| `PRIVATE`     | The group is discoverable by its direct members. This is the default for personal groups. |
| `PERMISSIONS` | The group is omitted even for its direct members. Its membership is excluded when determining who is discoverable. |

**My groups** lists administrative and personal groups in which the user is a direct member, filtered to exclude permission groups. Opening a group by
name applies the same checks and returns `404` for a permission group before loading the member list.

### Ungrouped users

`applications.users.showUngroupedUsers` defaults to `true`. In user-facing member search, it lets regular users and administrators discover accounts
without any group membership. Guests are excluded from this rule both as searchers and as results.

```yaml
applications:
  users:
    showUngroupedUsers: true
```

Setting this option to `false` disables global discovery of ungrouped users. An account that belongs only to a permission group still has a group
membership and therefore falls outside this rule.

## Permissions and resource access

For a regular user, the effective application permissions are the union of the permissions assigned directly to the account and those inherited from its
user groups. This calculation uses direct memberships and applies regardless of group visibility.

Space and share member selectors exclude permission groups. The server checks new assignments against `groupsWhitelist`, including when an
administrator saves the resource. Existing assignments to permission groups still use current group membership and resource permissions to resolve
access. People authorized to manage the space or share can still see these assignments in its member list.

### Membership removal

When a user is removed from a group or leaves a personal group, the server recalculates the user's access to spaces and shares granted through that
group. Direct grants and grants through other groups still contribute to effective access. The changes apply to resource access during existing
sessions. The WebDAV authentication cache for affected members is cleared after the removal commits.

Application permissions are recorded in the access token. A token issued before the membership change retains those permissions until it expires.
Refreshing the token or signing in again uses the current permissions.
