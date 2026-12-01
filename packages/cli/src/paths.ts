import { homedir } from 'node:os'
import { join, win32 } from 'node:path'

export function dataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.AGENTLINK_HOME) return env.AGENTLINK_HOME
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'agentlink')
  if (platform === 'win32') return win32.join(env.APPDATA ?? win32.join(homedir(), 'AppData', 'Roaming'), 'agentlink')
  return join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'agentlink')
}
