import { API_FILES_OPERATION_THUMBNAIL } from '@sync-in-server/backend/src/applications/files/core/constants/routes'
import { encodeUrl } from '@sync-in-server/backend/src/common/shared'
import { getRenderedAttributes, mergeAttributes } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { linkRequestUrl } from '../../../../../auth/utils/link-session'
import type { FileModel } from '../../../models/file.model'
import type { MarkdownImageOptions } from '../interfaces/markdown.interface'
import { renderMarkdownDestination, resolveMarkdownRelativeUrl } from './markdown.utils'

const MARKDOWN_IMAGE_THUMBNAIL_SIZE = 1024

export const MarkdownImage = Image.extend<MarkdownImageOptions>({
  addOptions() {
    return { ...this.parent?.(), resolveSource: (source: string) => source }
  },

  renderMarkdown(node) {
    const src = node.attrs?.src ?? ''
    const alt = node.attrs?.alt ?? ''
    const title = node.attrs?.title ?? ''
    // TipTap does not escape image labels, so preserve Markdown delimiters.
    const escapedAlt = alt.replace(/[\\[\]]/g, '\\$&')
    return `![${escapedAlt}](${renderMarkdownDestination(src, title)})`
  },

  addNodeView() {
    if (typeof document === 'undefined') return null

    return ({ node, HTMLAttributes, editor }) => {
      const image = document.createElement('img')
      let previousAttributes: Record<string, unknown> = {}
      let previousResolvedSource: string | null = null
      const updateImage = (attributes: Record<string, unknown>) => {
        const nextAttributes = mergeAttributes(this.options.HTMLAttributes, attributes)

        for (const name of Object.keys(previousAttributes)) {
          if (!(name in nextAttributes)) image.removeAttribute(name)
        }
        for (const [name, value] of Object.entries(nextAttributes)) {
          if (name === 'src' || previousAttributes[name] === value) continue
          if (value == null) {
            image.removeAttribute(name)
          } else {
            image.setAttribute(name, String(value))
          }
        }

        // Only the live node view resolves paths. HTML clipboard and Markdown serialization retain the source.
        const source = typeof nextAttributes.src === 'string' ? this.options.resolveSource(nextAttributes.src) : null
        if (source !== previousResolvedSource) {
          if (source) {
            image.setAttribute('src', source)
          } else {
            image.removeAttribute('src')
          }
          previousResolvedSource = source
        }
        previousAttributes = nextAttributes
      }
      updateImage(HTMLAttributes)
      const extensionAttributes = editor.extensionManager.attributes.filter((attribute) => attribute.type === node.type.name)

      return {
        dom: image,
        update: (updatedNode) => {
          if (updatedNode.type !== node.type) return false
          updateImage(getRenderedAttributes(updatedNode, extensionAttributes))
          return true
        }
      }
    }
  }
})

export function isAllowedAbsoluteImageSource(source: string): boolean {
  return parseAllowedAbsoluteImageSource(source) !== null
}

function parseAllowedAbsoluteImageSource(source: string): URL | null {
  if (source !== source.trim()) return null

  try {
    const imageUrl = source.startsWith('/') ? new URL(source, window.location.href) : new URL(source)
    if (source.slice(0, 11).toLowerCase() === 'data:image/') return imageUrl
    return (imageUrl.protocol === 'http:' || imageUrl.protocol === 'https:') && imageUrl.origin === window.location.origin ? imageUrl : null
  } catch {
    return null
  }
}

export function resolveMarkdownImageSource(file: FileModel, source: string): string | null {
  const url = parseAllowedAbsoluteImageSource(source)
  if (!url) {
    const imageUrl = resolveMarkdownRelativeImageUrl(file, source)
    return imageUrl ? linkRequestUrl(`${imageUrl.pathname}?size=${MARKDOWN_IMAGE_THUMBNAIL_SIZE}`, file.linkUuid) : null
  }
  if (!file.linkUuid || url.protocol === 'data:') return source

  try {
    decodeURI(url.pathname)
  } catch {
    return null
  }
  return linkRequestUrl(source, file.linkUuid)
}

export function resolveMarkdownRelativeImageUrl(file: FileModel, reference: string): URL | null {
  if (file.isRoot) return null
  return resolveMarkdownRelativeUrl(file.thumbnailUrl, `${API_FILES_OPERATION_THUMBNAIL}/${encodeUrl(file.basePath)}/`, reference)
}
