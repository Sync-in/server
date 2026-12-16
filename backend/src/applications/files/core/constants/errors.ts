export const FILE_ERROR = {
  DOWNLOAD_PRIVATE_IP: 'Access to internal IP addresses is forbidden',
  DOWNLOAD_INVALID_CONTENT_LENGTH: 'Missing or invalid "content-length" header',
  DOWNLOAD_MAX_REDIRECTS_EXCEEDED: 'Maximum redirects exceeded',
  DOWNLOAD_MISSING_REDIRECT_LOCATION: 'Missing redirect location',
  DOWNLOAD_UNSAFE_REDIRECT_LOCATION: 'Unsafe redirect location',
  MAX_FILE_SIZE_EXCEEDED: 'File size limit exceeded',
  MAX_MULTIPART_PARTS_EXCEEDED: 'Multipart parts limit exceeded',
  NO_FILE_PROVIDED: 'No file provided',
  STORAGE_QUOTA_EXCEEDED: 'Storage quota exceeded'
} as const

// EPERM: some filesystems refuse FICLONE in restricted environments (e.g. ZFS inside an unprivileged LXC container) instead of reporting EOPNOTSUPP.
export const REFLINK_UNAVAILABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'EAGAIN',
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'ENOTTY',
  'EOPNOTSUPP',
  'EPERM',
  'EXDEV'
])
