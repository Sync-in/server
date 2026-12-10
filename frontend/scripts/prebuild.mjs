import { checkPdfjs } from './pdfjs.mjs'
import { copyMimesToDevCache } from './copy-mimes-dir.mjs'

console.log('build assets ...')
if (process.env.NODE_ENV === 'development') {
  await copyMimesToDevCache()
} else if (process.env.BUILD_SKIP_PDFJS !== '1') {
  await checkPdfjs()
}
