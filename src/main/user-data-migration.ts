import fs from 'fs'
import path from 'path'

export const USER_DATA_MIGRATION_MARKER = 'migration-from-qaqmanager.json'

const CONFIG_FILES = [
  'config.json',
  'config.json.bak',
  'presets.json',
  'presets.json.bak'
]

export interface UserDataMigrationResult {
  migrated: boolean
  sourceExists: boolean
  targetDir: string
  copied: string[]
  skipped: string[]
  error?: string
}

function copyFileIfMissing(source: string, target: string): boolean {
  if (!fs.existsSync(source) || fs.existsSync(target)) return false
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = `${target}.migrating-${process.pid}`
  try {
    fs.copyFileSync(source, temp)
    fs.renameSync(temp, target)
    return true
  } catch (err) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp) } catch { /* ignore */ }
    throw err
  }
}

/**
 * 只迁移应用自有文件，不复制旧 Chromium/GPU 缓存、Local Storage、market cache 和 images。
 * 目标文件已存在时不覆盖，保证重复启动和用户手工恢复都不会被迁移流程反向覆盖。
 */
export function migrateLegacyUserData(options: {
  sourceDir: string
  targetDir: string
  now?: Date
}): UserDataMigrationResult {
  const { sourceDir, targetDir } = options
  const copied: string[] = []
  const skipped: string[] = []
  const result: UserDataMigrationResult = {
    migrated: false,
    sourceExists: fs.existsSync(sourceDir),
    targetDir,
    copied,
    skipped
  }

  if (!result.sourceExists) return result

  try {
    fs.mkdirSync(targetDir, { recursive: true })
    const markerPath = path.join(targetDir, USER_DATA_MIGRATION_MARKER)
    if (fs.existsSync(markerPath)) {
      result.migrated = true
      return result
    }

    const hasRelevantSource =
      CONFIG_FILES.some((name) => fs.existsSync(path.join(sourceDir, name))) ||
      fs.existsSync(path.join(sourceDir, 'fix'))
    if (!hasRelevantSource) return result

    const sourceFixDir = path.join(sourceDir, 'fix')
    const targetFixDir = path.join(targetDir, 'fix')
    if (fs.existsSync(sourceFixDir)) {
      fs.mkdirSync(targetFixDir, { recursive: true })
      for (const entry of fs.readdirSync(sourceFixDir, { withFileTypes: true })) {
        const sourcePath = path.join(sourceFixDir, entry.name)
        const targetPath = path.join(targetFixDir, entry.name)
        if (entry.isDirectory()) {
          copyTreeRelative(sourcePath, targetPath, sourceFixDir, copied, skipped)
        } else if (entry.isFile()) {
          if (copyFileIfMissing(sourcePath, targetPath)) {
            copied.push(path.join('fix', entry.name))
          } else {
            skipped.push(path.join('fix', entry.name))
          }
        }
      }
    }

    // 配置最后落盘：fix/ 复制失败时目标仍没有 config，ConfigStore 会安全回退旧目录。
    for (const name of CONFIG_FILES) {
      const source = path.join(sourceDir, name)
      const target = path.join(targetDir, name)
      if (copyFileIfMissing(source, target)) copied.push(name)
      else if (fs.existsSync(source)) skipped.push(name)
    }

    fs.writeFileSync(
      markerPath,
      JSON.stringify({
        version: 1,
        sourceDir,
        migratedAt: (options.now || new Date()).toISOString()
      }, null, 2),
      'utf8'
    )
    result.migrated = true
    return result
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err)
    return result
  }
}

function copyTreeRelative(
  sourceDir: string,
  targetDir: string,
  sourceRoot: string,
  copied: string[],
  skipped: string[]
) {
  if (!fs.existsSync(sourceDir)) return
  fs.mkdirSync(targetDir, { recursive: true })
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name)
    const targetPath = path.join(targetDir, entry.name)
    if (entry.isDirectory()) {
      copyTreeRelative(sourcePath, targetPath, sourceRoot, copied, skipped)
    } else if (entry.isFile()) {
      const relative = path.join('fix', path.relative(sourceRoot, sourcePath))
      if (copyFileIfMissing(sourcePath, targetPath)) copied.push(relative)
      else skipped.push(relative)
    }
  }
}
