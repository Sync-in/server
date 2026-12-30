import { eq, sql } from 'drizzle-orm'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { users } from '../../../applications/users/schemas/users.schema.js'
import { decryptSecret, encryptSecret } from '../../../authentication/utils/crypt-secret.js'
import { configLoader } from '../../../configuration/config.loader.js'
import { encryptionKeySchema } from '../../../configuration/config.schema.js'
import { DatabaseConfigurationError, getDB } from './db.js'

const USAGE = 'Usage: encrypt-2fa-secrets (--from-plaintext | --rotate)'
const PLAINTEXT_TOTP_SECRET = /^[A-Z2-7]{16}$/
const PLAINTEXT_RECOVERY_CODE = /^[A-Za-z0-9_-]{32}$/
// The stored envelope contains a 16-byte salt, a 12-byte IV, a 16-byte tag, and the ciphertext.
const ENCRYPTED_SECRET = /^[A-Za-z0-9+/]{22}==\.[A-Za-z0-9+/]{16}\.[A-Za-z0-9+/]{22}==\.[A-Za-z0-9+/]+={0,2}$/

class SecretMigrationError extends Error {}

async function promptForPreviousKey(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new SecretMigrationError('Key rotation requires an interactive terminal.')
  }

  const prompt = createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
    historySize: 0
  })
  const controller = new AbortController()
  prompt.once('SIGINT', () => controller.abort())
  prompt.once('close', () => controller.abort())
  process.stderr.write('Previous encryption key: ')

  try {
    const key = encryptionKeySchema.safeParse(await prompt.question('', { signal: controller.signal }))
    if (!key.success) throw new SecretMigrationError('Enter a non-blank previous encryption key.')
    return key.data
  } catch (error) {
    if (controller.signal.aborted) throw new SecretMigrationError('Key rotation cancelled.')
    throw error
  } finally {
    prompt.close()
    process.stderr.write('\n')
  }
}

function migrateSecret(value: string, plaintextFormat: RegExp, targetKey: string, previousKey?: string): string {
  if (typeof value !== 'string') throw new Error('Invalid 2FA secret type')
  if (previousKey === undefined && plaintextFormat.test(value)) return encryptSecret(value, targetKey)
  if (!ENCRYPTED_SECRET.test(value)) throw new Error('Invalid 2FA secret format')

  try {
    // A previous run may already have converted this value.
    decryptSecret(value, targetKey)
    return value
  } catch (error) {
    if (previousKey === undefined) throw error
  }
  return encryptSecret(decryptSecret(value, previousKey), targetKey)
}

async function migrateSecrets(targetKey: string, previousKey?: string): Promise<number> {
  const db = await getDB()
  try {
    return await db.transaction(async (tx) => {
      const accounts = await tx
        .select({ id: users.id, secrets: users.secrets })
        .from(users)
        .where(sql`JSON_CONTAINS_PATH(${users.secrets}, 'one', '$.twoFaSecret', '$.recoveryCodes') = 1`)
        .orderBy(users.id)
        .for('update')

      let updated = 0
      for (const { id, secrets } of accounts) {
        if (!secrets) continue
        try {
          const twoFaSecret =
            secrets.twoFaSecret == null ? secrets.twoFaSecret : migrateSecret(secrets.twoFaSecret, PLAINTEXT_TOTP_SECRET, targetKey, previousKey)
          const recoveryCodes =
            secrets.recoveryCodes == null
              ? secrets.recoveryCodes
              : secrets.recoveryCodes.map((code) => migrateSecret(code, PLAINTEXT_RECOVERY_CODE, targetKey, previousKey))
          if (twoFaSecret === secrets.twoFaSecret && !recoveryCodes?.some((code, index) => code !== secrets.recoveryCodes?.[index])) continue

          await tx
            .update(users)
            .set({ secrets: { ...secrets, twoFaSecret, recoveryCodes } })
            .where(eq(users.id, id))
          updated++
        } catch {
          throw new SecretMigrationError(`Unable to migrate 2FA secrets for user ${id}. Check the stored values and the encryption keys.`)
        }
      }
      return updated
    })
  } finally {
    await db.$client.end()
  }
}

async function main(): Promise<void> {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(USAGE)
    return
  }
  if (process.argv.length !== 3 || (process.argv[2] !== '--from-plaintext' && process.argv[2] !== '--rotate')) {
    throw new SecretMigrationError(USAGE)
  }

  const targetKey = encryptionKeySchema.safeParse(configLoader().server?.encryptionKey)
  if (!targetKey.success) {
    throw new SecretMigrationError('Configure the target encryption key in server.encryptionKey or SYNCIN_SERVER_ENCRYPTIONKEY[_FILE].')
  }

  const previousKey = process.argv[2] === '--rotate' ? await promptForPreviousKey() : undefined
  if (previousKey === targetKey.data) throw new SecretMigrationError('The previous and target encryption keys must differ.')

  const updated = await migrateSecrets(targetKey.data, previousKey)
  console.log(`Migrated 2FA secrets for ${updated} account(s).`)
}

main().catch((error: unknown) => {
  console.error(
    error instanceof SecretMigrationError || error instanceof DatabaseConfigurationError ? error.message : '2FA secrets migration failed.'
  )
  process.exitCode = 1
})
