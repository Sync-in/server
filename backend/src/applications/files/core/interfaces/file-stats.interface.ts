import type { Stats } from 'node:fs'

export interface FileStats extends Pick<Stats, 'size' | 'mtime' | 'birthtime' | 'isDirectory'> {
  ino: string
  dev: string
}

export interface FileStatsOptions {
  followSymlinks?: boolean
}
