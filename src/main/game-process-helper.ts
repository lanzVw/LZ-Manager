import { execFile } from 'child_process'
import fs from 'fs'
import path from 'path'
import type { GameProcessFingerprint, GameProcessInfo } from '../core/types'
import type { RequestCloseResult, TerminateProcessResult } from './game-lifecycle-service'

const LIST_TIMEOUT_MS = 10_000
const ACTION_TIMEOUT_MS = 10_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024
const HELPER_FILE_NAME = 'GameProcessHelper.exe'

interface HelperJson {
  ok?: boolean
  code?: string
  error?: string
  outcome?: string
  processes?: unknown[]
}

interface HelperRunResult {
  parsed: HelperJson | null
  stderr: string
  error: Error | null
}

function runHelper(
  helperExePath: string,
  args: string[],
  timeoutMs: number
): Promise<HelperRunResult> {
  return new Promise((resolve) => {
    if (!fs.existsSync(helperExePath)) {
      console.warn('[GameProcessHelper] helper not found:', helperExePath)
      resolve({
        parsed: null,
        stderr: '',
        error: new Error(`GameProcessHelper 不可用: ${helperExePath}`)
      })
      return
    }
    // 直接 execFile 传 argv 数组，不经 shell/cmd/PowerShell；路径中的空格与特殊字符原样保留
    execFile(
      helperExePath,
      args,
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: 'utf8'
      },
      (err, stdout, stderr) => {
        const text = typeof stdout === 'string' ? stdout.trim() : ''
        let parsed: HelperJson | null = null
        if (text) {
          try {
            const value = JSON.parse(text)
            if (value && typeof value === 'object') parsed = value as HelperJson
          } catch {
            parsed = null
          }
        }
        resolve({
          parsed,
          stderr: typeof stderr === 'string' ? stderr.trim() : '',
          error: err ? new Error(err.message) : null
        })
      }
    )
  })
}

export class GameProcessHelperAdapter {
  private readonly helperExePath: string

  constructor(binariesDir: string) {
    this.helperExePath = path.join(binariesDir, HELPER_FILE_NAME)
  }

  public async listProcesses(): Promise<GameProcessInfo[]> {
    const { parsed, stderr, error } = await runHelper(this.helperExePath, ['list'], LIST_TIMEOUT_MS)
    if (!parsed) {
      throw new Error(error?.message || stderr || 'GameProcessHelper list 输出无法解析')
    }
    if (parsed.ok !== true) {
      throw new Error(parsed.error || parsed.code || 'GameProcessHelper list 失败')
    }
    if (!Array.isArray(parsed.processes)) {
      throw new Error('GameProcessHelper list 缺少 processes 数组')
    }
    const out: GameProcessInfo[] = []
    for (const raw of parsed.processes) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const pid = Number(item.pid)
      if (!Number.isInteger(pid) || pid <= 0) continue
      const creationTimeMs = Number(item.creationTimeMs)
      out.push({
        pid,
        name: typeof item.name === 'string' ? item.name : '',
        exePath: typeof item.exePath === 'string' ? item.exePath : '',
        creationTimeMs: Number.isFinite(creationTimeMs) ? creationTimeMs : 0,
        accessible: item.accessible === true
      })
    }
    return out
  }

  public async requestClose(fp: GameProcessFingerprint): Promise<RequestCloseResult> {
    const { parsed, stderr, error } = await runHelper(
      this.helperExePath,
      ['close', ...this.buildTargetArgs(fp)],
      ACTION_TIMEOUT_MS
    )
    if (!parsed) {
      return {
        outcome: 'FAILED',
        message: error?.message || stderr || 'GameProcessHelper close 输出无法解析'
      }
    }
    if (parsed.ok === true) {
      if (parsed.outcome === 'wm_close_sent' || parsed.outcome === 'already_exited') {
        return { outcome: parsed.outcome }
      }
      return { outcome: 'FAILED', message: `helper 返回未知关闭结果: ${String(parsed.outcome || '')}` }
    }
    switch (parsed.code) {
      case 'ACCESS_DENIED':
        return { outcome: 'ACCESS_DENIED', message: parsed.error }
      case 'IDENTITY_MISMATCH':
        return { outcome: 'IDENTITY_MISMATCH', message: parsed.error }
      case 'NO_WINDOW':
        return { outcome: 'NO_WINDOW', message: parsed.error }
      case 'ALREADY_EXITED':
        return { outcome: 'already_exited', message: parsed.error }
      default:
        return { outcome: 'FAILED', message: parsed.error || parsed.code || '关闭游戏失败' }
    }
  }

  public async terminate(fp: GameProcessFingerprint): Promise<TerminateProcessResult> {
    const { parsed, stderr, error } = await runHelper(
      this.helperExePath,
      ['kill', ...this.buildTargetArgs(fp)],
      ACTION_TIMEOUT_MS
    )
    if (!parsed) {
      return {
        outcome: 'FAILED',
        message: error?.message || stderr || 'GameProcessHelper kill 输出无法解析'
      }
    }
    if (parsed.ok === true) {
      if (parsed.outcome === 'terminated' || parsed.outcome === 'already_exited') {
        return { outcome: parsed.outcome }
      }
      return { outcome: 'FAILED', message: `helper 返回未知强杀结果: ${String(parsed.outcome || '')}` }
    }
    switch (parsed.code) {
      case 'ACCESS_DENIED':
        return { outcome: 'ACCESS_DENIED', message: parsed.error }
      case 'IDENTITY_MISMATCH':
        return { outcome: 'IDENTITY_MISMATCH', message: parsed.error }
      case 'ALREADY_EXITED':
        return { outcome: 'already_exited', message: parsed.error }
      default:
        return { outcome: 'FAILED', message: parsed.error || parsed.code || '强制结束游戏失败' }
    }
  }

  private buildTargetArgs(fp: GameProcessFingerprint): string[] {
    // --exe-path 作为单个 argv 传递，路径含空格也不会被拆开
    return [
      '--pid',
      String(fp.pid),
      '--creation-ms',
      String(Math.trunc(fp.creationTimeMs)),
      '--exe-path',
      fp.exePath
    ]
  }
}
