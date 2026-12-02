import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
const ENTRY = join(ROOT, 'packages/cli/src/main.ts')
const OUT_DIR = join(ROOT, 'dist')

export interface BuildTarget {
  bunTarget: string
  outfile: string
}

export const TARGETS: BuildTarget[] = [
  { bunTarget: 'bun-darwin-arm64', outfile: 'agentlink-darwin-arm64' },
  { bunTarget: 'bun-darwin-x64', outfile: 'agentlink-darwin-x64' },
  { bunTarget: 'bun-linux-x64', outfile: 'agentlink-linux-x64' },
  { bunTarget: 'bun-linux-arm64', outfile: 'agentlink-linux-arm64' },
  { bunTarget: 'bun-windows-x64', outfile: 'agentlink-windows-x64.exe' },
]

export function hostTarget(): BuildTarget | undefined {
  const bunTarget = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
  return TARGETS.find((target) => target.bunTarget === bunTarget)
}

export async function build(target: BuildTarget): Promise<string> {
  const outfile = join(OUT_DIR, target.outfile)
  const child = Bun.spawn(['bun', 'build', ENTRY, '--compile', `--target=${target.bunTarget}`, '--outfile', outfile], {
    cwd: ROOT,
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if ((await child.exited) !== 0) throw new Error(`build failed for ${target.bunTarget}`)
  return outfile
}

async function main(): Promise<void> {
  const onlyHost = process.argv.includes('--host')
  const host = hostTarget()
  if (onlyHost && host === undefined) throw new Error(`unsupported platform: ${process.platform}-${process.arch}`)
  for (const target of onlyHost ? [host!] : TARGETS) console.log(await build(target))
}

if (import.meta.main) await main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
