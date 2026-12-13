import fs from 'fs'
import path from 'path'
import { safeStorage as electronSafeStorage } from 'electron'
import type { CloudErrorCode, CloudSecretStatus } from '../core/types'
import { getCloudSecretsPath } from '../core/user-paths'

/** 只依赖实际用到的三个方法，便于单测注入 fake；真实实现由 electron.safeStorage 提供 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface CloudSecretStoreDeps {
  safeStorage?: SafeStorageLike | null
  filePath?: string
}

/** 落盘信封：两个字段都只允许保存 base64 密文，绝不放明文 */
interface StoredSecretEnvelope {
  schemaVersion: 1
  webdavPasswordCipher?: string
  archivePasswordCipher?: string
}

export interface SetCloudSecretsPayload {
  webdavPassword?: string
  archivePassword?: string
}

export class CloudSecretStoreError extends Error {
  public readonly code: CloudErrorCode

  constructor(code: CloudErrorCode, message: string) {
    super(message)
    this.name = 'CloudSecretStoreError'
    this.code = code
  }
}

const ENVELOPE_SCHEMA_VERSION = 1

export class CloudSecretStore {
  private safeStorage: SafeStorageLike | null
  private filePath: string

  constructor(deps: CloudSecretStoreDeps = {}) {
    const injected = deps.safeStorage
    // vitest/node 下 electron 具名导出为 undefined，必须容忍；生产环境走真实 safeStorage
    this.safeStorage = injected !== undefined ? injected : ((electronSafeStorage as unknown as SafeStorageLike | null) || null)
    this.filePath = deps.filePath || getCloudSecretsPath()
  }

  /** 仅向渲染层暴露布尔状态，不触发解密、不返回密码 */
  public getSecretStatus(): CloudSecretStatus {
    const envelope = this.readEnvelope()
    return {
      hasWebdavPassword: Boolean(envelope.webdavPasswordCipher),
      hasArchivePassword: Boolean(envelope.archivePasswordCipher),
      safeStorageAvailable: this.isEncryptionAvailable()
    }
  }

  public getWebdavPassword(): string | null {
    return this.decryptField(this.readEnvelope().webdavPasswordCipher)
  }

  public getArchivePassword(): string | null {
    return this.decryptField(this.readEnvelope().archivePasswordCipher)
  }

  /**
   * 更新凭据：undefined 表示保持原值，空串表示清除该密码。
   * 未改动字段保留原密文，不重新解密，避免因单个字段损坏拖累另一次写入。
   * 清除不依赖加密能力，只有真正写入新密码时 encryptField 才校验 safeStorage。
   */
  public setSecrets(payload: SetCloudSecretsPayload): { updated: boolean } {
    const envelope = this.readEnvelope()
    let changed = false

    for (const [key, value] of [
      ['webdavPassword', payload.webdavPassword],
      ['archivePassword', payload.archivePassword]
    ] as const) {
      if (value === undefined) continue
      const cipherKey = key === 'webdavPassword' ? 'webdavPasswordCipher' : 'archivePasswordCipher'
      if (value === '') {
        if (envelope[cipherKey]) {
          delete envelope[cipherKey]
          changed = true
        }
        continue
      }
      envelope[cipherKey] = this.encryptField(value)
      changed = true
    }

    if (!changed) return { updated: false }
    this.writeEnvelope(envelope)
    return { updated: true }
  }

  public clearWebdavPassword(): void {
    this.setSecrets({ webdavPassword: '' })
  }

  public clearArchivePassword(): void {
    this.setSecrets({ archivePassword: '' })
  }

  /** 显式清空是损坏文件的恢复出口：不读旧内容，直接写空信封 */
  public clearAll(): void {
    this.writeEnvelope({ schemaVersion: ENVELOPE_SCHEMA_VERSION })
  }

  private isEncryptionAvailable(): boolean {
    try {
      return Boolean(this.safeStorage && this.safeStorage.isEncryptionAvailable())
    } catch {
      return false
    }
  }

  private assertEncryptionAvailable(): void {
    if (!this.isEncryptionAvailable()) {
      throw new CloudSecretStoreError(
        'CLOUD_SAFE_STORAGE_UNAVAILABLE',
        '系统安全存储不可用，无法加密保存密码（不会以明文回退）'
      )
    }
  }

  private encryptField(plainText: string): string {
    this.assertEncryptionAvailable()
    let encrypted: Buffer
    try {
      encrypted = this.safeStorage!.encryptString(plainText)
    } catch {
      // 与 decryptField 对称：不向调用方透传底层异常文本，避免带出明文
      throw new CloudSecretStoreError('CLOUD_SAFE_STORAGE_UNAVAILABLE', '系统安全存储加密失败，密码未保存')
    }
    if (!Buffer.isBuffer(encrypted)) {
      throw new CloudSecretStoreError('CLOUD_SAFE_STORAGE_UNAVAILABLE', '系统安全存储加密失败，密码未保存')
    }
    return encrypted.toString('base64')
  }

  private decryptField(cipherBase64?: string): string | null {
    if (!cipherBase64) return null
    this.assertEncryptionAvailable()
    try {
      return this.safeStorage!.decryptString(Buffer.from(cipherBase64, 'base64'))
    } catch {
      // 不透传底层错误，防止实现把密文/明文带进错误消息
      throw new CloudSecretStoreError(
        'CLOUD_SAFE_STORAGE_UNAVAILABLE',
        '凭据解密失败：系统加密密钥可能已变更，请重新设置 WebDAV / 7z 密码'
      )
    }
  }

  /**
   * 文件不存在视为未设置；JSON 损坏或字段类型异常一律抛错而不是返回空。
   * 为什么抛错：返回空会让后续 setSecrets 静默覆盖原文件，等于直接丢密码；
   * 抛错后 set 会先读取失败而中止，保留原文件供用户备份或手工恢复。
   */
  private readEnvelope(): StoredSecretEnvelope {
    let raw: string
    try {
      raw = fs.readFileSync(this.filePath, 'utf8')
    } catch (err: any) {
      if (err && err.code === 'ENOENT') return { schemaVersion: ENVELOPE_SCHEMA_VERSION }
      console.error('[cloud-secret-store] 读取凭据文件失败:', err?.code || err?.name || 'unknown')
      throw new CloudSecretStoreError('CLOUD_SAFE_STORAGE_UNAVAILABLE', '读取凭据文件失败，请检查用户目录权限')
    }

    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== ENVELOPE_SCHEMA_VERSION) {
        throw new Error('unexpected envelope')
      }
      const envelope: StoredSecretEnvelope = { schemaVersion: ENVELOPE_SCHEMA_VERSION }
      for (const key of ['webdavPasswordCipher', 'archivePasswordCipher'] as const) {
        const value = parsed[key]
        if (value === undefined) continue
        if (typeof value !== 'string') throw new Error('unexpected field type')
        envelope[key] = value
      }
      return envelope
    } catch {
      console.error('[cloud-secret-store] 凭据文件损坏，拒绝覆盖写入')
      throw new CloudSecretStoreError(
        'CLOUD_SAFE_STORAGE_UNAVAILABLE',
        '凭据文件已损坏，无法读取；为避免覆盖丢失，请先备份后重新设置密码'
      )
    }
  }

  /** .tmp + fsync + rename，避免进程中断留下半截 JSON */
  private writeEnvelope(envelope: StoredSecretEnvelope): void {
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmpPath = `${this.filePath}.tmp`
    const serialized = JSON.stringify(envelope)
    fs.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 })
    try {
      const fd = fs.openSync(tmpPath, 'r+')
      try {
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    } catch (err: any) {
      console.warn('[cloud-secret-store] fsync 失败，继续原子替换:', err?.code)
    }
    fs.renameSync(tmpPath, this.filePath)
  }
}
