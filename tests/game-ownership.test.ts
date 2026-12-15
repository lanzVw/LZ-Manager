import { describe, it, expect } from 'vitest'
import {
  deriveGameOwnershipScope,
  isPathInsideRoot,
  isDeniedProcessName,
  isStoppableProcessName,
  isOwnedGameProcessCandidate,
  resolveGameOwnership,
  resolveOwnershipTimeoutMs,
  toProcessFingerprint,
  matchesProcessFingerprint,
  classifyProcessFingerprint,
  normalizeWindowsPath,
  LAUNCH_CONFIRM_TIMEOUT_MS,
  LAUNCH_CONFIRM_TIMEOUT_EFMI_OFFICIAL_MS,
  OWNERSHIP_CREATION_TOLERANCE_MS
} from '../src/core/game-ownership'
import type { GameOwnershipScope } from '../src/core/game-ownership'
import type { GameProcessInfo } from '../src/core/types'

const STARTED = 1_000_000
const EXPIRES = STARTED + LAUNCH_CONFIRM_TIMEOUT_MS

function makeProc(overrides: Partial<GameProcessInfo> & { pid: number }): GameProcessInfo {
  return {
    name: 'Game.exe',
    exePath: 'C:\\Game\\Game.exe',
    creationTimeMs: STARTED,
    accessible: true,
    ...overrides
  }
}

function customScope(): GameOwnershipScope {
  return deriveGameOwnershipScope({ id: 'custom-game', gamePath: 'C:\\Game\\Game.exe' })
}

describe('deriveGameOwnershipScope 范围推导', () => {
  it('普通目录：游戏根为 gamePath 所在目录，包含配置 exe 名与已知候选名', () => {
    const scope = deriveGameOwnershipScope({
      id: 'zzz',
      gamePath: 'C:\\Games\\ZZZ\\ZenlessZoneZero.exe'
    })
    expect(scope.valid).toBe(true)
    expect(scope.gameRoot).toBe('C:\\Games\\ZZZ')
    expect(scope.processNames).toContain('zenlesszonezero.exe')
    expect(scope.processNames).toContain('zzz.exe')
    expect(scope.processNames).toContain('zenlesszonezero_data.exe')
    expect(scope.processNames).not.toContain('client-win64-shipping.exe')
  })

  it('路径位于 Binaries\\Win64 时上溯两级到游戏根（大小写不敏感）', () => {
    const scope = deriveGameOwnershipScope({
      id: 'wuthering-waves',
      gamePath:
        'D:\\Games\\Wuthering Waves\\Wuthering Waves Game\\Client\\Binaries\\Win64\\Client-Win64-Shipping.exe'
    })
    expect(scope.valid).toBe(true)
    expect(scope.gameRoot).toBe('D:\\Games\\Wuthering Waves\\Wuthering Waves Game\\Client')
    expect(scope.processNames).toContain('client-win64-shipping.exe')

    const upperScope = deriveGameOwnershipScope({
      id: 'custom',
      gamePath: 'E:\\Games\\Demo\\BINARIES\\WIN64\\Demo.exe'
    })
    expect(upperScope.valid).toBe(true)
    expect(upperScope.gameRoot).toBe('E:\\Games\\Demo')
  })

  it('gamePath 缺失 / 为空 / 相对路径 / 无目录 / 无有效 exe 名时 scope 无效（fail-closed）', () => {
    expect(deriveGameOwnershipScope(null).valid).toBe(false)
    expect(deriveGameOwnershipScope(undefined).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'zzz', gamePath: '' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'zzz', gamePath: '   ' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'zzz', gamePath: 'Game.exe' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'zzz', gamePath: 'Games\\ZZZ\\Game.exe' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'C:\\Game\\readme.txt' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'C:\\Game\\launcher.exe' }).valid).toBe(false)
  })

  it('gamePath 的 basename 不是 .exe 时不进入白名单，但不影响已知候选名', () => {
    const scope = deriveGameOwnershipScope({ id: 'zzz', gamePath: 'C:\\Games\\ZZZ\\readme.txt' })
    expect(scope.valid).toBe(true)
    expect(scope.processNames).not.toContain('readme.txt')
    expect(scope.processNames).toContain('zenlesszonezero.exe')
  })

  it('使用正斜杠的 gamePath 也会规范化', () => {
    const scope = deriveGameOwnershipScope({ id: 'custom', gamePath: 'C:/Game/Game.exe' })
    expect(scope.valid).toBe(true)
    expect(scope.gameRoot).toBe('C:\\Game')
    expect(scope.processNames).toEqual(['game.exe'])
  })

  it('NTE 不包含官方启动器 NTELauncher.exe 作为可结束候选', () => {
    const scope = deriveGameOwnershipScope({ id: 'neverness-to-everness', gamePath: 'C:\\NTE\\HTGame.exe' })
    expect(scope.valid).toBe(true)
    expect(scope.processNames).not.toContain('ntelauncher.exe')
    expect(scope.processNames).toContain('htgame.exe')
  })

  it('拒绝盘符根、UNC 共享根与 Windows 系统目录作为 gameRoot', () => {
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'C:\\foo.exe' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'C:\\Binaries\\Win64\\foo.exe' }).valid).toBe(false)
    expect(
      deriveGameOwnershipScope({ id: 'zzz', gamePath: 'C:\\Windows\\System32\\notepad.exe' }).valid
    ).toBe(false)
    expect(
      deriveGameOwnershipScope({ id: 'unknown', gamePath: 'C:\\Windows\\System32\\notepad.exe' }).valid
    ).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'C:\\Windows\\Games\\foo.exe' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'D:\\WinNT\\Games\\foo.exe' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: 'D:\\Games\\SysWOW64\\foo.exe' }).valid).toBe(false)
    expect(deriveGameOwnershipScope({ id: 'unknown', gamePath: '\\\\server\\share\\foo.exe' }).valid).toBe(false)
    expect(
      deriveGameOwnershipScope({ id: 'zzz', gamePath: '\\\\server\\share\\Binaries\\Win64\\foo.exe' }).valid
    ).toBe(false)

    // UNC 共享下有实际子目录时仍允许
    const uncSub = deriveGameOwnershipScope({ id: 'unknown', gamePath: '\\\\server\\share\\Games\\foo.exe' })
    expect(uncSub.valid).toBe(true)
    expect(uncSub.gameRoot).toBe('\\\\server\\share\\Games')
  })

  it('env SystemRoot / windir 指向的系统目录被拒绝', () => {
    const prevSystemRoot = process.env.SystemRoot
    const prevWindir = process.env.windir
    const restoreEnv = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    process.env.SystemRoot = 'Z:\\FakeWinRoot'
    process.env.windir = 'Z:\\FakeWinRoot'
    try {
      expect(
        deriveGameOwnershipScope({ id: 'unknown', gamePath: 'Z:\\FakeWinRoot\\Games\\foo.exe' }).valid
      ).toBe(false)
      expect(
        deriveGameOwnershipScope({ id: 'unknown', gamePath: 'Z:\\FakeWinRoot2\\Games\\foo.exe' }).valid
      ).toBe(true)
    } finally {
      restoreEnv('SystemRoot', prevSystemRoot)
      restoreEnv('windir', prevWindir)
    }
  })

  it('已知游戏只使用内置本体名单，不把安装目录内任意 exe 纳入白名单', () => {
    const scope = deriveGameOwnershipScope({ id: 'zzz', gamePath: 'D:\\Games\\MyGame\\notepad.exe' })
    expect(scope.valid).toBe(true)
    expect(scope.gameRoot).toBe('D:\\Games\\MyGame')
    expect(scope.processNames).not.toContain('notepad.exe')
    expect(scope.processNames).toContain('zenlesszonezero.exe')
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'notepad.exe', exePath: 'D:\\Games\\MyGame\\notepad.exe' }),
        scope,
        new Set(),
        STARTED
      )
    ).toBe(false)

    // 未知游戏仍用 gamePath basename 兜底（需过 denylist）
    const custom = deriveGameOwnershipScope({ id: 'my-custom', gamePath: 'D:\\Games\\MyGame\\notepad.exe' })
    expect(custom.valid).toBe(true)
    expect(custom.processNames).toContain('notepad.exe')
  })
})

describe('isPathInsideRoot 路径段判断', () => {
  it('C:\\Game2 不会被当成在 C:\\Game 内', () => {
    expect(isPathInsideRoot('C:\\Game\\Game.exe', 'C:\\Game')).toBe(true)
    expect(isPathInsideRoot('C:\\Game2\\Game.exe', 'C:\\Game')).toBe(false)
    expect(isPathInsideRoot('C:\\GameExtra\\Game.exe', 'C:\\Game')).toBe(false)
  })

  it('支持嵌套目录、大小写不敏感、斜杠混用，并拒绝 .. 穿越', () => {
    expect(isPathInsideRoot('C:\\Game\\Binaries\\Win64\\Game.exe', 'C:\\Game')).toBe(true)
    expect(isPathInsideRoot('c:/game/binaries/win64/GAME.EXE', 'C:\\GAME')).toBe(true)
    expect(isPathInsideRoot('C:\\Game\\..\\Game2\\Game.exe', 'C:\\Game')).toBe(false)
    expect(isPathInsideRoot('D:\\Game\\Game.exe', 'C:\\Game')).toBe(false)
    expect(isPathInsideRoot('C:\\Game', 'C:\\Game')).toBe(false)
    expect(isPathInsideRoot('', 'C:\\Game')).toBe(false)
    expect(isPathInsideRoot('Game.exe', 'C:\\Game')).toBe(false)
  })
})

describe('进程名白名单与 denylist', () => {
  it('只允许 .exe 且排除启动器 / 加载器 / 自身进程', () => {
    expect(isStoppableProcessName('Game.exe')).toBe(true)
    expect(isStoppableProcessName('Game')).toBe(false)
    expect(isStoppableProcessName('')).toBe(false)

    const denied = [
      'launcher.exe',
      'Gryphline Launcher.exe',
      'NTELauncher.exe',
      'XXMI.exe',
      'XXMI Launcher.exe',
      '3DMigoto Loader.exe',
      '3DMigoto.exe',
      'electron.exe',
      'LZ Manager.exe',
      'lz-manager.exe',
      'lzmanager.exe',
      'QAQManager.exe',
      'GameLoader.exe',
      'elevate.exe'
    ]
    for (const name of denied) {
      expect(isDeniedProcessName(name)).toBe(true)
      expect(isStoppableProcessName(name)).toBe(false)
    }
  })

  it('候选过滤：同目录不同名、同名不同目录、C:\\Game2 前缀陷阱、大小写与 basename 一致性', () => {
    const scope = customScope()
    const baseline = new Set<number>()

    expect(isOwnedGameProcessCandidate(makeProc({ pid: 1 }), scope, baseline, STARTED)).toBe(true)
    // 同目录不同名
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'Other.exe', exePath: 'C:\\Game\\Other.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(false)
    // 同名不同目录
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, exePath: 'D:\\Other\\Game.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(false)
    // C:\Game2 前缀陷阱
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, exePath: 'C:\\Game2\\Game.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(false)
    // 大小写不敏感
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'GAME.EXE', exePath: 'c:/game/game.EXE' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(true)
    // 根目录内子目录允许
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, exePath: 'C:\\Game\\Binaries\\Win64\\Game.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(true)
    // 名称与完整路径 basename 不一致
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'Game.exe', exePath: 'C:\\Game\\Other.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(false)
    // inaccessible 或路径为空
    expect(isOwnedGameProcessCandidate(makeProc({ pid: 1, accessible: false }), scope, baseline, STARTED)).toBe(false)
    expect(isOwnedGameProcessCandidate(makeProc({ pid: 1, exePath: '' }), scope, baseline, STARTED)).toBe(false)
  })

  it('CreateTime 容差：>= startedAtMs - 2000', () => {
    const scope = customScope()
    const baseline = new Set<number>()
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, creationTimeMs: STARTED - OWNERSHIP_CREATION_TOLERANCE_MS }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(true)
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, creationTimeMs: STARTED - OWNERSHIP_CREATION_TOLERANCE_MS - 1 }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(false)
  })

  it('启动器即使位于安装根内也不会被当作候选', () => {
    const scope = deriveGameOwnershipScope({ id: 'neverness-to-everness', gamePath: 'C:\\NTE\\HTGame.exe' })
    const baseline = new Set<number>()
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'NTELauncher.exe', exePath: 'C:\\NTE\\NTELauncher.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(false)
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'HTGame.exe', exePath: 'C:\\NTE\\HTGame.exe' }),
        scope,
        baseline,
        STARTED
      )
    ).toBe(true)
  })

  it('不跨游戏共用无目录约束的 Client-Win64-Shipping.exe', () => {
    const wuwaScope = deriveGameOwnershipScope({
      id: 'wuthering-waves',
      gamePath: 'D:\\WW\\Client\\Binaries\\Win64\\Client-Win64-Shipping.exe'
    })
    const baseline = new Set<number>()
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'Client-Win64-Shipping.exe', exePath: 'E:\\OtherGame\\Client-Win64-Shipping.exe' }),
        wuwaScope,
        baseline,
        STARTED
      )
    ).toBe(false)
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'Client-Win64-Shipping.exe', exePath: 'D:\\WW\\Client\\Binaries\\Win64\\Client-Win64-Shipping.exe' }),
        wuwaScope,
        baseline,
        STARTED
      )
    ).toBe(true)

    const zzzScope = deriveGameOwnershipScope({ id: 'zzz', gamePath: 'C:\\ZZZ\\ZenlessZoneZero.exe' })
    expect(
      isOwnedGameProcessCandidate(
        makeProc({ pid: 1, name: 'Client-Win64-Shipping.exe', exePath: 'C:\\ZZZ\\Client-Win64-Shipping.exe' }),
        zzzScope,
        baseline,
        STARTED
      )
    ).toBe(false)
  })
})

describe('resolveGameOwnership 归属判定', () => {
  const scope = customScope()

  it('0 个候选 → pending', () => {
    expect(
      resolveGameOwnership({
        scope,
        processes: [],
        baselinePids: [],
        startedAtMs: STARTED,
        expiresAt: EXPIRES,
        nowMs: STARTED + 1000
      })
    ).toEqual({ outcome: 'pending' })
  })

  it('唯一候选 → confirmed 并生成规范化指纹', () => {
    const p = makeProc({ pid: 200, name: 'GAME.EXE', exePath: 'c:/game/game.exe', creationTimeMs: STARTED + 500 })
    const res = resolveGameOwnership({
      scope,
      processes: [makeProc({ pid: 199, exePath: 'C:\\Other\\Game.exe' }), p],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000
    })
    expect(res.outcome).toBe('confirmed')
    if (res.outcome === 'confirmed') {
      expect(res.process.pid).toBe(200)
      expect(res.fingerprint).toEqual({
        pid: 200,
        processName: 'game.exe',
        exePath: 'c:\\game\\game.exe',
        creationTimeMs: STARTED + 500
      })
    }
  })

  it('>=2 个候选 → ambiguous abort', () => {
    const res = resolveGameOwnership({
      scope,
      processes: [
        makeProc({ pid: 201, exePath: 'C:\\Game\\Game.exe', creationTimeMs: STARTED }),
        makeProc({ pid: 202, exePath: 'C:\\Game\\Binaries\\Win64\\Game.exe', creationTimeMs: STARTED + 100 })
      ],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000
    })
    expect(res).toEqual({ outcome: 'aborted', reason: 'ambiguous' })
  })

  it('基线 PID 被排除；基线里已有同游戏实例不阻止确认新 PID', () => {
    const baseline = new Set<number>([100])
    const res = resolveGameOwnership({
      scope,
      processes: [
        makeProc({ pid: 100, creationTimeMs: STARTED - 500 }),
        makeProc({ pid: 200, creationTimeMs: STARTED + 100 })
      ],
      baselinePids: baseline,
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000
    })
    expect(res.outcome).toBe('confirmed')
    if (res.outcome === 'confirmed') expect(res.process.pid).toBe(200)

    const onlyBaseline = resolveGameOwnership({
      scope,
      processes: [makeProc({ pid: 100, creationTimeMs: STARTED - 500 })],
      baselinePids: baseline,
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000
    })
    expect(onlyBaseline).toEqual({ outcome: 'pending' })
  })

  it('pending 超时 → expired abort', () => {
    const before = resolveGameOwnership({
      scope,
      processes: [],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: EXPIRES - 1
    })
    expect(before).toEqual({ outcome: 'pending' })

    const atDeadline = resolveGameOwnership({
      scope,
      processes: [],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: EXPIRES
    })
    expect(atDeadline).toEqual({ outcome: 'aborted', reason: 'expired' })

    const hasCandidateButExpired = resolveGameOwnership({
      scope,
      processes: [makeProc({ pid: 200 })],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: EXPIRES + 1000
    })
    expect(hasCandidateButExpired).toEqual({ outcome: 'aborted', reason: 'expired' })
  })

  it('scope 无效时 fail-closed → invalid_scope', () => {
    const invalid = deriveGameOwnershipScope({ id: 'custom', gamePath: '' })
    const res = resolveGameOwnership({
      scope: invalid,
      processes: [makeProc({ pid: 200 })],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000
    })
    expect(res).toEqual({ outcome: 'aborted', reason: 'invalid_scope' })
  })

  it('directPid 匹配时优先确认（即使存在多个候选）', () => {
    const res = resolveGameOwnership({
      scope,
      processes: [
        makeProc({ pid: 201, creationTimeMs: STARTED }),
        makeProc({ pid: 301, creationTimeMs: STARTED + 50 })
      ],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000,
      directPid: 301
    })
    expect(res.outcome).toBe('confirmed')
    if (res.outcome === 'confirmed') expect(res.process.pid).toBe(301)
  })

  it('directPid 失配时回落到唯一/多候选规则', () => {
    const fallbackUnique = resolveGameOwnership({
      scope,
      processes: [makeProc({ pid: 201 })],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000,
      directPid: 999
    })
    expect(fallbackUnique.outcome).toBe('confirmed')
    if (fallbackUnique.outcome === 'confirmed') expect(fallbackUnique.process.pid).toBe(201)

    const fallbackAmbiguous = resolveGameOwnership({
      scope,
      processes: [makeProc({ pid: 201 }), makeProc({ pid: 202 })],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000,
      directPid: 999
    })
    expect(fallbackAmbiguous).toEqual({ outcome: 'aborted', reason: 'ambiguous' })

    const directTooOld = resolveGameOwnership({
      scope,
      processes: [
        makeProc({ pid: 301, creationTimeMs: STARTED - 10_000 }),
        makeProc({ pid: 302, creationTimeMs: STARTED })
      ],
      baselinePids: [],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000,
      directPid: 301
    })
    expect(directTooOld.outcome).toBe('confirmed')
    if (directTooOld.outcome === 'confirmed') expect(directTooOld.process.pid).toBe(302)

    const directInBaseline = resolveGameOwnership({
      scope,
      processes: [makeProc({ pid: 301 })],
      baselinePids: [301],
      startedAtMs: STARTED,
      expiresAt: EXPIRES,
      nowMs: STARTED + 1000,
      directPid: 301
    })
    expect(directInBaseline).toEqual({ outcome: 'pending' })
  })
})

describe('resolveOwnershipTimeoutMs 超时配置', () => {
  it('普通模式 90s，EFMI_OFFICIAL 180s 由调用方传入', () => {
    expect(resolveOwnershipTimeoutMs(undefined)).toBe(LAUNCH_CONFIRM_TIMEOUT_MS)
    expect(resolveOwnershipTimeoutMs('ZZMI')).toBe(LAUNCH_CONFIRM_TIMEOUT_MS)
    expect(resolveOwnershipTimeoutMs('EFMI_OFFICIAL')).toBe(LAUNCH_CONFIRM_TIMEOUT_EFMI_OFFICIAL_MS)
    expect(resolveOwnershipTimeoutMs('efmi_official')).toBe(180_000)
    expect(LAUNCH_CONFIRM_TIMEOUT_MS).toBe(90_000)
    expect(LAUNCH_CONFIRM_TIMEOUT_EFMI_OFFICIAL_MS).toBe(180_000)
  })
})

describe('进程身份比较（防 PID 复用）', () => {
  const fp = {
    pid: 500,
    processName: 'game.exe',
    exePath: 'C:\\Game\\Game.exe',
    creationTimeMs: STARTED
  }

  it('PID + 完整路径大小写不敏感 + 创建时间 ±1s 内视为同一进程', () => {
    expect(matchesProcessFingerprint(makeProc({ pid: 500 }), fp)).toBe(true)
    expect(
      matchesProcessFingerprint(
        makeProc({ pid: 500, name: 'GAME.EXE', exePath: 'c:/game/game.EXE', creationTimeMs: STARTED + 1000 }),
        fp
      )
    ).toBe(true)
    expect(
      matchesProcessFingerprint(makeProc({ pid: 500, creationTimeMs: STARTED - 1000 }), fp)
    ).toBe(true)
    expect(toProcessFingerprint(makeProc({ pid: 500, name: 'Game.exe', exePath: 'C:/Game/Game.exe' }))).toEqual(fp)
  })

  it('PID 被复用导致创建时间或路径不同 → 不匹配', () => {
    expect(
      matchesProcessFingerprint(makeProc({ pid: 500, creationTimeMs: STARTED + 1001 }), fp)
    ).toBe(false)
    expect(
      matchesProcessFingerprint(makeProc({ pid: 500, creationTimeMs: STARTED - 1001 }), fp)
    ).toBe(false)
    expect(
      matchesProcessFingerprint(makeProc({ pid: 500, exePath: 'C:\\Other\\Game.exe' }), fp)
    ).toBe(false)
    expect(matchesProcessFingerprint(makeProc({ pid: 501 }), fp)).toBe(false)
    expect(
      matchesProcessFingerprint(makeProc({ pid: 500, name: 'Other.exe', exePath: 'C:\\Game\\Other.exe' }), fp)
    ).toBe(false)
  })

  it('不可访问 / 空路径 / 缺失快照一律不匹配（fail-closed）', () => {
    expect(matchesProcessFingerprint(makeProc({ pid: 500, accessible: false }), fp)).toBe(false)
    expect(matchesProcessFingerprint(makeProc({ pid: 500, exePath: '' }), fp)).toBe(false)
    expect(matchesProcessFingerprint(null, fp)).toBe(false)
    expect(matchesProcessFingerprint(makeProc({ pid: 500 }), null)).toBe(false)
  })

  it('processNames 白名单不受 gamePath basename 影响（已知游戏）', () => {
    const scope = deriveGameOwnershipScope({ id: 'zzz', gamePath: 'D:\\Games\\ZZZ\\notepad.exe' })
    expect(scope.valid).toBe(true)
    expect(scope.processNames).toEqual(['zenlesszonezero.exe', 'zenlesszonezero_data.exe', 'zzz.exe'])
  })

  it('normalizeWindowsPath 处理前缀、.. 与尾部反斜杠', () => {
    expect(normalizeWindowsPath('\\\\?\\C:\\Game\\..\\Game\\Game.exe')).toBe('C:\\Game\\Game.exe')
    expect(normalizeWindowsPath('\\\\?\\UNC\\server\\share\\Game.exe')).toBe('\\\\server\\share\\Game.exe')
    expect(normalizeWindowsPath('C:/Game/')).toBe('C:\\Game')
  })

  it('classifyProcessFingerprint：present / absent / replaced / unverifiable', () => {
    expect(classifyProcessFingerprint([makeProc({ pid: 500 })], fp)).toBe('present')
    expect(classifyProcessFingerprint([makeProc({ pid: 501 })], fp)).toBe('absent')
    expect(classifyProcessFingerprint([], fp)).toBe('absent')
    expect(classifyProcessFingerprint([makeProc({ pid: 500, accessible: false })], fp)).toBe('unverifiable')
    expect(classifyProcessFingerprint([makeProc({ pid: 500, exePath: 'C:\\Other\\Game.exe' })], fp)).toBe('replaced')
    expect(
      classifyProcessFingerprint([makeProc({ pid: 500, creationTimeMs: STARTED + 5000 })], fp)
    ).toBe('replaced')
    expect(classifyProcessFingerprint(null, fp)).toBe('unverifiable')
    expect(classifyProcessFingerprint([makeProc({ pid: 500 })], null)).toBe('unverifiable')
    // 严格匹配函数仍对不可访问返回 false
    expect(matchesProcessFingerprint(makeProc({ pid: 500, accessible: false }), fp)).toBe(false)
  })
})
