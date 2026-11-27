import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const srcDir = path.join(__dirname, '..', 'src', 'assets', 'mimes')

async function copyMimes(destDir, clean = false) {
  try {
    if (clean) {
      await fs.rm(destDir, { recursive: true, force: true })
    }
    // Materialize MIME symlinks so every build contains standalone icon files
    await fs.cp(srcDir, destDir, {
      recursive: true,
      dereference: true
    })
    console.log(`mimes directory copied successfully to ${destDir}`)
  } catch (err) {
    console.error('Error while copying mimes:', err)
    process.exit(1)
  }
}

export async function copyMimesToDist() {
  await copyMimes(path.join(__dirname, '..', '..', 'dist', 'static', 'assets', 'mimes'))
}

export async function copyMimesToDevCache() {
  await copyMimes(path.join(__dirname, '..', '.angular', 'mimes'), true)
}
