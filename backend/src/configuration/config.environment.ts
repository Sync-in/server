import { join } from 'node:path'
import { getDocumentTypes } from '../applications/files/core/constants/samples.js'
import type { AuthTokenAccessConfig, AuthTokenRefreshConfig } from '../authentication/auth.config.js'
import { ACCESS_KEY, CSRF_KEY, TWO_FA_VERIFY_EXPIRATION, WS_KEY } from '../authentication/constants/auth.js'
import { TOKEN_TYPE } from '../authentication/interfaces/token.interface.js'
import { ServerConfig } from './config.interfaces.js'
import { configLoader } from './config.loader.js'
import { type GlobalConfig, GlobalConfigSchema } from './config.validation.js'

export const configuration: GlobalConfig = loadConfiguration()
export const serverConfig: ServerConfig = {
  twoFaEnabled: configuration.auth.mfa.totp.enabled,
  mailServerEnabled: !!configuration.mail?.host,
  files: {
    contentIndexingEnabled: configuration.applications.files.contentIndexing.enabled,
    versionsEnabled: configuration.applications.files.versions.enabled,
    transfers: {
      maxUploadSize: configuration.applications.files.transfers.maxUploadSize,
      maxChunkSize: configuration.applications.files.transfers.maxChunkSize
    },
    editors: {
      collabora: configuration.applications.files.editors.collabora.enabled,
      drawio: configuration.applications.files.editors.drawio.enabled,
      eurooffice: configuration.applications.files.editors.eurooffice.enabled,
      onlyoffice: configuration.applications.files.editors.onlyoffice.enabled,
      photopea: configuration.applications.files.editors.photopea.enabled ? configuration.applications.files.editors.photopea.externalServer : null
    },
    sampleDocuments: getDocumentTypes(configuration.applications.files.sampleDocuments)
  }
}

export function loadConfiguration(): GlobalConfig {
  const config: GlobalConfig = configLoader()
  // LOGGER
  if (config.logger?.stdout === false) {
    config.logger.colorize = false
  }
  // AUTHENTICATION
  // CSRF & WS & 2FA settings
  config.auth.token[TOKEN_TYPE.CSRF] = { ...config.auth.token[TOKEN_TYPE.REFRESH], name: CSRF_KEY } satisfies AuthTokenRefreshConfig
  config.auth.token[TOKEN_TYPE.WS] = { ...config.auth.token[TOKEN_TYPE.REFRESH], name: WS_KEY } satisfies AuthTokenRefreshConfig
  config.auth.token[TOKEN_TYPE.ACCESS_2FA] = {
    ...config.auth.token[TOKEN_TYPE.ACCESS],
    name: ACCESS_KEY,
    expiration: TWO_FA_VERIFY_EXPIRATION
  } satisfies AuthTokenAccessConfig
  config.auth.token[TOKEN_TYPE.CSRF_2FA] = {
    ...config.auth.token[TOKEN_TYPE.CSRF],
    expiration: TWO_FA_VERIFY_EXPIRATION
  } satisfies AuthTokenAccessConfig
  // APPLICATIONS CONFIGURATION
  // SPACES & FILES
  if (!config.applications.files.dataPath) {
    throw new Error('dataPath is not defined in environment.yaml')
  }
  config.applications.files.usersPath = join(config.applications.files.dataPath, 'users')
  config.applications.files.deletedUsersPath = join(config.applications.files.dataPath, 'deleted-users')
  config.applications.files.spacesPath = join(config.applications.files.dataPath, 'spaces')
  config.applications.files.linksPath = join(config.applications.files.dataPath, 'links')

  deprecatedServerTrustProxyConfig(config)

  const result = GlobalConfigSchema.safeParse(config)
  if (!result.success) {
    const details = result.error.issues.map((issue) => {
      const path = issue.path.map(String).join('.')
      return path ? `${path}: ${issue.message}` : issue.message
    })
    throw new Error(`Invalid configuration in environment.yaml:\n- ${details.join('\n- ')}`)
  }
  return result.data
}

function deprecatedServerTrustProxyConfig(config: GlobalConfig): void {
  if (typeof config.server?.trustProxy !== 'number') {
    return
  }

  console.warn(
    '[DEPRECATED][CONFIGURATION] Numeric server.trustProxy values will be removed in the next major version. ' +
      'They now map to booleans (>= 1: true, < 1: false); use true/false or a trusted proxy IP/CIDR instead.'
  )
}
