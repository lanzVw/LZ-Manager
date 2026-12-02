import type { ModStorageEntry, ModStorageReport } from '../../core/types'

export interface StorageHealthState {
  activeGameId?: string
  scanSeq: number
  deleteSeq: number
  scanning: boolean
  deleting: boolean
  report: ModStorageReport | null
  scannedFingerprint: string
  errorMsg: string | null
  mutatedSinceScan: boolean
  deletedPaths: Record<string, boolean>
  deleteTarget: ModStorageEntry | null
}

export type StorageHealthAction =
  | {
      type: 'SWITCH_GAME'
      gameId?: string
      nextScanSeq: number
      nextDeleteSeq: number
    }
  | {
      type: 'SCAN_START'
      seq: number
      gameId?: string
    }
  | {
      type: 'SCAN_SUCCESS'
      seq: number
      gameId?: string
      report: ModStorageReport
      fingerprint: string
    }
  | {
      type: 'SCAN_ERROR'
      seq: number
      gameId?: string
      errorMsg: string
      clearReport?: boolean
    }
  | {
      type: 'OPEN_DELETE_CONFIRM'
      entry: ModStorageEntry
    }
  | {
      type: 'CLOSE_DELETE_CONFIRM'
    }
  | {
      type: 'DELETE_START'
      delSeq: number
      scanSeq: number
      gameId?: string
    }
  | {
      type: 'DELETE_SUCCESS'
      delSeq: number
      scanSeq: number
      gameId?: string
      fullPath: string
    }
  | {
      type: 'DELETE_ERROR'
      delSeq: number
      gameId?: string
    }

export function createInitialStorageHealthState(activeGameId?: string): StorageHealthState {
  return {
    activeGameId,
    scanSeq: 0,
    deleteSeq: 0,
    scanning: false,
    deleting: false,
    report: null,
    scannedFingerprint: '',
    errorMsg: null,
    mutatedSinceScan: false,
    deletedPaths: {},
    deleteTarget: null
  }
}

export function storageHealthReducer(
  state: StorageHealthState,
  action: StorageHealthAction
): StorageHealthState {
  switch (action.type) {
    case 'SWITCH_GAME': {
      if (state.activeGameId === action.gameId) return state
      return {
        activeGameId: action.gameId,
        scanSeq: action.nextScanSeq,
        deleteSeq: action.nextDeleteSeq,
        scanning: false,
        deleting: false,
        report: null,
        scannedFingerprint: '',
        errorMsg: null,
        mutatedSinceScan: false,
        deletedPaths: {},
        deleteTarget: null
      }
    }

    case 'SCAN_START': {
      if (state.activeGameId !== action.gameId) return state
      return {
        ...state,
        scanSeq: action.seq,
        deleteSeq: state.deleteSeq + 1,
        scanning: true,
        errorMsg: null,
        deleteTarget: null
      }
    }

    case 'SCAN_SUCCESS': {
      if (action.seq !== state.scanSeq || action.gameId !== state.activeGameId) {
        return state
      }
      return {
        ...state,
        scanning: false,
        report: action.report,
        scannedFingerprint: action.fingerprint,
        errorMsg: null,
        mutatedSinceScan: false,
        deletedPaths: {},
        deleteTarget: null
      }
    }

    case 'SCAN_ERROR': {
      if (action.seq !== state.scanSeq || action.gameId !== state.activeGameId) {
        return state
      }
      return {
        ...state,
        scanning: false,
        report: action.clearReport ? null : state.report,
        errorMsg: action.errorMsg
      }
    }

    case 'OPEN_DELETE_CONFIRM': {
      if (state.scanning || state.deleting) return state
      return {
        ...state,
        deleteTarget: action.entry
      }
    }

    case 'CLOSE_DELETE_CONFIRM': {
      if (state.deleting) return state
      return {
        ...state,
        deleteTarget: null
      }
    }

    case 'DELETE_START': {
      if (
        state.activeGameId !== action.gameId ||
        state.scanSeq !== action.scanSeq ||
        state.scanning ||
        state.deleting
      ) {
        return state
      }
      return {
        ...state,
        deleteSeq: action.delSeq,
        deleting: true
      }
    }

    case 'DELETE_SUCCESS': {
      if (
        action.delSeq !== state.deleteSeq ||
        action.scanSeq !== state.scanSeq ||
        action.gameId !== state.activeGameId
      ) {
        return state
      }
      return {
        ...state,
        deleting: false,
        deleteTarget: null,
        mutatedSinceScan: true,
        deletedPaths: {
          ...state.deletedPaths,
          [action.fullPath]: true
        }
      }
    }

    case 'DELETE_ERROR': {
      if (action.delSeq !== state.deleteSeq || action.gameId !== state.activeGameId) {
        return state
      }
      return {
        ...state,
        deleting: false
      }
    }

    default:
      return state
  }
}

export function shouldStartInitialScan(
  isOpen: boolean,
  state: StorageHealthState,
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

export function normalizeModPathKey(fullPath: string): string {
  return String(fullPath || '').replace(/[\\/]+/g, '/').toLowerCase()
}

export function buildLiveModPathSet(modsData: Record<string, any[]>): Set<string> {
  const set = new Set<string>()
  for (const mods of Object.values(modsData || {})) {
    for (const m of mods || []) {
      if (m?.fullPath) {
        set.add(normalizeModPathKey(m.fullPath))
      }
    }
  }
  return set
}

export function computeModsFingerprint(modsData: Record<string, any[]>, gameId?: string): string {
  const parts: string[] = [gameId || '']
  const chars = Object.keys(modsData || {}).sort()
  for (const charName of chars) {
    const mods = modsData[charName] || []
    for (const m of mods) {
      parts.push(`${charName}::${m.fullPath}::${m.enabled ? 1 : 0}::${m.mtime || 0}`)
    }
  }
  return parts.join('|')
}
