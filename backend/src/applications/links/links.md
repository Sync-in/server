# Links

The `links` module exposes files, directories, shares, and collaborative spaces to external recipients through a unique public URL. A link is not a
direct permission bypass: it creates a dedicated `LINK` pseudo-user whose membership and permissions are resolved by the regular space, share, and
file services.

Link creation and administration are handled by the `shares` module because links are represented as members of a share or space. The `links`
module owns public-link validation, authentication, session issuance, direct file downloads, access counting, and public metadata resolution.

## Identity and persistence model

Every link consists of three related records:

```text
users (role = LINK)
  └── links (uuid and access settings)
        └── spaces_members or shares_members (target and permissions)
```

| Record           | Responsibility                                                                                        |
|------------------|-------------------------------------------------------------------------------------------------------|
| `users`          | Dedicated `LINK` identity, password hash, language, active state, access history, and login attempts. |
| `links`          | Public UUID, recipient metadata, authentication requirement, access counter, limit, and expiration.   |
| `spaces_members` | Membership and permissions for a link targeting an entire collaborative space.                        |
| `shares_members` | Membership and permissions for a link targeting a file, directory, or existing share.                 |

Each link has its own pseudo-user and membership. A `LINK` user cannot use the normal login flow and is excluded from user searches. Once a link
session has been issued, the pseudo-user accesses the target through the same authenticated file and space APIs as other identities, restricted by
its membership permissions.

The `links` table stores the following settings:

| Field         | Meaning                                                                                                       |
|---------------|---------------------------------------------------------------------------------------------------------------|
| `uuid`        | Unique 32-character base64url identifier used in the public URL and compared exactly, including case.          |
| `userId`      | Dedicated `LINK` pseudo-user associated with the link.                                                        |
| `name`        | Recipient or display name.                                                                                    |
| `email`       | Optional recipient address used for notification.                                                             |
| `requireAuth` | Requires the link password before a session is issued.                                                        |
| `nbAccess`    | Number of accesses consumed, including for unlimited links.                                                   |
| `limitAccess` | Maximum number of accesses that may be consumed; `0` means unlimited.                                         |
| `expiresAt`   | Optional date that bounds public-link entry points and newly issued sessions; `null` means no link boundary. |
| `createdAt`   | Link creation timestamp.                                                                                      |

The active state and password belong to the pseudo-user rather than to the `links` row. Disabling a link sets that user's `isActive` state to
`false`. Re-enabling it also resets its password-attempt counter.

## Link types and permissions

| Type              | Membership       | Exposed target                            | Direct download endpoint |
|-------------------|------------------|-------------------------------------------|--------------------------|
| `LINK_TYPE.SPACE` | `spaces_members` | Entire collaborative space                | Rejected                 |
| `LINK_TYPE.SHARE` | `shares_members` | Shared file, directory, or existing share | File only                |

The membership row is the permission boundary. A link can only browse, view, edit, add, delete, or download content when the target's normal
permission resolution allows that operation. Share-link permissions submitted through the management API are intersected with the permissions the
manager is allowed to delegate.

File links can be downloaded from the public endpoint or opened through the authenticated file interface. Directory and space links must first
obtain a link session and are then browsed through their normal repositories. Collaborative editors also operate through that authenticated session;
opening or saving a document does not consume another link access.

## Creation and management

The management flow is implemented by `SharesManager` and the authenticated `/api/app/shares/links` routes:

1. Generate a candidate UUID with `GET /api/app/shares/links/uuid`.
2. Reserve that UUID for the requesting user in cache for 15 minutes.
3. Submit the link with the parent share or space configuration.
4. Create a dedicated `LINK` pseudo-user with the appropriate `SHARES` or `SPACES` application permission.
5. Insert the `links` row and its `shares_members` or `spaces_members` relationship.
6. Send a recipient notification when an email address was provided.

Creation accepts only a UUID currently reserved for that user. The database unique index remains the final uniqueness constraint. If password
protection is not configured, the pseudo-user still receives an internal random password that is not exposed or used by the public flow.

Link settings can update recipient metadata, language, active state, password, permissions, access limit, expiration, and the linked share's name or
description where applicable. Changing a limit does not reset `nbAccess`.

Removing an individual link first removes its lazy `links/<link-user-id>/` home and then deletes the pseudo-user. Foreign-key cascades remove the
associated link and membership rows. If filesystem cleanup fails, the database record is preserved so deletion can be retried.

Deleting a share revokes the links attached to it and its descendants. Cleanup of the link homes can finish separately. Permanently deleting a space
also removes its links.

## Public request flow

Public routes use optional authentication. An explicit `linkContext` must equal the route's public UUID and select a valid cookie for that link.
Public `GET` and `HEAD` requests can also resume a valid session using the UUID in the route. Without a usable session, the public flow checks the link
and can establish a session or make an anonymous direct download when the link allows it.

| Route                                | Purpose                                                             | Consumes an access                |
|--------------------------------------|---------------------------------------------------------------------|-----------------------------------|
| `GET /api/app/link/validation/:uuid` | Validate the link and return the public target metadata.            | No                                |
| `GET /api/app/link/access/:uuid`     | Issue a link session or return the already authenticated link user. | Only for a new session            |
| `GET /api/app/link/download/:uuid`   | Download the file referenced by a file link.                        | Only without an existing session  |
| `POST /api/app/link/auth/:uuid`      | Validate the link password and issue a link session.                | Only for a new session            |
| `POST /api/app/link/logout/:uuid`    | Clear the cookie for the selected link session.                    | No                                |

Validation returns the linked space or share metadata only when every check succeeds. It includes the owner's display name and optional avatar but
removes the owner's login. File and directory metadata includes the enabled collaborative-editor providers required by the public page.

Public validation, access, download, and authentication apply these controls:

1. The UUID must resolve to a link and pseudo-user.
2. The pseudo-user must be active.
3. A new access must remain below `limitAccess` when the limit is non-zero.
4. The configured `expiresAt` date must not have been reached.
5. A protected link requires the matching link session, except while the authentication endpoint verifies its password.

The authentication endpoint uses the shared password-attempt protections. Failed passwords update the link user's access history and attempt counter.
Successful authentication resets that state. The authentication endpoint allows six requests per minute. Validation, access, and download each allow
30 requests per minute.

## Access counting

`limitAccess` counts newly granted access contexts rather than every operation performed through a link. The expected behavior is:

| Action                                                          | Counter increment |
|-----------------------------------------------------------------|-------------------|
| Validate a link                                                 | No                |
| Create a session for an unprotected link                        | Yes               |
| Authenticate successfully with a protected link                 | Yes               |
| Fail link password authentication                               | No                |
| Reopen the public page with the same link session               | No                |
| Download a file directly without a link session                 | Yes               |
| Download a file through an existing link session                | No                |
| Browse, view, edit, or save content through an existing session | No                |
| Resume an existing link session                                 | No                |

The limit is enforced by a single conditional database update:

```sql
UPDATE links
SET nbAccess = nbAccess + 1
WHERE uuid = ?
  AND (limitAccess = 0 OR nbAccess < limitAccess)
  AND (expiresAt IS NULL OR expiresAt > CURRENT_TIMESTAMP);
```

The request proceeds only when one row is updated. This makes the expiration check, limit decision, and counter increment atomic: concurrent requests
cannot both consume the same remaining slot, and an expired link cannot consume an access. The operation is awaited before cookies or a file response
are returned, and database errors fail closed.

Unlimited links still increment `nbAccess` for reporting. A direct download consumes its slot before the file checks and stream are completed, so a
later download failure can consume an access. This ordering deliberately prevents a response from being granted when access consumption fails.

Reaching the limit prevents new sessions and direct downloads without a session. It does not revoke a link session that has already consumed an
access. Concurrent initial requests that arrive before the browser receives its cookie can each consume an access within the configured limit. Their
responses use the same cookie name.

## Session and expiration behavior

Each public link has one `HttpOnly` cookie named `sync-in-link-<uuid>` containing a signed JWT. The access or authentication response returns the UUID
as `linkContext`, a signed CSRF value, and `expiresAt` in Unix seconds. Standard application requests carry `linkContext` in the query to select that
cookie. Unsafe requests send the link's signed CSRF value in the `sync-in-csrf` header. WebSocket connections use the same context in their handshake
query.

The JWT expires at the earlier of the configured refresh lifetime and the link's expiration at issuance. Requests using the link check the current link,
pseudo-user, and membership. Disabling the pseudo-user, removing the link's membership, or shortening the expiration takes effect on subsequent
requests. Extending the link does not extend the JWT. Reaching `limitAccess` still allows an existing session to resume until its expiration.

The account and distinct links each keep their own cookies. Tabs in the same browser that open the same link share its session and CSRF value. A new
tab can resume the session from the cookie on the public page and keeps the existing expiration and access count. `POST /api/app/link/logout/:uuid`
verifies the cookie, the link UUID, and its CSRF header. It clears the shared link cookie and returns `204 No Content`, even when the link was disabled
or the database is unavailable. Subsequent authenticated HTTP requests for this link in those tabs require a new session. The account login, refresh,
and bearer-token endpoints do not issue tokens for link sessions.

The web app selects one link session per document and stores the selection in tab storage. Reloading an authenticated route resumes that session.
Opening a different share in the same tab loads its public page in a new document before authenticating it.

## Error and rate-limit responses

Public validation reports one of the link error states used by the web client:

| Error          | Meaning                                                                   |
|----------------|---------------------------------------------------------------------------|
| `not found`    | The UUID has no associated link.                                          |
| `disabled`     | The link pseudo-user is inactive.                                         |
| `exceeded`     | The access limit has been reached or the conditional consumption failed.  |
| `expired`      | The configured expiration date has been reached.                          |
| `unauthorized` | The link requires password authentication and no matching session exists. |

Validation returns the state in its response body so the frontend can select the appropriate public page. Access, download, and authentication
raise HTTP errors. Rate-limit violations return HTTP 429 independently of link validation and access counting.
