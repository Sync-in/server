export enum GROUP_TYPE {
  USER,
  PERSONAL
}

export enum GROUP_VISIBILITY {
  VISIBLE, // default
  PRIVATE, // non-member users cannot see this group (default for personal group type)
  PERMISSIONS = 2 // administration only, grants application permissions without exposing membership
}
