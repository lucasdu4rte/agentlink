import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import skillContent from '../../../../skill/pr-review-exchange/SKILL.md' with { type: 'text' }
import type { Deps } from '../deps'
import { CliError, UsageError } from '../errors'
import { parseCommand, requirePositionals } from './args'

const USAGE = 'Uso: agentlink skill install [--force]'
const SKILL_NAME = 'pr-review-exchange'

export function skillTargetDir(home: string): string {
  return join(home, '.claude', 'skills', SKILL_NAME)
}

export async function skill(args: string[], deps: Deps, home: string = homedir()): Promise<void> {
  const { positionals, values } = parseCommand(args, { force: { type: 'boolean' } }, USAGE)
  const [action] = requirePositionals(positionals, 1, USAGE)
  if (action !== 'install') throw new UsageError(USAGE)

  const targetDir = skillTargetDir(home)
  const target = join(targetDir, 'SKILL.md')
  const modified = existsSync(target) && readFileSync(target, 'utf8') !== skillContent
  if (modified && !values.force) {
    throw new CliError(`Já existe uma skill modificada em ${target}. Use --force para sobrescrever.`)
  }
  mkdirSync(targetDir, { recursive: true })
  writeFileSync(target, skillContent)
  deps.stdout(`Skill instalada em ${target}.`)
}
