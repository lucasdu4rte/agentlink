import { isMessageId } from '@agentlink/protocol'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { UsageError } from '../errors'

export function parseCommand<const Options extends ParseArgsOptionsConfig>(args: string[], options: Options, usage: string) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true })
  } catch (error) {
    throw new UsageError(`${error instanceof Error ? error.message : String(error)}\n${usage}`)
  }
}

export function requirePositionals(positionals: string[], count: number, usage: string): string[] {
  if (positionals.length !== count) throw new UsageError(usage)
  return positionals
}

export function requireMessageIdArgument(positionals: string[], usage: string): string {
  const [value] = requirePositionals(positionals, 1, usage) as [string]
  if (!isMessageId(value)) throw new UsageError(`O id informado não é válido (esperado um id de 26 caracteres).\n${usage}`)
  return value
}
