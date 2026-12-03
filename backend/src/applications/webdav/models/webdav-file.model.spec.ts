import { getMimeType } from '../../files/core/utils/files.js'
import { WebDAVFile } from './webdav-file.model.js'

const fileWithName = (name: string) =>
  new WebDAVFile({ id: 1, name, isDir: false, size: 0, ctime: 0, mtime: 0, mime: getMimeType(name, false) }, '/webdav/personal')

describe(WebDAVFile.name, () => {
  it('reports the MIME type of a file whose subtype contains hyphens', () => {
    expect(fileWithName('report.docx').getcontenttype).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(fileWithName('script.py').getcontenttype).toBe('text/x-python')
  })

  it('reports simple MIME types unchanged', () => {
    expect(fileWithName('notes.txt').getcontenttype).toBe('text/plain')
    expect(fileWithName('photo.png').getcontenttype).toBe('image/png')
  })
})
