import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../../..')
const ENTRY = join(ROOT, 'packages/cli/src/main.ts')
const OUT_DIR = resolve(import.meta.dir, '../src-tauri/binaries')

const BUN_TARGETS: Record<string, string> = {
  'aarch64-apple-darwin': 'bun-darwin-arm64',
  'x86_64-apple-darwin': 'bun-darwin-x64',
  'x86_64-pc-windows-msvc': 'bun-windows-x64',
  'x86_64-unknown-linux-gnu': 'bun-linux-x64',
}

async function hostTriple(): Promise<string> {
  const output = await new Response(Bun.spawn(['rustc', '-vV']).stdout).text()
  const line = output.split('\n').find((text) => text.startsWith('host: '))
  if (line === undefined) throw new Error('rustc -vV did not report a host triple')
  return line.slice('host: '.length).trim()
}

const triple = process.argv[2] ?? (await hostTriple())
const bunTarget = BUN_TARGETS[triple]
if (bunTarget === undefined) throw new Error(`no bun target for ${triple}`)
const extension = triple.includes('windows') ? '.exe' : ''
mkdirSync(OUT_DIR, { recursive: true })
const outfile = join(OUT_DIR, `agentlink-${triple}${extension}`)
const child = Bun.spawn(['bun', 'build', ENTRY, '--compile', `--target=${bunTarget}`, '--outfile', outfile], { cwd: ROOT, stdout: 'inherit', stderr: 'inherit' })
if ((await child.exited) !== 0) process.exit(1)
console.log(outfile)
