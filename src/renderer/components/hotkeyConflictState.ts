import type { HotkeyConflictReport } from '../../core/types'

export interface HotkeyConflictState {
  activeGameId?: string
  report: HotkeyConflictReport | null
  scannedFingerprint: string
  scanning: boolean
  errorMsg: string | null
}

/**
 * 扫描竞态必须按「游戏 + 序号」双条件收敛：
 * 只清报告不复位 scanning，会让切到新游戏后永久停在加载中；
 * 只比序号不比游戏，则旧游戏迟到的结果会写进新游戏。
 */
export type HotkeyConflictAction =
  | { type: 'SWITCH_GAME'; gameId?: string; nextSeq: number }
  | { type: 'SCAN_START' }
  | {
      type: 'SCAN_SUCCESS'
      gameId?: string
      report: HotkeyConflictReport | null
      fingerprint: string
      errorMsg?: string | null
    }
  | { type: 'SCAN_ERROR'; gameId?: string; errorMsg: string }
  | { type: 'RESET' }

export function createInitialHotkeyConflictState(
  activeGameId?: string
): HotkeyConflictState {
  return {
    activeGameId,
    report: null,
    scannedFingerprint: '',
    scanning: false,
    errorMsg: null
  }
}

export function hotkeyConflictReducer(
  state: HotkeyConflictState,
  action: HotkeyConflictAction
): HotkeyConflictState {
  switch (action.type) {
    case 'SWITCH_GAME': {
      if (state.activeGameId === action.gameId) return state
      return {
        activeGameId: action.gameId,
        report: null,
        scannedFingerprint: '',
        scanning: false,
        errorMsg: null
      }
    }

    case 'SCAN_START':
      return { ...state, scanning: true, errorMsg: null }

    case 'SCAN_SUCCESS': {
      if (action.gameId !== state.activeGameId) return state
      return {
        ...state,
        scanning: false,
        report: action.report,
        scannedFingerprint: action.report ? action.fingerprint : '',
        errorMsg: action.errorMsg ?? null
      }
    }

    case 'SCAN_ERROR': {
      if (action.gameId !== state.activeGameId) return state
      return { ...state, scanning: false, errorMsg: action.errorMsg }
    }

    case 'RESET':
      return { ...state, report: null, scannedFingerprint: '', errorMsg: null }

    default:
      return state
  }
}

export function shouldStartHotkeyScan(
  isOpen: boolean,
  state: HotkeyConflictState,
  activeGameId?: string
): boolean {
  return (
    isOpen &&
    state.activeGameId === activeGameId &&
    !state.report &&
    !state.scanning &&
    !state.errorMsg
  )
}
