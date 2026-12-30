import { resolve } from 'node:path'
import nodeExternals from 'webpack-node-externals'

export default (config) => ({
  entry: {
    main: config.entry,
    'infrastructure/database/scripts/migrate': resolve(import.meta.dirname, 'src/infrastructure/database/scripts/migrate.ts'),
    'infrastructure/database/scripts/encrypt-2fa-secrets': resolve(import.meta.dirname, 'src/infrastructure/database/scripts/encrypt-2fa-secrets.ts'),
    'infrastructure/database/scripts/check-db': resolve(import.meta.dirname, 'src/infrastructure/database/scripts/check-db.ts'),
    'infrastructure/database/scripts/create-user': resolve(import.meta.dirname, 'src/infrastructure/database/scripts/create-user.ts'),
    'infrastructure/availability/scripts/check-health': resolve(import.meta.dirname, 'src/infrastructure/availability/scripts/check-health.ts')
  },
  output: {
    ...config.output,
    path: resolve(import.meta.dirname, '../dist/server'),
    filename: '[name].js'
  },
  optimization: {
    ...config.optimization,
    splitChunks: false,
    runtimeChunk: false,
    minimize: false
  },
  externals: [
    nodeExternals({
      modulesDir: resolve(import.meta.dirname, '../node_modules'),
      importType: 'module-import'
    }),
    ...config.externals.slice(1)
  ],
  module: {
    ...config.module,
    parser: {
      ...config.module.parser,
      javascript: {
        ...config.module.parser?.javascript,
        dynamicImportMode: 'eager',
        importMeta: false
      }
    }
  }
})
