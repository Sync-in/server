import { createMock, DeepMocked } from '@golevelup/ts-vitest'
import { ExecutionContext } from '@nestjs/common'
import { JwtModule, JwtService } from '@nestjs/jwt'
import { Test, TestingModule } from '@nestjs/testing'
import { PinoLogger } from 'nestjs-pino'
import type { JwtPayload } from '../../../../authentication/interfaces/jwt-payload.interface.js'
import { TOKEN_TYPE } from '../../../../authentication/interfaces/token.interface.js'
import { configuration } from '../../../../configuration/config.environment.js'
import { X_OFFICE_TOKEN_QUERY_PARAM_NAME } from './x-office.constants.js'
import { XOfficeGuard } from './x-office.guard.js'
import { API_X_OFFICE_CALLBACK } from './x-office.routes.js'
import { XOfficeStrategy } from './x-office.strategy.js'

describe(XOfficeGuard.name, () => {
  let jwtService: JwtService
  let filesXOfficeGuard: XOfficeGuard
  let context: DeepMocked<ExecutionContext>
  let xOfficeToken: string
  let temporaryTwoFaToken: string

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [JwtModule.register({ global: true })],
      providers: [
        XOfficeGuard,
        XOfficeStrategy,
        {
          provide: PinoLogger,
          useValue: {
            assign: () => undefined
          }
        }
      ]
    }).compile()

    jwtService = module.get<JwtService>(JwtService)
    filesXOfficeGuard = module.get<XOfficeGuard>(XOfficeGuard)
    context = createMock<ExecutionContext>()
    xOfficeToken = await jwtService.signAsync({ tokenType: TOKEN_TYPE.ONLY_OFFICE, identity: { id: '1', login: 'foo' } } as JwtPayload, {
      secret: configuration.auth.token.access.secret,
      expiresIn: 30
    })
    temporaryTwoFaToken = await jwtService.signAsync(
      { tokenType: TOKEN_TYPE.ACCESS_2FA, identity: { id: '1', login: 'foo', twoFaEnabled: true } } as JwtPayload,
      {
        secret: configuration.auth.token.access.secret,
        expiresIn: 30
      }
    )
  })

  it('should be defined', () => {
    expect(jwtService).toBeDefined()
    expect(filesXOfficeGuard).toBeDefined()
    expect(xOfficeToken).toBeDefined()
    expect(temporaryTwoFaToken).toBeDefined()
  })

  it('should not pass without a valid token', async () => {
    context.switchToHttp().getRequest.mockReturnValue({
      url: `${API_X_OFFICE_CALLBACK}`,
      raw: { user: '' }
    })
    await expect(filesXOfficeGuard.canActivate(context)).rejects.toThrow('Unauthorized')
  })

  it('should pass with a valid XOffice token and reject an invalid token', async () => {
    context.switchToHttp().getRequest.mockReturnValue({
      url: `${API_X_OFFICE_CALLBACK}?${X_OFFICE_TOKEN_QUERY_PARAM_NAME}=${xOfficeToken}`,
      cookies: {
        [configuration.auth.token.access.name]: temporaryTwoFaToken
      },
      raw: { user: '' }
    })
    expect(await filesXOfficeGuard.canActivate(context)).toBe(true)
    context.switchToHttp().getRequest.mockReturnValue({
      url: `${API_X_OFFICE_CALLBACK}?${X_OFFICE_TOKEN_QUERY_PARAM_NAME}=unvalidToken`,
      raw: { user: '' }
    })
    await expect(filesXOfficeGuard.canActivate(context)).rejects.toThrow('Unauthorized')
  })

  it('should reject a temporary 2FA token', async () => {
    context.switchToHttp().getRequest.mockReturnValue({
      url: `${API_X_OFFICE_CALLBACK}?${X_OFFICE_TOKEN_QUERY_PARAM_NAME}=${temporaryTwoFaToken}`,
      raw: { user: '' }
    })

    await expect(filesXOfficeGuard.canActivate(context)).rejects.toThrow('Unauthorized')
  })
})
