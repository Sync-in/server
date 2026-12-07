# File versioning

> V1 design. See the [French design](./versions_fr.md) and implementation status in the [implementation
> plan](./implementation_plan_fr.md).

The filesystem holds the complete history, including revision contents and metadata. Existing application services resolve
spaces, storage bindings and current permissions. The scheduler uses those services to find storage for retention.

V1 is the first published version of file versioning. The on-disk history format starts at version 1 without a migration from pre-release formats.

Capture covers personal and collaborative spaces, their external roots and root external shares. The API lists, downloads and restores
revisions of active regular files. Ordinary and child shares use the history of the backing file under their current permissions.

## Storage

| Storage | Versions root |
|---|---|
| Personal | `<dataPath>/users/<login>/versions` |
| Native collaborative | `<dataPath>/spaces/<alias>/versions` |
| External | `<canonicalExternalPath>/.sync-in-versions/history` |

The table shows the default native paths. The `versions` directory always uses the configured home and moves with it when it is renamed.
An external repository is identified by its physical path resolved through `realpath`. Space roots and external shares resolving to
the same path share the same history. Child shares use their source repository.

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
└── detached/
```

`active` and `trash` mirror their respective file repositories. `pending` holds staged captures. `detached` holds detached histories
and revisions awaiting deletion. A regular `node.json` identifies a file history. A tracked file can have metadata before it has any revisions.

Reuse the external root resolution and `lstat` and `realpath` checks from `.sync-in-tmp`. Validate that the reserved directory is a real
directory at the expected location, comparing resolved paths case-insensitively. Keep version paths confined to the resolved root.
Reserve `.sync-in-versions` at every depth, including when versioning is disabled. Access and traversal checks use this reserved name.
Administrators configure external roots and filesystem symlinks so private stores stay outside exposed roots. [External path
resolution](../../spaces/utils/paths.ts) · [Upload session storage](../operations/files-uploads.md#session-storage-and-publication)

## Capture and author

A revision is a complete, immutable copy of the replaced content. At each eligible overwrite, Sync-in checks capacity, then stages
`content` and `revision.json` in `pending` before changing the destination. Capture streams the file contents into a new archive. Capture and restoration use the filesystem’s normal permissions for newly created files. Once the write succeeds, Sync-in publishes the revision with a same-filesystem rename. If the write fails, Sync-in discards
the prepared capture when the destination's fingerprint is unchanged. Otherwise, it attempts to publish the revision when the file
identity permits it. The current content then has an unknown author and write time. If the destination is missing or the revision
cannot be published, the prepared copy stays in `pending`. The server returns the write error. Capture failures are logged and the upload proceeds.

A creation detected by the store before publication starts a new branch and initializes `node.json`. If **A** becomes **B** and then
**C**, the two overwrites can archive **A** and **B**. Each eligible overwrite waits for its revision to be staged. The cost depends on file size.

After a successful write, `FilesEventManager` uses `FileEvent` to mark a published revision for retention through `FilesVersions`.
After a failed write, `FilesVersions` marks retention directly if it publishes a revision and schedules a quota refresh if it publishes
or keeps a copy in `pending`.
The retention marker contains the repository identity, a relative file path and a concurrency token. The scheduler resolves native paths from
the login or alias. On external storage, the canonical root path and the relative file path identify the marker across bindings. The scheduler
checks the current external bindings before applying retention to their markers. It runs on one worker and handles markers every five minutes.
It keeps a marker for retry if an error interrupts validation or moving a selected revision to `detached/purge-<uuid>`. After the move,
it can acknowledge the marker if it still matches the one it read. The daily pass resumes deletion and also processes histories whose
markers were lost.

Capture covers multipart uploads, web and Sync upload sessions, complete WebDAV PUT requests and legacy Sync uploads without
`Content-Range`, OnlyOffice, EuroOffice and Collabora saves, copies that overwrite an existing file, and forced file creation over an
existing file through Sync. PUT requests with `Content-Range` and timestamp-only changes are outside capture.

For editor saves and in-place copies of known size, Sync-in checks free space again after staging the revision. If the incoming
content no longer fits, it discards the staged revision and proceeds with the write.

Staged upload overwrites publish the new file with an atomic rename. If the staging file and destination are on different
filesystems, publication returns `409 Conflict` and preserves the existing file. [Upload staging and publication](../operations/files-uploads.md#staging-coverage)

Each complete WebDAV PUT that overwrites an eligible file can capture a revision. WebDAV clients that need to protect an editing session
acquire an exclusive lock and serialize their writes to the destination. Sync-in checks existing locks on PUT. If two authorized PUT
requests overlap on the same destination, they may capture the same previous content and the intermediate version may be missing.
This is an accepted limitation in V1.

[Event buffer](../core/services/files-event-manager.service.ts) · [Retention scheduler](../scheduler/files-scheduler.service.ts)

- `node.json` holds the format version, the branch's `lineageId`, and the author, write time, size and `mtime` of the last tracked
  content write. The stored fingerprint uses the best available `mtime` precision.
  For a Sync `COPY` or `make` that overwrites a file, the server applies the requested `mtime` before recording its final fingerprint.
  If the timestamp update fails after the content write, the server keeps the observed fingerprint, proceeds with publication of the
  prepared revision and emits the file event before returning the error. A standalone `PROPPATCH` updates the timestamp on disk without
  writing to `node.json` or creating a revision.
- `revision.json` holds `formatVersion`, `lineageId`, `fingerprint`, `revisionId`, `capturedAt`, `writtenAt` and `author`.
  The archived size is stored in `fingerprint.size`.
  The ID is the full directory name, formed from a `YYYYMMDDTHHmmssSSSZ` UTC timestamp, a hyphen and a UUID. `writtenAt` and `author` refer
  to the archived bytes and are nullable. The author snapshot keeps `fullName`, `email` and `login` as they were at the time of writing,
  including after account renaming or deletion.
  For the first published revision of a branch only, if the content author is unknown, `author` identifies the user whose successful
  write triggered the capture. In this case, `writtenAt` remains null. For later revisions, `author` remains null when the content author is unknown.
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

V1 archives external changes only if an eligible Sync-in overwrite later replaces the remaining content. Earlier states overwritten
outside Sync-in can be lost. Before serving or restoring a revision, Sync-in checks that the archive is a regular file of the expected
size. Changes to the archived bytes that preserve its size can go undetected.

## Listing and access

A public link cannot list, open, download or restore revisions. If the link allows editing, an eligible overwrite can create a revision
according to the source's versioning settings.

Resolve the active file and source repository through the existing space guard and context, then check current permissions. Locate its
history directly by repository and relative path and validate `node.json`. An absent or empty history returns `[]`.

Read only that file's `revisions` directory. Sort the valid names by descending capture time and ID, apply the cursor, and read the
manifests for the requested page to return the size from `fingerprint.size` and the author. Pending entries are invisible. Listing
leaves the revision contents unopened.

```text
GET      /api/app/spaces/versions/*
HEAD|GET /api/app/spaces/versions/download/:revisionId/*
POST     /api/app/spaces/versions/restore/:revisionId/*
```

Listing returns `{ versions, canRestore }`. Each entry in `versions` contains `revisionId`, `capturedAt`, `writtenAt`, `author` and `size`.
`canRestore` indicates whether the caller has modification permission. The default `limit` is 25 with an allowed range of 1–100. The
exclusive `before` cursor takes the last returned `revisionId`. Listing and downloading require read permission. `GET` and `HEAD` downloads
use `SendFile` with the current name of the file. The server resolves requested revisions within the validated history and checks the manifest
and regular content before serving a download or restoration.

Restoration requires modification permission and returns `204 No Content` on success. Under the destination lock, the server checks
quota, copies the selected revision to a temporary file on the same volume and verifies the live file before replacing it with an atomic
rename. The restored file keeps its current name. When the best-effort metadata update succeeds, it records the restoring user as the
author of the new content. The selected revision remains subject to ordinary retention. The usual best-effort capture applies to the
replaced content. A local opt-out keeps the history readable and restorable and suspends the capture of new revisions. If the temporary
location and live file are on different volumes, restoration returns `409 Conflict` and preserves the live file.

Restoration uses the standard file lock for the access path. Independent bindings to the same external file can have different lock
keys, so restorations through those bindings can overlap.

## Moves and trash

A rename or move inside the same repository transfers the corresponding history branch. The store keeps the recorded size and `mtime`,
so the next capture can compare them with the current file before carrying over the author and write time. The moved histories,
including those inside a moved folder, are queued in the background for retention.
A write to the same destination can overlap the filesystem move and history transfer.

For an internal move on the same volume, Sync-in attempts to write a journal before moving the file or folder. It finishes moving
the history branch if the destination identity confirms the rename. Recovery runs on scheduler startup, before daily retention
and before mutations on affected paths. If path reuse requires detaching a branch needed for recovery, Sync-in keeps it next to
the journal in the private store. If journaling fails, the file move proceeds. An unreadable version manifest does not prevent
other histories from moving.

The journal identifies the object by its device and inode, which an atomic rename preserves. This avoids attaching history to another
file simply because it occupies the expected path. Before moving or detaching a branch, the server verifies the identity of the
history involved. When replay moves the branch successfully, the rename is enough to close the journal.

A native trash move or restoration transfers the branch between `active` and `trash`. An existing trash entry that receives a dated
name takes its own history with it. Permanent deletion and manual or automatic trash purge detach the branch for future cleanup if the
file is still absent and the branch matches its identity before deletion. After `make`, `MKDIR`, or `COPY` succeeds at a destination
that was confirmed absent, Sync-in detaches the stale branch identified before creation if it is still the same branch. For recursive
`MKDIR` and when Sync `COPY` or `MOVE` creates missing parents, Sync-in records the first missing ancestor and checks that it is the
first directory actually created before detaching its stale branch. Subsequent tracked writes start a separate history. A copy that
overwrites a file preserves the replaced content.

A move between repositories detaches the source history, including moving a file from an external root into native trash. Before detaching
an obsolete branch at either end of the move, the server checks the branch identity recorded before the move. History tracking
runs on a best-effort basis after the destination is published. Task moves and
direct moves to a free destination across a detected volume boundary distinguish publication from source cleanup, so history tracking
can proceed if the cleanup fails. Direct same-volume moves use the existing rename path. [File moves and
deletes](../core/services/files-manager.service.ts) · [Trash resolution](../../spaces/utils/paths.ts)

## Activation, quota and retention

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
lifecycle changes and retention. Global deactivation suspends capture, retention and the version APIs. Sync-in continues to move or detach
existing histories when files are moved, deleted or recreated. Re-enabling versioning resumes capture on subsequent writes. Histories
orphaned while versioning is disabled are eligible for the daily reconciliation when retention resumes.

Versions and metadata consume the ordinary quota at their full logical size. Capture checks the quota of the authorized
write context and the target volume's free space. The authorized repository ID serves quota accounting. The external version repository is
identified by its canonical path. Publication or deletion can request a quota refresh when the quota context is available. External cleanup
without that context relies on hourly quota reconciliation. `minFreeSpace: 0` disables the additional free-space reserve. [Current quota
calculation](../quota/services/files-quota-manager.service.ts)

Retention uses the revision's `capturedAt` timestamp. The default `auto` mode keeps the latest revision per five-minute interval in
the first hour, per hour up to 24 hours, per day up to 30 days, and per week thereafter. Intervals use UTC and weeks start on Monday.
`maxVersionsPerFile` caps the number of revisions after spacing, and `maxVersionAgeDays` sets their maximum age. Each limit defaults
to `0` and takes effect when set to a positive integer. The `limits` mode applies only these limits. Both modes protect the latest valid
revision of each active or trashed history.

`FilesScheduler` applies the same policy to marked histories every five minutes and discovers repositories for the daily scan
of active and trash trees. `FilesVersionStore` checks `node.json` before pruning a history. A revision selected for removal is moved
atomically to `detached/purge-<uuid>` before deletion. The daily pass can finish these deletions after an interruption, including when
the manifest has already been removed.

The daily pass scans each real version root once. It removes abandoned captures in `pending` and detached histories after a 24-hour grace
period. History branches move to `detached/<timestamp>-<uuid>`. The timestamp records detachment time in epoch milliseconds. If the
`moves` directory is inaccessible, the daily pass skips orphan detachment in that repository and continues retention for existing files
and cleanup of `pending` and `detached`. The daily pass also purges revisions after a 24-hour grace period if their manifest is missing
or invalid, or if their content is missing or does not match the manifest. Published revisions are immutable in Sync-in. The daily
pass validates their content once before selecting revisions for removal to avoid repeated disk reads. Access and I/O errors leave the
revision in place for a retry. Cleanup runs on a best-effort basis.

The daily pass removes temporary manifests left for at least 24 hours in histories, revisions and `moves`. It attempts to replay move
journals first. A branch held by an unresolved journal for at least 24 hours can move to `detached` once both endpoints can be checked
on the original filesystem and neither contains the original object. The detached branch then follows the usual purge grace period.

External retention runs only for accessible paths attached through an external share or a space root. Removing the last binding leaves
the version store on the volume and stops retention for that path. A new binding to the same canonical path reuses its existing history.
Permanently deleting a folder through a parent root also deletes any version store inside that folder, even if the folder is attached
separately as an external root.

Measure scan cost on large stores, history-listing latency on network volumes, and overwrite latency for large files.
[Retention scheduler](../scheduler/files-scheduler.service.ts)
