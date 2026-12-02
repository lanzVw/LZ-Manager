export interface MoveCharacterSources {
  roster?: Array<{ id?: string; name?: string }> | null
  mods?: Array<{ characterName?: string }> | null
  avatars?: Record<string, string> | null
  currentCharacter: string
}

/**
 * 移动弹窗的角色候选不能只看「已有 Mod / 已有头像」的角色：
 * 角色库里刚新增、尚未安装 Mod 的形态也必须能作为移动目标。
 */
export const buildMoveCharacterCandidates = ({
  roster,
  mods,
  avatars,
  currentCharacter
}: MoveCharacterSources): string[] => {
  const names = new Set<string>()
  const current = String(currentCharacter || '').trim()

  const add = (raw: unknown) => {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name && name !== current) names.add(name)
  }

  for (const character of roster || []) {
    if (character?.id === 'all') continue
    add(character?.name)
  }
  for (const mod of mods || []) add(mod?.characterName)
  for (const name of Object.keys(avatars || {})) add(name)

  return Array.from(names).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
}
