import type { i18nLocale } from '../../../common/i18n.js'
import { configuration } from '../../../configuration/config.environment.js'
import { NOTIFICATION_APP } from '../constants/notifications.js'
import { commentMail } from './models.js'
import { mailAuthor, mailEventOnElement, mailItalicContent } from './templates.js'

describe('mail templates escaping', () => {
  const language: i18nLocale = 'fr'
  const payload = `<img src=x onerror="alert('xss')">`
  const escapedPayload = '&lt;img src=x onerror=&quot;alert(&apos;xss&apos;)&quot;&gt;'
  const escapedUrlPayload = '%3Cimg%20src%3Dx%20onerror%3D%22alert(&apos;xss&apos;)%22%3E'

  it('escapes author display name and avatar source', () => {
    const html = mailAuthor({
      fullName: payload,
      avatarBase64: `data:image/svg+xml,"${payload}"`
    } as any)

    expect(html).toContain(`<b>${escapedPayload}</b>`)
    expect(html).toContain('src="data:image/svg+xml,&quot;&lt;img src=x onerror=&quot;alert(&apos;xss&apos;)&quot;&gt;&quot;"')
    expect(html).not.toContain('<img src=x onerror=')
  })

  it('escapes event element and italic content', () => {
    expect(mailEventOnElement(payload, payload)).toContain(`${escapedPayload}:&nbsp;<b>${escapedPayload}</b>`)
    expect(mailItalicContent(payload)).toBe(`<p><i>${escapedPayload}</i></p>`)
  })

  it('escapes comment mail content and builds links from the configured URL', () => {
    const options = {
      content: payload,
      currentUrl: 'https://attacker.example',
      author: { fullName: payload, avatarBase64: 'avatar', login: 'attacker' } as any
    }
    const [, html] = commentMail(language, {
      app: NOTIFICATION_APP.COMMENTS,
      event: payload,
      element: `file ${payload}.txt`,
      url: `space/${payload}`,
      options
    })

    expect(html).toContain(escapedPayload)
    expect(html).toContain(`<a href="${configuration.server.publicUrl}/#/`)
    expect(html).toContain(`space/${escapedUrlPayload}`)
    expect(html).toContain(`select=file%20${escapedUrlPayload}.txt`)
    expect(html).not.toContain('https://attacker.example')
    expect(html).not.toContain('<img src=x onerror=')
  })

  it('links to a directly shared commented file by its root alias', () => {
    const [, html] = commentMail(language, {
      app: NOTIFICATION_APP.COMMENTS,
      event: 'Comment',
      element: 'shared-file',
      url: 'shares',
      options: { author: { login: 'author', fullName: 'Author' } as any, content: 'Comment' }
    })

    expect(html).toContain('/shares?selectRoot=shared-file')
  })
})
