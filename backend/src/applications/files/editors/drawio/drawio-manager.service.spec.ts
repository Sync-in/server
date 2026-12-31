import { HttpException, HttpStatus } from '@nestjs/common'
import { configuration } from '../../../../configuration/config.environment.js'
import type { SpaceEnv } from '../../../spaces/models/space-env.model.js'
import * as filesUtils from '../../core/utils/files.js'
import { DrawioManager } from './drawio-manager.service.js'

vi.mock('../../core/utils/files.js')

describe(DrawioManager.name, () => {
  const service = new DrawioManager()
  let previousExternalServer: string | null
  let previousPublicUrl: typeof configuration.server.publicUrl

  const mockSpace = {
    realPath: '/path/to/diagram.drawio'
  } as SpaceEnv

  beforeEach(() => {
    previousExternalServer = configuration.applications.files.editors.drawio.externalServer
    previousPublicUrl = configuration.server.publicUrl
    configuration.applications.files.editors.drawio.externalServer = null
    configuration.server.publicUrl = 'https://sync-in.test'
    vi.mocked(filesUtils.isPathExists).mockResolvedValue(true)
    vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(false)
  })

  afterEach(() => {
    configuration.applications.files.editors.drawio.externalServer = previousExternalServer
    configuration.server.publicUrl = previousPublicUrl
    vi.clearAllMocks()
  })

  it('returns the local draw.io URL for .drawio files', async () => {
    await expect(service.getSettings(mockSpace)).resolves.toEqual({
      documentServerUrl: 'https://sync-in.test/drawio/'
    })
  })

  it('supports .dwb files', async () => {
    const workbookSpace = { ...mockSpace, realPath: '/path/to/diagram.dwb' } as SpaceEnv

    await expect(service.getSettings(workbookSpace)).resolves.toEqual({
      documentServerUrl: 'https://sync-in.test/drawio/'
    })
  })

  it.each(['vsdx', 'gliffy'])('supports importing .%s files', async (extension) => {
    const importedSpace = { ...mockSpace, realPath: `/path/to/diagram.${extension}` } as SpaceEnv

    await expect(service.getSettings(importedSpace)).resolves.toEqual({
      documentServerUrl: 'https://sync-in.test/drawio/'
    })
  })

  it('returns the configured external draw.io URL', async () => {
    configuration.applications.files.editors.drawio.externalServer = 'https://embed.diagrams.net/'

    await expect(service.getSettings(mockSpace)).resolves.toEqual({
      documentServerUrl: 'https://embed.diagrams.net/'
    })
  })

  it('rejects unsupported files', async () => {
    const unsupportedSpace = { ...mockSpace, realPath: '/path/to/diagram.svg' } as SpaceEnv

    await expect(service.getSettings(unsupportedSpace)).rejects.toThrow(new HttpException('Diagram format not supported', HttpStatus.BAD_REQUEST))
  })

  it('rejects missing files', async () => {
    vi.mocked(filesUtils.isPathExists).mockResolvedValue(false)

    await expect(service.getSettings(mockSpace)).rejects.toThrow(new HttpException('Diagram not found', HttpStatus.NOT_FOUND))
  })

  it('rejects directories', async () => {
    vi.mocked(filesUtils.isPathIsDir).mockResolvedValue(true)

    await expect(service.getSettings(mockSpace)).rejects.toThrow(new HttpException('Diagram must be a file', HttpStatus.BAD_REQUEST))
  })
})
