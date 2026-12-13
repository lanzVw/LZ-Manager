import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  CloudSecretStore,
  CloudSecretStoreError
} from '../src/main/cloud-secret-store'
import type { SafeStorageLike } from '../src/main/cloud-secret-store'

const createdDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

/** 可逆假加密：密文用 hex 包裹，确保落盘内容不含明文子串 */
class FakeSafeStorage implements SafeStorageLike {
  public available = true

  public isEncryptionAvailable(): boolean {
    return this.available
  }

  public encryptString(plainText: string): Buffer {
    if (!this.available) throw new Error('safeStorage unavailable')
    return Buffer.from(`cipher:${Buffer.from(plainText, 'utf8').toString('hex')}`, 'utf8')
  }

  public decryptString(encrypted: Buffer): string {
    if (!this.available) throw new Error('safeStorage unavailable')
    const text = encrypted.toString('utf8')
    if (!text.startsWith('cipher:')) throw new Error('bad cipher')
    return Buffer.from(text.slice('cipher:'.length), 'hex').toString('utf8')
  }
}

function expectCloudError(fn: () => unknown, code: string, forbiddenText?: string): void {
  let caught: any
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(CloudSecretStoreError)
  expect(caught.code).toBe(code)
  if (forbiddenText) expect(caught.message).not.toContain(forbiddenText)
}

function makeStore(storage = new FakeSafeStorage()) {
  const dir = tempDir('lz-cloud-secret-')
  const filePath = path.join(dir, 'cloud-secrets.bin')
  return { storage, filePath, store: new CloudSecretStore({ safeStorage: storage, filePath }) }
}

describe('CloudSecretStore', () => {
  it('writes only ciphertext and round-trips both passwords', () => {
    const { store, filePath } = makeStore()

    expect(store.setSecrets({ webdavPassword: 'web-pass-123', archivePassword: 'arc-pass-456' }))
      .toEqual({ updated: true })

    const raw = fs.readFileSync(filePath, 'utf8')
    expect(raw).toContain('schemaVersion')
    expect(raw).not.toContain('web-pass-123')
    expect(raw).not.toContain('arc-pass-456')
    expect(store.getWebdavPassword()).toBe('web-pass-123')
    expect(store.getArchivePassword()).toBe('arc-pass-456')
  })

  it('reports only booleans and reflects partial updates and clears', () => {
    const { store } = makeStore()

    expect(store.getSecretStatus()).toEqual({
      hasWebdavPassword: false,
      hasArchivePassword: false,
      safeStorageAvailable: true
    })

    store.setSecrets({ webdavPassword: 'web-pass-123' })
    expect(store.getSecretStatus()).toEqual({
      hasWebdavPassword: true,
      hasArchivePassword: false,
      safeStorageAvailable: true
    })

    store.setSecrets({ archivePassword: 'arc-pass-456' })
    store.clearWebdavPassword()
    expect(store.getWebdavPassword()).toBeNull()
    expect(store.getArchivePassword()).toBe('arc-pass-456')

    store.clearAll()
    expect(store.getArchivePassword()).toBeNull()
    expect(store.getSecretStatus().hasArchivePassword).toBe(false)
  })

  it('treats a missing file as not configured', () => {
    const { store, filePath } = makeStore()

    expect(fs.existsSync(filePath)).toBe(false)
    expect(store.getWebdavPassword()).toBeNull()
    expect(store.getArchivePassword()).toBeNull()
    expect(store.getSecretStatus()).toEqual({
      hasWebdavPassword: false,
      hasArchivePassword: false,
      safeStorageAvailable: true
    })
  })

  it('refuses to write when safeStorage is unavailable and leaves no file behind', () => {
    const storage = new FakeSafeStorage()
    storage.available = false
    const { store, filePath } = makeStore(storage)

    expectCloudError(() => store.setSecrets({ webdavPassword: 'web-pass-123' }), 'CLOUD_SAFE_STORAGE_UNAVAILABLE')
    expect(fs.existsSync(filePath)).toBe(false)
    expect(store.getSecretStatus()).toEqual({
      hasWebdavPassword: false,
      hasArchivePassword: false,
      safeStorageAvailable: false
    })
  })

  it('throws on decrypt failure instead of returning an empty password', () => {
    const { store, filePath } = makeStore()
    fs.writeFileSync(filePath, JSON.stringify({
      schemaVersion: 1,
      webdavPasswordCipher: Buffer.from('not-a-valid-cipher', 'utf8').toString('base64')
    }))

    expectCloudError(() => store.getWebdavPassword(), 'CLOUD_SAFE_STORAGE_UNAVAILABLE')
  })

  it('throws on a corrupted file and never overwrites it on set', () => {
    const { store, filePath } = makeStore()
    fs.writeFileSync(filePath, '{not-json')

    expectCloudError(() => store.getArchivePassword(), 'CLOUD_SAFE_STORAGE_UNAVAILABLE')
    expectCloudError(() => store.setSecrets({ webdavPassword: 'new-pass' }), 'CLOUD_SAFE_STORAGE_UNAVAILABLE')
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{not-json')
  })

  it('reports encryption failure from encryptString without touching the file', () => {
    class FailingEncryptStorage extends FakeSafeStorage {
      public encryptString(): Buffer {
        throw new Error('encrypt failed with secret web-pass-123')
      }
    }
    const { store, filePath } = makeStore(new FailingEncryptStorage())

    expectCloudError(
      () => store.setSecrets({ webdavPassword: 'web-pass-123' }),
      'CLOUD_SAFE_STORAGE_UNAVAILABLE',
      'web-pass-123'
    )
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('reports a non-Buffer encryptString result without writing a file', () => {
    class NonBufferEncryptStorage extends FakeSafeStorage {
      public encryptString(): any {
        return 'not-a-buffer'
      }
    }
    const { store, filePath } = makeStore(new NonBufferEncryptStorage())

    expectCloudError(
      () => store.setSecrets({ webdavPassword: 'web-pass-123' }),
      'CLOUD_SAFE_STORAGE_UNAVAILABLE',
      'web-pass-123'
    )
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('keeps the existing file when a new encryption fails', () => {
    const { store, filePath } = makeStore()
    store.setSecrets({ archivePassword: 'arc-pass-456' })
    const before = fs.readFileSync(filePath, 'utf8')

    class FailingEncryptStorage extends FakeSafeStorage {
      public encryptString(): Buffer {
        throw new Error('boom')
      }
    }
    const failingStore = new CloudSecretStore({ safeStorage: new FailingEncryptStorage(), filePath })
    expectCloudError(
      () => failingStore.setSecrets({ webdavPassword: 'web-pass-123' }),
      'CLOUD_SAFE_STORAGE_UNAVAILABLE'
    )
    expect(fs.readFileSync(filePath, 'utf8')).toBe(before)
  })

  it('allows clears while safeStorage is unavailable', () => {
    const { store, storage, filePath } = makeStore()
    store.setSecrets({ webdavPassword: 'web-pass-123', archivePassword: 'arc-pass-456' })
    storage.available = false

    store.clearWebdavPassword()
    let envelope = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    expect(envelope.webdavPasswordCipher).toBeUndefined()
    expect(typeof envelope.archivePasswordCipher).toBe('string')

    store.clearAll()
    expect(store.getSecretStatus()).toEqual({
      hasWebdavPassword: false,
      hasArchivePassword: false,
      safeStorageAvailable: false
    })
    expect(store.getWebdavPassword()).toBeNull()
    expect(store.getArchivePassword()).toBeNull()
  })

  it('keeps the other field ciphertext byte-identical on a single-field update', () => {
    const { store, filePath } = makeStore()
    store.setSecrets({ webdavPassword: 'web-pass-123', archivePassword: 'arc-pass-456' })
    const before = JSON.parse(fs.readFileSync(filePath, 'utf8'))

    store.setSecrets({ webdavPassword: '{{SECRET_r4p8xw6k}}' })
    const after = JSON.parse(fs.readFileSync(filePath, 'utf8'))

    expect(after.archivePasswordCipher).toBe(before.archivePasswordCipher)
    expect(after.webdavPasswordCipher).not.toBe(before.webdavPasswordCipher)
  })

  it('allows clearAll to recover a corrupted file', () => {
    const { store, filePath } = makeStore()
    fs.writeFileSync(filePath, '{not-json')

    store.clearAll()

    expect(store.getWebdavPassword()).toBeNull()
    expect(store.getArchivePassword()).toBeNull()
    expect(store.getSecretStatus()).toEqual({
      hasWebdavPassword: false,
      hasArchivePassword: false,
      safeStorageAvailable: true
    })
  })

  it('throws when reading stored ciphertext while safeStorage is unavailable', () => {
    const { store, storage } = makeStore()
    store.setSecrets({ webdavPassword: 'web-pass-123' })
    storage.available = false

    expectCloudError(() => store.getWebdavPassword(), 'CLOUD_SAFE_STORAGE_UNAVAILABLE')
  })
})
