import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function resolveRuntimeRoot(): string {
  let currentPath = dirname(fileURLToPath(import.meta.url))

  while (true) {
    if (existsSync(join(currentPath, 'main.js')) || (basename(currentPath) === 'src' && existsSync(join(currentPath, 'main.ts')))) {
      return currentPath
    }

    const parentPath = dirname(currentPath)
    if (parentPath === currentPath) {
      throw new Error('Unable to resolve the server runtime root')
    }
    currentPath = parentPath
  }
}

/**
 * Absolute root of the server runtime tree, resolved independently of `process.cwd()`.
 *
 * When running from TypeScript sources or tests, this is `backend/src`, identified by
 * `src/main.ts`. For a bundled application, it is the directory containing `main.js`
 * (`dist/server` locally, `server` in the Docker image and npm package).
 *
 * Resolution walks upward from the current module so nested entry bundles such as the
 * database scripts share the same root. Runtime assets preserve their source-relative
 * paths under this directory and can therefore be located consistently in every mode.
 */
export const RUNTIME_ROOT = resolveRuntimeRoot()
