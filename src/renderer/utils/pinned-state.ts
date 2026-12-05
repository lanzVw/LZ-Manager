import { remapPinnedMods, type ModRename } from './mods-patch'

export const PINNED_MODS_KEY = 'lz-overlay-pinned-mods'
export const PINNED_CHARACTERS_KEY = 'lz-pinned-characters'
export type PinMap = Record<string, boolean>

export function readPins(key: string): PinMap {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

export function readModPins(): PinMap {
  try {
    if (localStorage.getItem(PINNED_MODS_KEY) === null) {
      const legacy = localStorage.getItem('lz-marked-mods')
      if (legacy) {
        localStorage.setItem(PINNED_MODS_KEY, legacy)
        localStorage.removeItem('lz-marked-mods')
      }
    }
  } catch (_) {}
  return readPins(PINNED_MODS_KEY)
}

export function writeModPins(pins: PinMap): PinMap {
  try { localStorage.setItem(PINNED_MODS_KEY, JSON.stringify(pins)) } catch (_) {}
  return pins
}

export function toggleModPin(path: string): PinMap {
  const pins = readModPins()
  if (pins[path]) delete pins[path]
  else pins[path] = true
  return writeModPins(pins)
}

export function migrateModPins(renames: ModRename[]): PinMap {
  return writeModPins(remapPinnedMods(readModPins(), renames))
}

export function removeModPin(path: string): PinMap {
  const pins = readModPins()
  delete pins[path]
  return writeModPins(pins)
}

export function readCharacterPins(): Record<string, PinMap> {
  try {
    const value = JSON.parse(localStorage.getItem(PINNED_CHARACTERS_KEY) || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

export function toggleCharacterPin(game: string, name: string): Record<string, PinMap> {
  const pins = readCharacterPins()
  const current = { ...(pins[game] || {}) }
  if (current[name]) delete current[name]
  else current[name] = true
  pins[game] = current
  try { localStorage.setItem(PINNED_CHARACTERS_KEY, JSON.stringify(pins)) } catch (_) {}
  return pins
}

export function sortPinned<T>(items: T[], isPinned: (item: T) => boolean): T[] {
  return [...items].sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)))
}
