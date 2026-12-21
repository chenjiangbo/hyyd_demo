import { randomUUID } from 'crypto'
import { existsSync, readFileSync, renameSync } from 'fs'

export function readSubscriptionFile(path: string): { value: unknown; backupPath?: string } {
  if (!existsSync(path)) return { value: [] }
  const content = readFileSync(path, 'utf8')
  try {
    return { value: JSON.parse(content) as unknown }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    const backupPath = `${path}.corrupt-${randomUUID()}`
    renameSync(path, backupPath)
    return { value: [], backupPath }
  }
}
