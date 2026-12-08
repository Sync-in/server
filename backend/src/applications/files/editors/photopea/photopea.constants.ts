export const PHOTOPEA_PROJECT_EXTENSIONS: ReadonlySet<string> = new Set(['ai', 'cdr', 'eps', 'ps', 'psb', 'psd', 'pxd', 'sketch', 'xcf', 'xd'])

export const PHOTOPEA_FORMAT_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
  ['bmp', 'bmp'],
  ['dds', 'dds'],
  ['gif', 'gif'],
  ['ico', 'ico'],
  ['jpeg', 'jpg'],
  ['jpg', 'jpg'],
  ['pdf', 'pdf'],
  ['psd', 'psd'],
  ['png', 'png'],
  ['svg', 'svg'],
  ['tif', 'tiff'],
  ['tiff', 'tiff'],
  ['webp', 'webp']
])

export const PHOTOPEA_OPENABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...PHOTOPEA_PROJECT_EXTENSIONS,
  ...PHOTOPEA_FORMAT_BY_EXTENSION.keys(),
  'arw',
  'cr2',
  'cr3',
  'dng',
  'jp2',
  'jpx',
  'nef',
  'orf',
  'raf',
  'rw2',
  'tga'
])
