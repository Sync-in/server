import { unicodeCaselessIdentity } from '@sync-in-server/backend/src/common/shared'
import type { FileUpload } from '../interfaces/file-upload.interface'
import { uniqueNameFromCollection } from '../../../common/utils/functions'

export function getUploadRelativePath(file: FileUpload): string {
  // `relativePath` is set after a rename, while `webkitRelativePath` comes from a directory selection.
  return (file.relativePath || file.webkitRelativePath || file.name).replace(/^\/+/, '').normalize()
}

export function getUploadTopLevelName(file: FileUpload): string {
  return getUploadRelativePath(file).split('/')[0]
}

export function renameConflictingUploads(files: FileUpload[], destinationNames: string[]): FileUpload[] {
  const existingNames = new Set(destinationNames.map((name) => unicodeCaselessIdentity(name)))
  // Reserve incoming roots too, so a generated name cannot collide with another selected upload.
  const reservedFiles = [...destinationNames, ...files.map((file) => getUploadTopLevelName(file))].map((name) => ({ name }))
  const renamedTopLevelNames = new Map<string | FileUpload, string>()

  return files.map((file) => {
    const pathSegments = getUploadRelativePath(file).split('/')
    const topLevelName = pathSegments[0]
    if (!existingNames.has(unicodeCaselessIdentity(topLevelName))) return file

    // Files from one directory share its exact root key; standalone files remain distinct entries.
    const source = pathSegments.length > 1 ? topLevelName : file
    let renamedTopLevelName = renamedTopLevelNames.get(source)
    if (!renamedTopLevelName) {
      renamedTopLevelName = uniqueNameFromCollection(topLevelName, 'name', reservedFiles, {
        isDirectory: pathSegments.length > 1,
        incrementExistingSuffix: true
      })
      renamedTopLevelNames.set(source, renamedTopLevelName)
      reservedFiles.push({ name: renamedTopLevelName })
    }

    const renamedFile = new File([file], pathSegments.length > 1 ? file.name : renamedTopLevelName, {
      lastModified: file.lastModified,
      type: file.type
    }) as FileUpload
    if (pathSegments.length > 1) renamedFile.relativePath = [renamedTopLevelName, ...pathSegments.slice(1)].join('/')
    return renamedFile
  })
}
