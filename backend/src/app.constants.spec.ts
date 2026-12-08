import { CONTENT_SECURITY_POLICY } from './app.constants.js'

describe('content security policy', () => {
  it('allows only the configured Photopea server as an additional frame source', () => {
    const policy = CONTENT_SECURITY_POLICY(null, null, null, 'https://photopea.example.test')

    expect(policy.directives.frameSrc).toContain('https://photopea.example.test')
    expect(policy.directives.frameSrc).not.toContain('https://unconfigured.example.test')
  })
})
