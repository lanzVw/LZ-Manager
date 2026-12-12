import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ConfigStore } from '../src/core/config-store'

const createdDirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-config-compat-'))
  createdDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('ConfigStore legacy field preservation', () => {
  it('keeps unknown legacy top-level fields when saving known settings', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      activeGameId: 'zzz',
      games: [],
      characterUsage: {},
      serverUrl: 'https://qaqm.top',
      futureField: { keep: true }
    }), 'utf8')

    const store = new ConfigStore(dir)
    store.updateAppConfig({ overlayHotkey: 'Ctrl+G' })

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
    expect(saved.overlayHotkey).toBe('Ctrl+G')
    expect(saved.serverUrl).toBe('https://qaqm.top')
    expect(saved.futureField).toEqual({ keep: true })
  })

  it('loads config from .bak when the main file is missing', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'config.json.bak'), JSON.stringify({
      activeGameId: 'wuwa',
      games: [{
        id: 'wuwa',
        name: '鸣潮',
        shortName: '鸣潮',
        gamePath: '',
        modFolderPath: '',
        modLoaderPath: '',
        launchMode: 'WWMI'
      }],
      characterUsage: {}
    }), 'utf8')

    const store = new ConfigStore(dir)
    expect(store.getConfig().activeGameId).toBe('wuwa')
  })
})
