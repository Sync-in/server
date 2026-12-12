# File versioning

The filesystem holds the complete history, including revision contents and metadata. Existing application services resolve
spaces, storage bindings and current permissions. The scheduler uses those services to find storage for retention.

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

The server resolves the active file and source repository through the space guard and context, then checks current permissions.
It locates the history by repository and relative path and validates `node.json`. It reads only the file's `revisions` directory,
applies the cursor and sorts the remaining candidate names by descending capture time and ID. The page reads the author and
`fingerprint.size` from candidate manifests and checks the archived content type and size without opening it. It skips pending
captures and invalid revisions. The [daily pass](#daily-cleanup-and-recovery) handles invalid revisions.

`GET` and `HEAD` downloads use `SendFile` with the current name of the file. The server resolves requested revisions within the
validated history and checks the manifest and regular content before serving a download or restoration.

### Previewing revisions

The Versions sidebar lists revisions for a single active file and opens supported formats in a read-only viewer. The viewer shows a
Versions button when the version APIs are enabled and the file has an accessible revision. A local opt-out leaves existing revisions
available. The button opens the same history panel inside the viewer. Selecting a row switches between the current file and its
revisions. The menu on each revision offers download, naming, restoration and deletion according to the current access permissions.
Deleting the displayed revision returns the viewer to the current file. To restore a revision as a copy, use the Versions sidebar
in the file browser.

Office previews require a compatible configured editor. OnlyOffice, EuroOffice and Collabora use read-only sessions for revisions and
for the current file reopened from the history panel. The text and Markdown editors show the Versions button in edit mode. Opening a
revision releases the editing lock and switches to read-only mode. Pending changes must be saved before switching versions.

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

The server validates the revision and atomically moves its directory to `detached/purge-<uuid>` under the history lock shared with
naming and pruning. The API returns `204 No Content` on success. If the revision is missing, it returns `404 Not Found` and the
interface refreshes the list. If the history lock is busy, it returns `409 Conflict`. The interface reports the temporary lock and
leaves the confirmation open so the user can retry.
Once the archive is removed from disk, the server queues a quota refresh when the quota context is available. If disk cleanup fails,
the daily pass retries it.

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
[track history](#moves-and-trash) continue to move or detach existing branches. Re-enabling versioning resumes capture on subsequent
writes. Histories orphaned while versioning is disabled are eligible for the daily reconciliation when retention resumes.

### Quota and free space

Versions and metadata consume the ordinary quota at their full logical size when the quota scan includes the store. Capture checks
the quota of the authorized write context and the version store volume's free space. The authorized repository ID serves quota
accounting. The external version repository is identified by its canonical path. Publication or deletion can request a quota refresh
when the quota context is available. External cleanup without that context relies on hourly quota reconciliation.
`minFreeSpace: 0` disables the additional free-space reserve.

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

After a successful write, `FilesEventManager` uses `FileEvent` to mark a published revision for retention through `FilesVersions`.
After a failed write, `FilesVersions` marks retention directly if it publishes a revision and schedules a quota refresh if it publishes
or keeps a copy in `pending`.
The retention marker queues work and contains the repository identity, a relative file path and a concurrency token. The history
lock is acquired separately when pruning runs. The scheduler resolves native paths from the login or alias. On external storage,
the canonical root path and the relative file path identify the marker across bindings. The scheduler checks the current external
bindings before applying retention to their markers. It runs on one worker and handles markers every five minutes.
It keeps a marker for retry if an error interrupts validation or moving a selected revision to `detached/purge-<uuid>`. After the move,
it can acknowledge the marker if it still matches the one it read. The daily pass resumes deletion and also processes histories whose
markers were lost.

`FilesVersionStore` checks `node.json` before pruning a history. It moves each selected revision atomically to
`detached/purge-<uuid>` before deletion. The daily pass can finish these deletions after an interruption, including when the
manifest has already been removed.

Naming, manual deletion and pruning share a five-minute cache lock per history. Pruning releases it after moving the selected revisions to
`detached`, before deleting them. If the lock expires before a selected revision is moved, a concurrent request can name that
revision successfully and the ongoing purge can still remove it based on its earlier selection. This race is an accepted
limitation. The lock expires automatically so an interrupted worker cannot leave the history locked indefinitely.

### Daily cleanup and recovery

The scheduler discovers repositories and scans the active and trash trees in each real version root once per day. It removes abandoned
captures in `pending` and detached obsolete histories after a 24-hour grace period. Obsolete branches move to `detached/<timestamp>-<uuid>`.
The timestamp records detachment time in epoch milliseconds. The daily scan removes empty mirror folders from the bottom up
when the corresponding source folders still exist.

The daily pass can detach a metadata-only branch when `node.json` was last modified at least 90 days ago and its `revisions`
directory is absent or empty. It checks the branch identity before moving it to `detached/purge-<uuid>` and attempts cleanup immediately.
This leaves the current file in place. The next tracked write starts a new branch. If it captures a revision, the
[first-revision attribution rule](#metadata) applies.

Both empty-folder cleanup and metadata-only branch cleanup use filesystem checks and can overlap with publication. In a rare overlap,
cleanup can remove the publication path before a revision is published. The [usual publication failure rules](#staging-and-publication)
apply.

If the `moves` directory is inaccessible, the daily pass skips orphan detachment in that repository and continues retention for existing
files and cleanup of `pending` and `detached`. For histories with a valid `node.json`, the daily pass checks revision directories
whose names match the revision ID format. After a 24-hour grace period, it purges a candidate if its manifest is missing or invalid,
or if its content is missing, has the wrong type or has a different size from the manifest. Published revision content is immutable in
Sync-in. The daily pass validates each candidate's content at most once before selecting revisions for removal. Access and I/O errors
leave the revision in place for a retry.

The daily pass removes temporary manifests left for at least 24 hours in histories, revisions and `moves`. It attempts to replay move
journals first. A branch held by an unresolved journal for at least 24 hours can move to `detached` once both endpoints can be checked
on the original filesystem and neither contains the original object. The detached branch then follows the usual purge grace period.

### Retention on external repositories

External retention runs only for accessible paths attached through an external share or a space root. Removing the last binding leaves
the version store on the volume and stops retention for that path. A new binding to the same canonical path reuses its existing history.
Permanently deleting a folder through a parent root also deletes any version store inside that folder, even if the folder is attached
separately as an external root.

### Performance checks

Measure scan cost on large stores, history-listing latency on network volumes, and overwrite latency for large files.

## Storage

| Storage | Versions root |
|---|---|
| Personal | `<dataPath>/users/<login>/versions` |
| Native collaborative | `<dataPath>/spaces/<alias>/versions` |
| External | `<canonicalExternalPath>/.sync-in-versions/history` |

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

`active` and `trash` mirror their respective file repositories. `pending` holds staged captures. `moves` holds move journals and any
history branches set aside for recovery. `detached` holds detached histories and revisions awaiting deletion. A regular `node.json`
identifies a file history. A tracked file can have metadata before it has any revisions.

### Relocating the version store

Administrators can place the store elsewhere and create a symbolic link at the versions root shown in the table. Sync-in follows the
link to the target directory. Administrators are responsible for the target, its permissions, and keeping it outside exposed roots.

Quota calculation scans directories without following these links. If the target is outside the scanned directories, the relocated
revisions do not count toward the quota.

On external volumes, Sync-in reserves `.sync-in-versions` at every depth, including when versioning is disabled.

## Capture and author

### Covered writes

Capture covers multipart uploads, web and Sync upload sessions, complete WebDAV PUT requests and legacy Sync uploads without
`Content-Range`, OnlyOffice, EuroOffice and Collabora saves, copies that overwrite an existing file, and forced file creation over an
existing file through Sync. PUT requests with `Content-Range` and timestamp-only changes are outside capture.

### Staging and publication

A revision is a complete, immutable copy of the replaced content. At each eligible overwrite, Sync-in checks capacity, then stages
`content` and `revision.json` in `pending` before changing the destination. Capture streams the file contents into a new archive. Capture and restoration use the filesystem’s normal permissions for newly created files. Once the write succeeds, Sync-in publishes the revision with a same-filesystem rename. If the write fails, Sync-in discards
the prepared capture when the destination's fingerprint is unchanged. Otherwise, it attempts to publish the revision when the file
identity permits it. The current content then has an unknown author and write time. If the destination is missing or the revision
cannot be published, the prepared copy stays in `pending`. The server returns the write error. Capture failures are logged and the upload proceeds.

Replacing the live file and publishing its revision are separate steps. If the server stops between them, the replacement can remain
in place while the prepared revision stays in `pending`. The daily cleanup can delete that capture after the grace period. If revision
publication fails after a successful write, Sync-in logs the failure and attempts to discard the prepared capture. The replaced
content can then remain unavailable in the history after a successful overwrite or restore.

A tracked upload to a new file path starts a new branch and initializes `node.json` when capture is enabled. A Sync `make` or `COPY`
to a free path only detaches a stale branch, if one exists. Those creations leave the initial author's metadata unrecorded.
If **A** becomes **B** and then **C**, the two overwrites can archive **A** and **B**. Each eligible overwrite waits for its revision
to be staged. The cost depends on file size.

For editor saves and in-place copies of known size, Sync-in checks free space on the version store volume again after staging
the revision. If the available space there is smaller than the incoming content, it discards the staged revision and proceeds with
the write. A relocated store can put this check on a different volume from the live file.

Staged upload overwrites publish the new file with an atomic rename. If the staging file and destination are on different
filesystems, publication returns `409 Conflict` and preserves the existing file. [Upload staging and publication](../operations/files-uploads.md#staging-coverage)

### Concurrent writes

Revision capture is best effort when authorized overwrites of the same file proceed concurrently. More than one write may capture
the same previous content, so an intermediate state can be missing from the history regardless of the retention mode.

Each complete WebDAV PUT that overwrites an eligible file can capture a revision. WebDAV clients that need to protect an editing session
acquire an exclusive lock and serialize their writes to the destination. Sync-in checks existing locks on PUT.

### Metadata

- `node.json` holds the format version, the branch's `lineageId`, and the author, write time, size and `mtime` of the last tracked
  content write. The stored fingerprint uses the best available `mtime` precision.
  For a Sync `COPY` or `make` that overwrites a file, the server applies the requested `mtime` before recording its final fingerprint.
  If the timestamp update fails after the content write, the server keeps the observed fingerprint, proceeds with publication of the
  prepared revision and emits the file event before returning the error. A standalone `PROPPATCH` updates the timestamp on disk without
  writing to `node.json` or creating a revision.
- `revision.json` holds `formatVersion`, `lineageId`, `fingerprint`, `revisionId`, `capturedAt`, `writtenAt`, `author` and
  optional `name`.
  The archived size is stored in `fingerprint.size`.
  The ID is the full directory name, formed from a `YYYYMMDDTHHmmssSSSZ` UTC timestamp, a hyphen and a UUID. `writtenAt` and `author` refer
  to the archived bytes and are nullable. The author snapshot keeps `fullName`, `email` and `login` as they were at the time of writing,
  including after account renaming or deletion.
  If the content author is unknown and the branch has no existing revision directory with a valid ID, Sync-in attempts to attribute
  the revision to the user whose successful write triggered the capture. In this case, `writtenAt` remains null.
- If Alice writes **B** and Bob replaces it with **C**, the revision of **B** records Alice if its size and `mtime` still match.

### External changes

The repository and relative path select the history branch. Copying the files and their histories together with the same layout
preserves the association across filesystems. During capture, the store compares `dev`, `ino`, size and `mtime` before and after the
copy and discards the capture if they change. These checks use `stat` metadata without computing a checksum. The store uses the saved
size and `mtime` for attribution. If either differs, the revision still belongs to the branch and its write time is unknown. Its author is
unknown unless the first-revision exception applies.

If an external tool replaces **A** with **B**, no revision is created at that point. If Sync-in then replaces **B** with **C**, it can
archive **B** in the history already present at that path. This also applies when an external tool puts an unrelated regular file at the same path.
During the daily scan of accessible repositories, Sync-in detaches a file history if the corresponding path has disappeared or no longer
holds a regular file. Reconciliation checks only the path and file type.

Earlier states overwritten outside Sync-in can be lost. Before serving or restoring a revision, Sync-in checks that the archive is
a regular file of the expected size. Changes to the archived bytes that preserve its size can go undetected.

## Moves and trash

| Operation | History |
|---|---|
| Rename or move within the same repository | Transfer the corresponding history branch. |
| Native trash move or restoration | Transfer the branch between `active` and `trash`. An existing trash entry that receives a dated name takes its own history with it. |
| Move between repositories, including from an external root into native trash | Detach the source history. |
| Permanent deletion or manual or automatic trash purge | Detach the branch for cleanup if the file is still absent and the branch matches its identity before deletion. |
| Successful `make`, `MKDIR` or `COPY` at a destination confirmed absent | Detach the stale branch identified before creation if it is still the same branch. Subsequent tracked writes start a separate history. |
| Recursive `MKDIR` or creation of missing parents by Sync `COPY` or `MOVE` | Record the first missing ancestor. Detach its stale branch if that ancestor is the first directory actually created. |
| Copy that overwrites a file | Preserve the replaced content in the destination history. |

URL imports, archive creation in a space and archive extraction leave existing history branches at their destination paths in place.
If a result recreates a regular file at a path with a stale history, that history can become visible again.

### Move journal and recovery

When a file or folder with a history branch moves within the same repository and volume, Sync-in attempts to write a journal first.
Journal replay finishes moving the branch if the destination identity confirms the rename. Recovery runs on scheduler startup,
before daily retention and before history-tracked mutations on affected paths. If path reuse requires detaching a branch needed for recovery, Sync-in
keeps it next to the journal in the private store. If journaling fails, the file move proceeds. An unreadable version manifest does
not prevent other histories from moving.

The journal identifies the object by its device and inode, which an atomic rename preserves. Replay uses that identity to distinguish
the original object from a replacement at the expected path. It verifies the history branch identity before moving or detaching it.
When replay moves the branch successfully, the rename is enough to close the journal.

### History tracking after publication

A successful rename or move inside the same repository triggers an immediate attempt to transfer the corresponding history branch.
The transfer checks the identity of the source branch and, when there is a journal, of any conflicting branch already at the
destination. The live destination identity check applies during journal replay. A concurrent write can replace the live file between
the filesystem move and the immediate history transfer.

The store keeps the recorded size and `mtime`, so the next capture can compare them with the current file before carrying over the
author and write time. When versioning is globally enabled, the immediate transfer queues the moved histories in the background,
including those inside a moved folder. Histories transferred by journal replay are eligible for the daily pass.

A move between repositories detaches the source history, including moving a file from an external root into native trash. Before detaching
an obsolete branch at either end of the move, the server checks the branch identity recorded before the move. The server updates the
history after publishing the destination and logs any errors from that update. Task moves and
direct moves to a free destination across a detected volume boundary distinguish publication from source cleanup, so history tracking
can proceed if the cleanup fails. Direct same-volume moves use the existing rename path.
