export const FILES_VERSIONS_DIRECTORY = '.sync-in-versions' as const
export const FILES_VERSIONS_NATIVE_DIRECTORY = 'versions' as const
export const FILES_EXTERNAL_VERSIONS_HISTORY_DIRECTORY = 'history' as const
export const FILE_VERSION_REVISION_NAME = /^\d{8}T\d{9}Z-[\da-f-]{36}$/
export const FILE_VERSION_LABEL_MAX_LENGTH = 255
export const FILE_VERSION_HISTORY_CHANGED = 'REVISION_HISTORY_CHANGED'
export const FILE_VERSION_COPY_DESTINATION_EXISTS = 'DESTINATION_EXISTS'
export const FILE_VERSION_PENDING_PREFIX = 'revision-'
export const FILE_VERSION_MOVE_DIRECTORY = 'moves'
export const FILE_VERSION_MOVE_NAME = /^[\da-f-]{36}\.json$/
export const FILE_VERSION_TEMP_MANIFEST_NAME = /^\.(?:node|revision|[\da-f-]{36})-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.json$/
export const FILE_VERSION_DETACHED_NAME = /^(\d+|purge)-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
export const FILE_VERSION_ABANDONED_GRACE_MS = 24 * 60 * 60_000
export const FILE_VERSION_INACTIVE_HISTORY_AGE_MS = 90 * 24 * 60 * 60_000

export const FILE_VERSION_CACHE_PREFIX = 'files-versions-'
export const FILE_VERSION_CACHE_TTL = 86400
