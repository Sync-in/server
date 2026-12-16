import { toErrorMessage } from '../../../common/errors.js'
import { HttpService } from '@nestjs/axios'
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import { AxiosResponse } from 'axios'
import { FastifyReply } from 'fastify'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { AuthManager } from '../../../authentication/auth.service.js'
import { AUTH_SCOPE } from '../../../authentication/constants/scope.js'
import { FastifyAuthenticatedRequest } from '../../../authentication/interfaces/auth-request.interface.js'
import { AuthProvider } from '../../../authentication/providers/auth-providers.models.js'
import { AuthProvider2FA } from '../../../authentication/providers/two-fa/auth-provider-two-fa.service.js'
import { convertHumanTimeToSeconds } from '../../../common/functions.js'
import { currentTimeStamp, RELEASES_URL } from '../../../common/shared.js'
import { STATIC_PATH } from '../../../configuration/config.constants.js'
import { configuration, serverConfig } from '../../../configuration/config.environment.js'
import { CacheDecorator } from '../../../infrastructure/cache/cache.decorator.js'
import { HTTP_METHOD } from '../../applications.constants.js'
import { isPathExists } from '../../files/core/utils/files.js'
import { USER_PERMISSION } from '../../users/constants/user.js'
import { UserModel } from '../../users/models/user.model.js'
import { UsersManager } from '../../users/services/users-manager.service.js'
import { CLIENT_AUTH_TYPE, CLIENT_TOKEN_EXPIRATION_TIME, CLIENT_TOKEN_EXPIRED_ERROR, CLIENT_TOKEN_RENEW_TIME } from '../constants/auth.js'
import { APP_STORE_DIRNAME, APP_STORE_MANIFEST_FILE, APP_STORE_REPOSITORY } from '../constants/store.js'
import { SYNC_CLIENT_TYPE } from '../constants/sync.js'
import type { SyncClientAuthDto } from '../dtos/sync-client-auth.dto.js'
import type { SyncClientAuthRegistrationDto, SyncClientRegistrationDto } from '../dtos/sync-client-registration.dto.js'
import { AppStoreManifest } from '../interfaces/store-manifest.interface.js'
import { SyncClientAuthCookie, SyncClientAuthRegistration, SyncClientAuthToken } from '../interfaces/sync-client-auth.interface.js'
import { SyncClientPaths } from '../interfaces/sync-client-paths.interface.js'
import { SyncClientInfo } from '../interfaces/sync-client.interface.js'
import type { SyncClient } from '../schemas/sync-client.interface.js'
import { SyncQueries } from './sync-queries.service.js'

@Injectable()
export class SyncClientsManager {
  private readonly logger = new Logger(SyncClientsManager.name)

  constructor(
    private readonly http: HttpService,
    private readonly authManager: AuthManager,
    private readonly authProvider: AuthProvider,
    private readonly authProvider2FA: AuthProvider2FA,
    private readonly usersManager: UsersManager,
    private readonly syncQueries: SyncQueries
  ) {}

  async register(clientRegistrationDto: SyncClientRegistrationDto, ip: string): Promise<SyncClientAuthRegistration> {
    const user = await this.authProvider.validateUser(clientRegistrationDto.login, clientRegistrationDto.password, ip, AUTH_SCOPE.CLIENT)
    if (!user) {
      this.logger.warn({ tag: this.register.name, msg: `auth failed for user *${clientRegistrationDto.login}*` })
      throw new HttpException('Wrong login or password', HttpStatus.UNAUTHORIZED)
    }
    if (!user.havePermission(USER_PERMISSION.DESKTOP_APP)) {
      this.logger.warn({
        tag: this.register.name,
        msg: `user *${user.login}* (${user.id}) does not have permission : ${USER_PERMISSION.DESKTOP_APP}`
      })
      throw new HttpException('Desktop app permission required', HttpStatus.FORBIDDEN)
    }
    if (configuration.auth.mfa.totp.enabled && user.twoFaEnabled) {
      // Checking TOTP code and recovery code
      if (!clientRegistrationDto.code) {
        this.logger.warn({ tag: this.register.name, msg: `missing two-fa code for user *${user.login}* (${user.id})` })
        throw new HttpException('Missing TWO-FA code', HttpStatus.UNAUTHORIZED)
      }
      const authCode = await this.authProvider2FA.validateTwoFactorCode(user.id, clientRegistrationDto.code, user.secrets!.twoFaSecret!)
      if (!authCode.success) {
        this.logger.warn({ tag: this.register.name, msg: `two-fa code for *${user.login}* (${user.id}) - ${authCode.message}` })
        const authRCode = await this.authProvider2FA.validateRecoveryCode(user.id, clientRegistrationDto.code, user.secrets!.recoveryCodes!)
        if (!authRCode.success) {
          this.logger.warn({ tag: this.register.name, msg: `two-fa recovery code for *${user.login}* (${user.id}) - ${authRCode.message}` })
          await this.usersManager.updateAccesses(user, ip, false)
          throw new HttpException(authCode.message, HttpStatus.UNAUTHORIZED)
        }
      }
    }
    return this.getOrCreateClient(user, clientRegistrationDto.clientId, clientRegistrationDto.info, ip)
  }

  async registerWithAuth(
    clientAuthenticatedRegistrationDto: SyncClientAuthRegistrationDto,
    req: FastifyAuthenticatedRequest
  ): Promise<SyncClientAuthRegistration> {
    const clientId = clientAuthenticatedRegistrationDto.clientId || crypto.randomUUID()
    return this.getOrCreateClient(req.user, clientId, clientAuthenticatedRegistrationDto.info, req.ip)
  }

  async unregister(user: UserModel): Promise<void> {
    try {
      await this.syncQueries.deleteClient(user.id, user.clientId!)
    } catch (e) {
      this.logger.error({ tag: this.unregister.name, msg: toErrorMessage(e) })
      throw new HttpException('Error during the removing of client registration', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  async authenticate(
    authType: CLIENT_AUTH_TYPE,
    syncClientAuthDto: SyncClientAuthDto,
    ip: string,
    res: FastifyReply
  ): Promise<SyncClientAuthToken | SyncClientAuthCookie> {
    const client = await this.syncQueries.getClient(syncClientAuthDto.clientId, undefined, syncClientAuthDto.token)
    if (!client) {
      throw new HttpException('Client is unknown', HttpStatus.FORBIDDEN)
    }
    if (!client.enabled) {
      throw new HttpException('Client is disabled', HttpStatus.FORBIDDEN)
    }
    if (currentTimeStamp() >= client.tokenExpiration) {
      throw new HttpException(CLIENT_TOKEN_EXPIRED_ERROR, HttpStatus.FORBIDDEN)
    }
    this.syncQueries
      .updateClientInfo(client, client.info, ip)
      .catch((e: Error) => this.logger.error({ tag: this.authenticate.name, msg: toErrorMessage(e) }))
    const user = await this.usersManager.fromUserId(client.ownerId)
    if (!user) {
      throw new HttpException('User does not exist', HttpStatus.FORBIDDEN)
    }
    if (!user.isActive) {
      throw new HttpException('Account suspended or not authorized', HttpStatus.FORBIDDEN)
    }
    if (!user.havePermission(USER_PERMISSION.DESKTOP_APP)) {
      this.logger.warn({ tag: this.authenticate.name, msg: `does not have permission : ${USER_PERMISSION.DESKTOP_APP}` })
      throw new HttpException('Missing permission', HttpStatus.FORBIDDEN)
    }
    // set clientId
    user.clientId = client.id
    // update accesses
    this.usersManager.updateAccesses(user, ip, true).catch((e: Error) => this.logger.error({ tag: this.authenticate.name, msg: toErrorMessage(e) }))
    let r!: SyncClientAuthToken | SyncClientAuthCookie
    if (authType === CLIENT_AUTH_TYPE.COOKIE) {
      // used by the desktop app to perform the login setup using cookies
      r = await this.authManager.setCookies(user, res)
    } else if (authType === CLIENT_AUTH_TYPE.TOKEN) {
      // used by the cli app and the sync core
      r = {
        ...(await this.authManager.getTokens(user)),
        capabilities: {
          transfers: serverConfig.files.transfers
        },
        server: serverConfig
      }
    }
    // check if the client token must be updated
    r.client_token_update = await this.renewTokenAndExpiration(client, user)
    return r
  }

  getClients(user: UserModel): Promise<SyncClientPaths[]> {
    return this.syncQueries.getClients(user)
  }

  async renewTokenAndExpiration(client: SyncClient, owner: UserModel): Promise<string | undefined> {
    if (currentTimeStamp() + convertHumanTimeToSeconds(CLIENT_TOKEN_RENEW_TIME) < client.tokenExpiration) {
      // client token expiration is not close enough
      return undefined
    }
    const token = crypto.randomUUID()
    const expiration = currentTimeStamp() + convertHumanTimeToSeconds(CLIENT_TOKEN_EXPIRATION_TIME)
    this.logger.log({ tag: this.renewTokenAndExpiration.name, msg: `renew token for user *${owner.login}* and client *${client.id}*` })
    try {
      await this.syncQueries.renewClientTokenAndExpiration(client.id, token, expiration)
    } catch (e) {
      this.logger.error({
        tag: this.renewTokenAndExpiration.name,
        msg: `unable to renew token for user *${owner.login}* and client *${client.id}* : ${toErrorMessage(e)}`
      })
      throw new HttpException('Unable to update client token', HttpStatus.BAD_REQUEST)
    }
    return token
  }

  async deleteClient(user: UserModel, clientId: string): Promise<void> {
    try {
      await this.syncQueries.deleteClient(user.id, clientId)
    } catch (e) {
      this.logger.error({ tag: this.deleteClient.name, msg: toErrorMessage(e) })
      throw new HttpException('Unable to delete client', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }

  @CacheDecorator(3600)
  async checkAppStore(): Promise<AppStoreManifest | null> {
    let manifest: AppStoreManifest | null = null
    if (configuration.applications.appStore.repository === APP_STORE_REPOSITORY.PUBLIC) {
      const url = `${RELEASES_URL}/${APP_STORE_MANIFEST_FILE}`
      try {
        const res: AxiosResponse = await this.http.axiosRef({
          method: HTTP_METHOD.GET,
          url: url
        })
        manifest = res.data as AppStoreManifest
        manifest.repository = APP_STORE_REPOSITORY.PUBLIC
      } catch (e) {
        this.logger.warn({ tag: this.checkAppStore.name, msg: `unable to retrieve ${url} : ${toErrorMessage(e)}` })
      }
    } else {
      const latestFile = path.join(STATIC_PATH, APP_STORE_DIRNAME, APP_STORE_MANIFEST_FILE)
      if (!(await isPathExists(latestFile))) {
        this.logger.warn({ tag: this.checkAppStore.name, msg: `${latestFile} does not exist` })
      } else {
        try {
          manifest = JSON.parse(await fs.readFile(latestFile, 'utf8')) as AppStoreManifest
          manifest.repository = APP_STORE_REPOSITORY.LOCAL
          // rewrite urls to local repository
          for (const [os, packages] of Object.entries(manifest.platform)) {
            for (const p of packages) {
              if (p.package.toLowerCase().startsWith(SYNC_CLIENT_TYPE.DESKTOP)) {
                p.url = `${APP_STORE_DIRNAME}/${SYNC_CLIENT_TYPE.DESKTOP}/${os}/${p.package}`
              } else {
                p.url = `${APP_STORE_DIRNAME}/${SYNC_CLIENT_TYPE.CLI}/${p.package}`
              }
            }
          }
        } catch (e) {
          this.logger.error({ tag: this.checkAppStore.name, msg: `${latestFile} : ${toErrorMessage(e)}` })
        }
      }
    }
    return manifest
  }

  private async getOrCreateClient(user: UserModel, clientId: string, clientInfo: SyncClientInfo, ip: string): Promise<SyncClientAuthRegistration> {
    try {
      const token = await this.syncQueries.getOrCreateClient(user.id, clientId, clientInfo, ip)
      this.logger.log({ tag: this.getOrCreateClient.name, msg: `client *${clientInfo.type}* was registered for user *${user.login}* (${user.id})` })
      return { clientId: clientId, clientToken: token } satisfies SyncClientAuthRegistration
    } catch (e) {
      this.logger.error({ tag: this.getOrCreateClient.name, msg: toErrorMessage(e) })
      throw new HttpException('Error during the client registration', HttpStatus.INTERNAL_SERVER_ERROR)
    }
  }
}
