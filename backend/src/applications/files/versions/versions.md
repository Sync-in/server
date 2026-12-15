# File versioning

The filesystem holds the complete history, including revision contents and metadata. Access follows the permissions of the
file's current space or share.

Capture covers personal and collaborative spaces, their external roots and root external shares. The API lists, downloads, restores,
names and deletes revisions of active regular files. Ordinary and child shares use the history of the backing file under their current
permissions.

## Listing and access

### Permissions and routes

Listing, opening, downloading, restoring, naming and deleting revisions require access outside a public link. An eligible overwrite through
an editable public link can create a revision according to the source's versioning settings.

```text
GET      /api/app/spaces/versions/*
HEAD|GET /api/app/spaces/versions/download/:revisionId/*
POST     /api/app/spaces/versions/restore/:revisionId/*
POST     /api/app/spaces/versions/restore-copy/:revisionId/*
PATCH    /api/app/spaces/versions/name/:revisionId/*
DELETE   /api/app/spaces/versions/delete/:revisionId/*
DELETE   /api/app/spaces/versions/delete-all/:expectedRevisionId/*
```

### Listing and downloading

Listing and downloading require read permission. Listing returns `{ versions, canRestore, canRestoreCopy, canDelete }` with an empty `versions`
array if the history is absent or empty. Each revision has `revisionId`, `capturedAt`, `writtenAt`, `author`, `size`, and `name` if it
has one. The `canRestore` field indicates whether the caller has modification permission. The `canRestoreCopy` field indicates
whether the caller can add a file to the parent directory through the current access path. The `canDelete` field indicates whether
the caller can [delete revisions](#deleting-revisions).

| Parameter | Value |
|---|---|
| `limit` | Page size from 1 to 100. The default is 25. |
| `before` | Exclusive cursor. For the next page, pass the last returned `revisionId`. |

Sync-in uses the repository and relative path to find the file's history. Listing returns valid published revisions in descending
capture time and ID order. The listing skips individual revisions when access is denied. The [daily pass](#daily-cleanup-and-recovery) handles
invalid revisions and leaves entries affected by access or I/O errors in place. `GET` and `HEAD` downloads use the current name of the file.

### Previewing revisions

The Versions sidebar lists revisions for a single active file and opens supported formats in a read-only viewer. The viewer shows a
Versions button when the version APIs are enabled and the file has an accessible revision. A local opt-out leaves existing revisions
available. The button opens the same history panel inside the viewer. Selecting a row switches between the current file and its
revisions. The menu on each revision offers download, naming, restoration and deletion according to the current access permissions.
Deleting the displayed revision returns the viewer to the current file. To restore a revision as a copy, use the Versions sidebar
in the file browser.

Office previews require a compatible configured editor. OnlyOffice, EuroOffice and Collabora open revisions in read-only sessions.
An existing editing session stays open with its unsaved changes while the revision is displayed. Selecting **Current version**
returns to that session or opens the current file in edit mode when permissions and locks allow it.

The text and Markdown editors show the Versions button in edit mode. Pending changes must be saved before switching versions.
Opening a revision releases the editing lock and switches to read-only mode.

### Naming revisions

Naming or renaming a revision requires modification permission. A body such as `{ "name": "Approved budget" }` updates its
`revision.json` manifest. The server trims leading and trailing whitespace and accepts names from 1 to 255 characters after trimming.
Passing `{ "name": null }` removes the name and queues retention. Naming remains available when the storage quota is exceeded.
The API returns `204 No Content` on success and `409 Conflict` if another operation holds the history lock.

### Deleting revisions

Deleting a revision requires read permission and the role for the source repository reached through the current access path.
Ordinary and child shares follow their source.

| Source | Who can delete revisions |
|---|---|
| Personal storage | The storage owner |
| Collaborative space, including its external roots | A manager of that space |
| Root external share, including access through a child share | A global administrator |

Global administrators accessing a personal or collaborative source follow the same ownership and manager requirements. Independent
bindings can grant different deletion permissions to the same external history. Removing a revision removes it for every binding to that
history.

Manual deletion can remove any listed revision, including a named revision or the last revision in the history. The current file
remains available. A local opt-out leaves deletion available to callers with the required permissions.

The server removes the revision from the visible history before deleting it from disk. The API returns `204 No Content` on success,
`404 Not Found` if the revision is missing, or `409 Conflict` if the history lock is busy. The interface refreshes the list when the
revision is missing and leaves the confirmation open when the lock is busy. Once disk cleanup succeeds, Sync-in queues a quota
refresh when the quota context is available. The daily pass retries failed cleanup.

Deleting the last revision leaves `node.json` in place. Until [daily cleanup](#daily-cleanup-and-recovery) detaches the history,
a later overwrite can use the tracked author and write time if the archived content's fingerprint still matches.

The trash button in the Versions panel deletes all revisions of the selected file, including named revisions. The confirmation
identifies the file and explains that its current contents are kept. This action uses the same permissions as single-revision deletion
and leaves `node.json` in place.

When the confirmation opens, the panel saves the ID of the newest revision it displays. Under the history lock, the server verifies
that this revision still belongs to the file before detaching any revision. A stale ID returns `409 Conflict` with code
`REVISION_HISTORY_CHANGED`.
The same code applies if the history changes during deletion. Revisions already detached remain removed. The panel closes the
confirmation and refreshes the list so a new purge requires a new confirmation.

The server selects all revision directories, independently of pagination, and detaches each one. The ID in the request only verifies
the history. A revision published after the selection may remain. The API returns `204 No Content` on success and `409 Conflict`
while the history lock is busy. In the latter case, the panel leaves the confirmation open so the user can retry.
The panel refreshes the list after deletion.

### Restoration

Restoration requires modification permission and returns `204 No Content` on success. It returns `423 Locked` if it cannot acquire
the destination lock. The selected revision's full size must fit within the remaining quota. If it exceeds that quota, the server
returns `507 Insufficient Storage`. The server stages the revision in a temporary file, verifies the live file, then replaces it
with an atomic rename. The restored file keeps its current name. When the metadata update succeeds, it records the restoring user as
the author of the new content. The selected revision remains subject to ordinary retention. The replaced content follows the
[usual capture rules](#capture-and-author).
A local opt-out keeps the history readable and restorable and suspends the capture of new revisions. If the temporary location and live
file are on different volumes, restoration returns `409 Conflict` and preserves the live file.

Restoration uses the standard file lock for the access path. Independent bindings to the same external file can have different lock
keys, so restorations through those bindings can overlap.

### Restoring as a copy

The Restore dialog offers to replace the current file or restore a revision as a new file in the same directory. The copy requires
permission to add files to that directory. A share or space root that exposes only one file does not grant access to its parent.
The suggested name uses the revision's `writtenAt` timestamp, or `capturedAt` when the write date is unavailable. The date and time
are formatted in the browser's local time and inserted before the extension. The name remains editable.

`POST /api/app/spaces/versions/restore-copy/:revisionId/*` takes a body such as `{ "name": "Budget (2026-12-11 14-32-05).xlsx" }` and
returns `201 Created` with `{ path }`, where `path` is the new file's path through the current access. The server checks the
destination quota, stages the revision, and publishes the copy with an exclusive hard link. The temporary directory and the destination
must be on the same filesystem, with hard link support. An existing entry or space root alias returns `409 Conflict`.
The current file and its history remain available.
The copy is a new file with its own tracking metadata when capture is enabled.

## Activation, quota and retention

### Global and local activation

Global configuration under `applications.files.versions` defaults to enabled.

```yaml
applications:
  files:
    versions:
      enabled: true
      minFreeSpace: 1073741824
      retention:
        mode: auto
        maxVersionsPerFile: 0
        maxVersionAgeDays: 0
```

MariaDB stores the local `versionsEnabled` flag on users, spaces and root external shares. The server resolves it with permissions and passes it through `SpaceEnv`. The local default is `true`.

The interface offers a switch for personal storage,
each collaborative space, and each root external share. A space's switch covers its native storage and all of its external roots.
Ordinary and child shares inherit their source's setting. Independent bindings to the same canonical folder still share its history,
while each write follows the setting of the space or root external share used to access it.

An explicit global `false` takes precedence.

A local opt-out stops new captures and leaves existing history accessible. Tracked files keep updating their metadata and continue to follow
lifecycle changes and retention. Global deactivation suspends capture, retention and the version APIs. The operations that
[track history](#moves-and-trash) continue to move or detach existing branches. The daily cleanup still removes abandoned staging
and orphaned branches. Re-enabling versioning resumes capture on subsequent writes.

### Quota and free space

Versions and metadata consume the ordinary quota at their full logical size when the quota scan includes the store. Capture checks
the quota of the authorized write context and the version store volume's free space. The authorized repository ID serves quota
accounting. The external version repository is identified by its canonical path. Publication or deletion can request a quota refresh
when the quota context is available. External cleanup without that context relies on hourly quota reconciliation.
`minFreeSpace: 0` disables the additional free-space reserve.
The MOVE quota check covers the live file or directory. A transfer of history between stores requests a refresh of the affected quotas when known.

### Retention policy

Retention uses the revision's `capturedAt` timestamp. In the default `auto` mode, spacing keeps the latest unnamed revision in
each UTC interval. Any named revisions in that interval are kept alongside it.

| Age since capture | Interval |
|---|---|
| Less than one hour | 5 minutes |
| One hour to less than 24 hours | 1 hour |
| 24 hours to less than 30 days | 1 day |
| 30 days or more | 1 week, starting on Monday |

`maxVersionsPerFile` caps the number of unnamed revisions after spacing. `maxVersionAgeDays` sets their maximum age. Both default to
`0` and take effect when set to a positive integer. The `limits` mode applies only these limits.

Both modes protect valid named revisions and the latest valid revision in each active or trashed history. Named revisions still count
toward the storage quota.

### Retention runs

Sync-in queues affected histories for retention when an overwrite leaves a revision, including after a failed write that retains
the archive. The scheduled job processes these histories every five minutes. The daily pass also covers histories whose markers
were lost and finishes interrupted deletions.

Naming, manual deletion and retention share a lock per history. Retention moves selected revisions to `detached/` before
releasing the lock and deleting them. If the lock expires during selection or detachment, a revision named in the meantime
can still be removed by that run.

### Daily cleanup and recovery

The daily pass runs at 03:00 for each accessible version store. It replays move journals first, then cleans up the store.

- Abandoned staging, temporary manifests and empty file histories left by interrupted writes are eligible for cleanup after 24 hours.
  The scan also removes empty mirror folders.
- Obsolete histories move to `detached/` and are eligible for deletion 24 hours after detachment. The daily pass also resumes deletions
  already marked for immediate purge.
- When versioning is enabled, the pass applies retention and removes invalid revisions after 24 hours. It removes revisions with
  missing or invalid manifests, missing archive content, or archive content of the wrong type or size. Access and I/O errors leave
  the revision in place for a retry.
- With versioning enabled, a branch containing only metadata can be removed after 90 days without a `node.json` update. The current
  file remains available and the next tracked write starts a new branch.

An unresolved move journal can expire after 24 hours, once the paths can be checked on the original filesystem and replay is no
longer possible or needed. The grace period uses the newer timestamp when the journal has a held branch. Only the obsolete branch,
if present, moves to `detached/`. A journal with invalid contents is eligible for removal after 24 hours. Once its journal is gone,
a held branch is cleaned up after its own grace period. Access and I/O errors keep the journal in place. If `moves/` is inaccessible,
the pass leaves orphan histories attached and continues cleaning `pending/` and `detached/`. Maintenance works on the version store.

### Maintenance on external repositories

External maintenance runs on accessible paths attached through an external share or a space root. Removing the last binding leaves
the version store on the volume and stops maintenance for that path. A new binding to the same canonical path reuses its existing history.
Permanently deleting a folder through a parent root also deletes any version store inside that folder, even if the folder is attached
separately as an external root.

## Storage

| Storage | Versions root |
|---|---|
| Personal | `<dataPath>/users/<login>/versions` |
| Native collaborative | `<dataPath>/spaces/<alias>/versions` |
| External | `<canonicalExternalPath>/.sync-in-versions` |

The table shows the default native paths. The `versions` directory always uses the configured home and moves with it when it is renamed.
An external repository is identified by its physical path resolved through `realpath`. Space roots and external shares resolving to
the same path share the same history. Child shares use their source repository.

### Repository layout

The on-disk history format is identified by `formatVersion: 1`.

All roots use the same sparse layout, based on the file path relative to the resolved source repository.

```text
<versions-root>/
├── active/
│   └── Documents/
│       └── budget.xlsx/
│           ├── node.json
│           └── revisions/
│               └── <UTC-date>-<uuid>/
│                   ├── content
│                   └── revision.json
├── trash/  (native repositories)
├── pending/
├── moves/
└── detached/
```

| Directory | Purpose |
|---|---|
| `active/` | Mirrors the live repository. Each tracked file has a history directory at the same relative path. |
| `revisions/` | Holds the published revisions of one file. Each revision has its content and metadata. |
| `trash/` | Mirrors the native trash so histories follow their files into and out of the trash. |
| `pending/` | Holds captures and history branches while they are being prepared for publication or transfer. |
| `moves/` | Holds journals for moves within a repository and branches set aside to finish those moves during recovery. |
| `detached/` | Holds revisions or branches removed from the visible history and awaiting deletion. |

The `node.json` file identifies a tracked file history. It can exist before the first revision is captured.

### Relocating the version store

Administrators can place the store elsewhere and create a symbolic link at the versions root shown in the table. Sync-in follows the
link to the target directory. Administrators are responsible for the target, its permissions, and keeping it outside exposed roots.

Quota calculation scans directories without following these links. If the target is outside the scanned directories, the relocated
revisions do not count toward the quota.

On external volumes, Sync-in reserves `.sync-in-versions` at every depth, including when versioning is disabled.

## Capture and author

### Covered writes

Capture covers multipart uploads, web and Sync upload sessions, complete WebDAV PUT requests and direct Sync PUT requests without
`Content-Range`, OnlyOffice, EuroOffice and Collabora saves, copies that overwrite an existing file, and forced file creation over an
existing file through Sync. PUT requests with `Content-Range` and timestamp-only changes are outside capture.

### Staging and publication

A revision is a complete, immutable copy of the replaced content. For an eligible overwrite, Sync-in checks capacity, then stages
`content` and `revision.json` in `pending` and publishes them with a same-filesystem rename before changing the destination.
When the file has no history yet, Sync-in publishes its initial `node.json` and the revision together. Staging streams the file
contents into a new archive. Capture and restoration use the filesystem's normal permissions for newly created files. After confirming
the replacement, Sync-in records the new file's metadata in `node.json`.

If the server stops after publishing the revision, the previous content is already in the history. An interruption before the
replacement can leave a revision identical to the current file. If Sync-in catches a write error and confirms that the destination
is unchanged, it attempts to remove the unnamed revision created by that attempt. Otherwise it keeps the revision, and any tracked
partial write has an unknown author and write time. Sync-in logs capture failures and allows the file write to proceed.

A tracked upload to a new file path starts a new branch and initializes `node.json` when capture is enabled. A Sync `make` or `COPY`
to a free path only detaches a stale branch, if one exists. Those creations leave the initial author's metadata unrecorded.
If **A** becomes **B** and then **C**, the two overwrites can archive **A** and **B**. The cost of staging a revision before an
eligible overwrite depends on the file size.

For editor saves and in-place copies of known size, Sync-in checks free space on the version store volume again after staging
the revision. If the available space there is smaller than the incoming content, it discards the staged revision and proceeds with
the write. A relocated store can put this check on a different volume from the live file.

Staged upload overwrites publish the new file with an atomic rename. If the staging file and destination are on different
filesystems, publication returns `409 Conflict` and preserves the existing file. A Sync `PUT` session applies the requested `mtime`
to the staged file before renaming it. [Upload staging and publication](../operations/files-uploads.md#staging-coverage)

### Concurrent writes

If two authorized overwrites of the same file run concurrently, both can archive the same previous content. An intermediate state
can then be missing from the history, regardless of the retention policy.

Each complete WebDAV PUT that overwrites an eligible file can capture a revision. WebDAV clients that need to protect an editing session
acquire an exclusive lock and serialize their writes to the destination. Sync-in checks existing locks on PUT.

### Metadata

- `node.json` holds the format version, the branch's `lineageId`, and the author, write time, size and `mtime` of the last tracked
  content write. The stored fingerprint uses the best available `mtime` precision.
  For a Sync `COPY` or `make` that overwrites a file, the server applies the requested `mtime` before recording its final fingerprint.
  If the timestamp update fails after the content write, the server records the observed fingerprint and emits the file event before
  returning the error. A standalone `PROPPATCH` updates the timestamp on disk without writing to `node.json` or creating a revision.
- `revision.json` holds `formatVersion`, `lineageId`, `fingerprint`, `revisionId`, `capturedAt`, `writtenAt`, `author` and
  optional `name`.
  The archived size is stored in `fingerprint.size`.
  The ID is the full directory name, formed from a `YYYYMMDDTHHmmssSSSZ` UTC timestamp, a hyphen and a UUID. `writtenAt` and `author` refer
  to the archived bytes and are nullable. The author snapshot keeps `fullName`, `email` and `login` as they were at the time of writing,
  including after account renaming or deletion.
  If the content author is unknown and the branch has no existing revision directory with a valid ID,
  Sync-in attempts to attribute the revision to the user whose successful write triggered the capture. In this case, `writtenAt`
  remains null.
- If Alice writes **B** and Bob replaces it with **C**, the revision of **B** records Alice if its size and `mtime` still match.

### External changes

The repository and relative path select the history branch. Copying the files and their histories together with the same layout
preserves the association across filesystems. The store compares the observed `dev`, `ino`, size and `mtime` with the open file
before copying, then checks the source path again after the copy. A mismatch discards the capture. These checks use `stat` metadata
without computing a checksum. The store uses the saved size and `mtime` for attribution. If either differs, the revision still belongs
to the branch and its write time is unknown. Its author is unknown unless the first-revision exception applies.

An overwrite outside Sync-in creates no revision. If an external tool replaces **A** with **B**, an eligible Sync-in overwrite of
**B** with **C** can archive **B** in the history branch at the same path.
During the daily scan of accessible repositories, Sync-in detaches a file history if the corresponding path has disappeared or no longer
holds a regular file. This also applies to files renamed or deleted outside Sync-in.

Before serving or restoring a revision, Sync-in checks that the archive is
a regular file of the expected size. Changes to the archived bytes that preserve its size can go undetected.

## Moves and trash

| Operation | History |
|---|---|
| Rename or move within the same repository | Transfer the corresponding history branch. |
| Native trash move or restoration | Transfer the branch between `active` and `trash`. An existing trash entry that receives a dated name takes its own history with it. |
| Move between repositories | Stage the history branch and check the destination before attaching it. Reading the moved versions uses the destination's permissions. |
| Move that replaces an existing destination | The incoming file takes its history with it. The replaced file's history follows its file into the trash or is detached on permanent deletion. |
| Permanent deletion or manual or automatic trash purge | Detach the branch for cleanup if the file is still absent and the branch matches its identity before deletion. |
| Successful `make`, `MKDIR`, `COPY`, URL import, archive creation in a space or extraction at a new destination | Detach the stale branch identified before creation if it is still the same branch. Subsequent tracked writes start a separate history. |
| Recursive `MKDIR` or creation of missing parents by an upload, Sync `COPY` or `MOVE` | Record the first missing ancestor. Detach its stale branch if that ancestor is the first directory actually created. |
| Copy that overwrites a file | Preserve the replaced content in the destination history. |

### Move journal and recovery

For moves within the same repository and volume, Sync-in attempts to create a journal before moving the file. The journal stores
paths relative to that repository and the filesystem identities needed to verify the transfer. When a journal exists, both the move
and recovery check that the destination still contains the original file or folder before attaching its history. Recovery runs at
startup, during the daily pass and before changes to affected paths. If journaling fails, the file move can still proceed.
If a journaled move falls back to copying, the new inode can prevent the history transfer. The journal follows the usual cleanup rules.

### Transferring history branches

When a move succeeds, Sync-in attempts to attach the history at the new path. When versioning is enabled, transferred histories
with a `revisions/` directory are queued for retention. Between repositories, Sync-in stages the branch and checks the destination
before attaching it.
It renames the branch when possible and prepares a complete copy when the stores are on different filesystems.

If the file move fails, Sync-in attempts to restore the branch when the original file and history slot are unchanged. An interruption
can leave the branch in `pending/` for the daily pass to clean up. A task move or a direct cross-volume move to a free path can
still transfer its history if source cleanup fails after publication.
