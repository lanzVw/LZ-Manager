import { afterEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { EnvironmentDeployer } from '../src/core/environment-deployer'
import type { GameConfig } from '../src/core/types'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('EnvironmentDeployer d3dx.ini 备份', () => {
  it('覆盖 d3dx.ini 前写出 .lz-bak-*，旧 .qaqm-bak-* 不主动清理', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lz-environment-deployer-'))
    roots.push(root)

    const gameDir = path.join(root, 'game')
    const runtimeDir = path.join(root, 'runtime')
    const modsDir = path.join(runtimeDir, 'Mods')
    fs.mkdirSync(gameDir, { recursive: true })
    fs.mkdirSync(modsDir, { recursive: true })
    fs.writeFileSync(path.join(gameDir, 'game.exe'), '')
    fs.writeFileSync(path.join(runtimeDir, 'd3d11.dll'), '')
    fs.writeFileSync(path.join(runtimeDir, 'd3dx.ini'), '[Loader]\ntarget = game.exe\n', 'utf8')

    const gameIni = path.join(gameDir, 'd3dx.ini')
    fs.writeFileSync(gameIni, '[Loader]\ntarget = old.exe\n', 'utf8')
    const legacyBackup = path.join(gameDir, 'd3dx.ini.qaqm-bak-20260101-000000')
    fs.writeFileSync(legacyBackup, 'legacy backup', 'utf8')

    const game: GameConfig = {
      id: 'zzz',
      name: '绝区零',
      shortName: 'ZZZ',
      gamePath: path.join(gameDir, 'game.exe'),
      modFolderPath: modsDir,
      modLoaderPath: ''
    }

    const result = new EnvironmentDeployer().deployEnvironment(game)
    expect(result.success).toBe(true)

    const newBackups = fs.readdirSync(gameDir).filter((name) => name.startsWith('d3dx.ini.lz-bak-'))
    expect(newBackups).toHaveLength(1)
    expect(fs.readFileSync(path.join(gameDir, newBackups[0]), 'utf8')).toBe('[Loader]\ntarget = old.exe\n')
    expect(fs.existsSync(legacyBackup)).toBe(true)
    expect(fs.readFileSync(gameIni, 'utf8')).toContain('target = game.exe')
  })
})
