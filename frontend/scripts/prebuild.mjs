import { checkPdfjs } from './pdfjs.mjs'
import { copyMimesToDevCache } from './copy-mimes-dir.mjs'

console.log('build assets ...')
if (process.env.NODE_ENV === 'development') {
  await copyMimesToDevCache()
} else {
  await checkPdfjs()
}
