import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadConfig, saveConfig } from '../packages/cli/src/config'
import { acquireLock } from '../packages/cli/src/lock'
import { RelayClient } from '../packages/cli/src/relay-client'
import { createSecretStore, loadDeviceKeys } from '../packages/cli/src/secrets'
import { build, hostTarget } from './build'

const ROOT = resolve(import.meta.dir, '..')
const RELAY_DIR = join(ROOT, 'packages/relay')
const FAKE_GH = join(import.meta.dir, 'fixtures/fake-gh.ts')
const FAKE_RUNNER = join(import.meta.dir, 'fixtures/fake-runner.ts')
const INVITE_SECRET = 'e2e-invite-secret'
const ADMIN_SECRET = 'e2e-admin-secret'
const REVIEW_TIMEOUT_MS = 10_000
const SCAN_TIMEOUT_MS = 25_000
const ORG = 'labflix'
const FOREIGN_COMMAND_REFUSAL = 'Este comando não pode ser executado pelo agente revisor.'
const LEAK_CANARY = 'e2e-token-that-must-not-reach-the-runner'
const TOKEN_ENV = { GH_TOKEN: LEAK_CANARY, GITHUB_TOKEN: LEAK_CANARY }
const FAKE_DIFF = 'diff --git a/src/app.ts b/src/app.ts\n-const total = 1\n+const total = 2'
const LEAKED_SECRET_FILES_SKIPPED = ['config.toml']

class AssertionFailure extends Error {}

function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) throw new AssertionFailure(`${name}${detail === '' ? '' : `\n${detail}`}`)
  console.log(`  ok  ${name}`)
}

interface Result {
  code: number
  stdout: string
  stderr: string
}

interface Background {
  output(): string
  exited: Promise<number>
  write(text: string): void
  stop(): Promise<void>
}

type Side = 'lucas' | 'luis'

const cleanups: Array<() => Promise<void> | void> = []
let cleaningUp = false

async function cleanup(): Promise<void> {
  if (cleaningUp) return
  cleaningUp = true
  for (const task of cleanups.reverse()) {
    try {
      await task()
    } catch (error) {
      console.error(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, fetch: () => new Response('') })
  const { port } = server
  await server.stop(true)
  return port as number
}

async function waitFor<T>(description: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, intervalMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new AssertionFailure(`timed out after ${timeoutMs} ms waiting for ${description}`)
    await Bun.sleep(intervalMs)
  }
}

function collect(stream: ReadableStream<Uint8Array> | undefined, into: string[]): void {
  if (stream === undefined) return
  void (async () => {
    const decoder = new TextDecoder()
    try {
      for await (const chunk of stream) into.push(decoder.decode(chunk, { stream: true }))
    } catch {}
  })()
}

function groupKill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {}
}

async function main(): Promise<void> {
  if (process.platform === 'win32') throw new Error('the end-to-end run needs a POSIX shell for its test doubles')
  const target = hostTarget()
  if (target === undefined) throw new Error(`unsupported platform: ${process.platform}-${process.arch}`)
  console.log('building the cli binary')
  const binary = await build(target)

  const workspace = mkdtempSync(join(tmpdir(), 'agentlink-e2e-'))
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }))
  const homes: Record<Side, string> = { lucas: join(workspace, 'lucas'), luis: join(workspace, 'luis') }
  const ghDir = join(workspace, 'gh')
  const binDir = join(workspace, 'bin')
  mkdirSync(join(ghDir, 'prs'), { recursive: true })
  mkdirSync(binDir)

  const writeExecutable = (name: string, script: string): string => {
    const path = join(binDir, name)
    writeFileSync(path, `#!/bin/sh\n${script}\n`)
    chmodSync(path, 0o755)
    return path
  }
  const fakeGhBin = writeExecutable('fake-gh', `exec "${process.execPath}" "${FAKE_GH}" "$@"`)
  const notificationsPath = join(ghDir, 'notifications.log')
  writeExecutable('osascript', `echo "$*" >> "${notificationsPath}"`)
  const awaitingNotifications = (pull: number): number =>
    existsSync(notificationsPath)
      ? readFileSync(notificationsPath, 'utf8').split('\n').filter((line) => line.includes('aguardando você') && line.includes(`/pull/${pull}`)).length
      : 0

  const baseEnv: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith('AGENTLINK_') && name !== 'GH_TOKEN' && name !== 'GITHUB_TOKEN') baseEnv[name] = value
  }
  const envFor = (side: Side, extra: Record<string, string> = {}): Record<string, string> => ({
    ...baseEnv,
    PATH: `${binDir}:${baseEnv.PATH ?? ''}`,
    AGENTLINK_HOME: homes[side],
    AGENTLINK_SECRET_STORE: 'file',
    AGENTLINK_GH_BIN: fakeGhBin,
    AGENTLINK_INVITE: INVITE_SECRET,
    FAKE_GH_DIR: ghDir,
    ...extra,
  })

  const agentlink = async (side: Side, args: string[], options: { stdin?: string; env?: Record<string, string> } = {}): Promise<Result> => {
    const child = Bun.spawn([binary, ...args], {
      env: envFor(side, options.env),
      stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { code, stdout, stderr }
  }

  const background = (side: Side, args: string[], extraEnv: Record<string, string> = {}): Background => {
    const chunks: string[] = []
    const child = Bun.spawn([binary, ...args], { env: envFor(side, extraEnv), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    collect(child.stdout, chunks)
    collect(child.stderr, chunks)
    const handle: Background = {
      output: () => chunks.join(''),
      exited: child.exited,
      write: (text) => {
        child.stdin.write(text)
        child.stdin.flush()
      },
      stop: async () => {
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
        await child.exited
        clearTimeout(timer)
      },
    }
    cleanups.push(() => handle.stop())
    return handle
  }

  const relayPort = await freePort()
  const inspectorPort = await freePort()
  const relayUrl = `http://127.0.0.1:${relayPort}`
  const wranglerBin = [join(RELAY_DIR, 'node_modules/.bin/wrangler'), join(ROOT, 'node_modules/.bin/wrangler')].find(existsSync)
  if (wranglerBin === undefined) throw new Error('wrangler is not installed; run `bun install`')
  console.log(`starting the relay on ${relayUrl}`)
  const relayLog: string[] = []
  const relay = Bun.spawn(
    [
      wranglerBin,
      'dev',
      '--ip',
      '127.0.0.1',
      '--port',
      String(relayPort),
      '--inspector-port',
      String(inspectorPort),
      '--persist-to',
      join(workspace, 'relay-state'),
      '--show-interactive-dev-session=false',
    ],
    {
      cwd: RELAY_DIR,
      env: { ...baseEnv, INVITE_SECRET, ADMIN_SECRET, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true,
    },
  )
  collect(relay.stdout, relayLog)
  collect(relay.stderr, relayLog)
  cleanups.push(async () => {
    groupKill(relay.pid, 'SIGTERM')
    const timer = setTimeout(() => groupKill(relay.pid, 'SIGKILL'), 5_000)
    await relay.exited
    clearTimeout(timer)
    groupKill(relay.pid, 'SIGKILL')
  })
  try {
    await waitFor(
      'the relay to answer',
      async () => (await fetch(`${relayUrl}/v1/mailboxes/probe`).then(() => true).catch(() => undefined)) || undefined,
      60_000,
      300,
    )
  } catch (error) {
    throw new AssertionFailure(`${error instanceof Error ? error.message : String(error)}\n${relayLog.join('')}`)
  }

  const callsPath = join(ghDir, 'calls.jsonl')
  const ghCalls = (): Array<Record<string, unknown>> =>
    existsSync(callsPath)
      ? readFileSync(callsPath, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  const reviewCalls = (pull: number) => ghCalls().filter((call) => call.kind === 'api' && call.endpoint === `repos/${ORG}/api/pulls/${pull}/reviews`)
  const addPr = (number: number, fixture: { author: string; baseRefName: string; headRefOid: string }): void => {
    writeFileSync(join(ghDir, 'prs', `${number}.json`), JSON.stringify({ state: 'OPEN', statusCheckRollup: [], ...fixture }))
  }
  const prUrl = (number: number): string => `https://github.com/${ORG}/api/pull/${number}`
  const history = async (side: Side): Promise<Array<Record<string, string>>> => JSON.parse((await agentlink(side, ['history', '--json'])).stdout) as Array<Record<string, string>>
  const sendRequest = async (number: number): Promise<string> => {
    const sent = await agentlink('lucas', ['send', 'luis', 'review-request', '--pr', prUrl(number)])
    const id = /Enviado (\w{26}) para luis/.exec(sent.stdout)?.[1]
    if (sent.code !== 0 || id === undefined) throw new AssertionFailure(`send failed: ${sent.stdout}${sent.stderr}`)
    return id
  }

  console.log('1. init and pairing')
  for (const side of ['lucas', 'luis'] as const) {
    const initialised = await agentlink(side, ['init', side, '--relay', relayUrl])
    check(`${side} init`, initialised.code === 0, initialised.stdout + initialised.stderr)
  }
  const creating = background('lucas', ['pair', 'create'])
  const code = await waitFor('the pairing code', () => /Código de pareamento: (\d{6})/.exec(creating.output())?.[1], 10_000)
  const joined = await agentlink('luis', ['pair', 'join', 'lucas', code], { stdin: 'lucas-gh\n' })
  check('luis pair join', joined.code === 0, joined.stdout + joined.stderr)
  await waitFor('lucas to ask for the peer GitHub login', () => (creating.output().includes('Login do GitHub de luis') ? true : undefined), 20_000)
  creating.write('luis-gh\n')
  check('lucas pair create finishes', (await creating.exited) === 0, creating.output())
  const fingerprintOf = (text: string): string | undefined => /Fingerprint: (.+)/.exec(text)?.[1]?.trim()
  const lucasFingerprint = fingerprintOf(creating.output())
  const luisFingerprint = fingerprintOf(joined.stdout)
  check('both sides print the same fingerprint', lucasFingerprint !== undefined && lucasFingerprint === luisFingerprint, `${lucasFingerprint} vs ${luisFingerprint}`)
  check('the fingerprint has six groups of five digits', /^\d{5}( \d{5}){5}$/.test(lucasFingerprint ?? ''), String(lucasFingerprint))
  const luisStatus = await agentlink('luis', ['status'])
  check('status shows the same fingerprint for the peer', luisStatus.stdout.includes(`lucas (GitHub: lucas-gh) fingerprint ${lucasFingerprint}`), luisStatus.stdout)

  const runnerRecords = join(workspace, 'runner-records.jsonl')
  const approvingRunner = [process.execPath, FAKE_RUNNER, 'approve', runnerRecords]
  const useRunner = (command: string[]): void => saveConfig(homes.luis, { ...loadConfig(homes.luis), runner: { command } })
  const luisConfig = loadConfig(homes.luis)
  saveConfig(homes.luis, { ...luisConfig, github: { ...luisConfig.github, allowedOrgs: [ORG] }, runner: { command: approvingRunner } })
  const runnerRuns = (): Array<{ tokens: string[]; agentVariables: string[]; cwdEntries: string[]; prompt: string }> =>
    existsSync(runnerRecords) ? readFileSync(runnerRecords, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line)) : []
  const headOf = (number: number): string => String(number).padStart(40, 'a')
  addPr(101, { author: 'lucas-gh', baseRefName: 'dev', headRefOid: headOf(101) })
  addPr(102, { author: 'lucas-gh', baseRefName: 'production', headRefOid: headOf(102) })
  addPr(103, { author: 'mallory', baseRefName: 'dev', headRefOid: headOf(103) })
  addPr(104, { author: 'lucas-gh', baseRefName: 'dev', headRefOid: headOf(104) })
  addPr(105, { author: 'lucas-gh', baseRefName: 'dev', headRefOid: headOf(105) })

  console.log('2. automatic review while the watch runs')
  let watching = background('luis', ['watch'], TOKEN_ENV)
  await waitFor('the watch to connect', () => (watching.output().includes('Conectado ao relay como luis') ? true : undefined), 15_000)
  const firstId = await sendRequest(101)
  const approval = await waitFor(
    'the APPROVE review',
    () => reviewCalls(101).find((call) => call.event === 'APPROVE'),
    REVIEW_TIMEOUT_MS,
  )
  check('the watch publishes an APPROVE bound to the head commit', approval.commit_id === headOf(101), JSON.stringify(approval))
  check('the approval carries the agent prefix', String(approval.body).startsWith('[review por agente]'), String(approval.body))
  const [firstRun] = runnerRuns()
  check('the runner got the PR data on stdin', firstRun !== undefined && firstRun.prompt.includes(prUrl(101)) && firstRun.prompt.includes(FAKE_DIFF), JSON.stringify(firstRun))
  check('the runner environment has no GH_TOKEN or GITHUB_TOKEN', firstRun?.tokens.length === 0 && !JSON.stringify(firstRun).includes(LEAK_CANARY), JSON.stringify(firstRun?.tokens))
  check('the runner environment has no agent-context variables', firstRun?.agentVariables.length === 0, JSON.stringify(firstRun?.agentVariables))
  check('the runner starts in an empty directory', firstRun?.cwdEntries.length === 0, JSON.stringify(firstRun?.cwdEntries))

  console.log('3. history on the sender')
  const resultSeen = await waitFor(
    'the review result in lucas history',
    async () => {
      await agentlink('lucas', ['inbox', '--json'])
      const rows = await history('lucas')
      return rows.find((row) => row.type === 'review-result' && row.status === 'approved' && row.prUrl === prUrl(101))
    },
    REVIEW_TIMEOUT_MS,
    500,
  )
  check('lucas sees an approved review-result', resultSeen.status === 'approved')
  const lucasRows = await history('lucas')
  check('lucas request is done', lucasRows.find((row) => row.id === firstId)?.state === 'done')

  console.log('5. policy rejection')
  const strangerId = await sendRequest(103)
  const rejected = await waitFor(
    'luis to reject the foreign author',
    async () => (await history('luis')).find((row) => row.id === strangerId && row.state === 'failed'),
    REVIEW_TIMEOUT_MS,
  )
  check('luis stores the request as failed with the policy reason', rejected.error === 'autor do PR não é o par que enviou', rejected.error)
  const failedBack = await waitFor(
    'lucas to receive the failure',
    async () => {
      await agentlink('lucas', ['inbox', '--json'])
      return (await history('lucas')).find((row) => row.type === 'review-result' && row.status === 'failed' && row.prUrl === prUrl(103))
    },
    REVIEW_TIMEOUT_MS,
    500,
  )
  check('lucas receives failed with the policy reason', failedBack.summary === 'autor do PR não é o par que enviou', failedBack.summary)
  check('no review was published for the rejected PR', reviewCalls(103).length === 0)

  console.log('   runner output in an unexpected format')
  useRunner([process.execPath, FAKE_RUNNER, 'garbage'])
  const garbageId = await sendRequest(105)
  const garbageRow = await waitFor(
    'luis to fail the request with unreadable runner output',
    async () => (await history('luis')).find((row) => row.id === garbageId && row.state === 'failed'),
    REVIEW_TIMEOUT_MS,
  )
  check('luis records the format failure', garbageRow.error === 'unexpected reviewer output', garbageRow.error)
  const garbageReply = await waitFor(
    'lucas to receive the format failure',
    async () => {
      await agentlink('lucas', ['inbox', '--json'])
      return (await history('lucas')).find((row) => row.type === 'review-result' && row.prUrl === prUrl(105))
    },
    REVIEW_TIMEOUT_MS,
    500,
  )
  check('lucas receives failed with the format message', garbageReply.status === 'failed' && garbageReply.summary === 'resposta do revisor em formato inesperado', JSON.stringify(garbageReply))
  check('nothing was published for the unreadable verdict', reviewCalls(105).length === 0)
  useRunner(approvingRunner)

  console.log('4. manual release for production')
  const productionId = await sendRequest(102)
  await waitFor('the held notice', () => (watching.output().includes(`Aguardando liberação: agentlink run ${productionId}`) ? true : undefined), REVIEW_TIMEOUT_MS)
  const held = (await history('luis')).find((row) => row.id === productionId)
  check('the production request stays pending on luis', held?.state === 'pending', JSON.stringify(held))
  check('no review was published before the release', reviewCalls(102).length === 0)

  console.log('   agent-context gate (defense in depth)')
  const historyBeforeProbe = JSON.stringify(await history('luis'))
  const child = Bun.spawn([process.execPath, FAKE_RUNNER, 'probe', binary, firstId, productionId], {
    env: envFor('luis', { AGENTLINK_AGENT_CONTEXT: '1', AGENTLINK_AGENT_REQUEST: firstId }),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [probeStdout, probeStderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (probeStdout === '') throw new AssertionFailure(`the confinement probe printed nothing\n${probeStderr}`)
  const probe = JSON.parse(probeStdout) as Record<string, { code: number; output: string }>
  for (const attempt of ['run', 'send', 'inbox', 'decline'] as const) {
    check(`the confined agent cannot run \`${attempt}\``, probe[attempt]?.code === 1 && probe[attempt]?.output === FOREIGN_COMMAND_REFUSAL, JSON.stringify(probe[attempt]))
  }
  check('the confined agent cannot submit for another request', probe.submitForeign?.code === 1, JSON.stringify(probe.submitForeign))
  check('the confined agent cannot use --body-file', probe.submitBodyFile?.code === 1, JSON.stringify(probe.submitBodyFile))
  check('the probe changed no local state', JSON.stringify(await history('luis')) === historyBeforeProbe)
  check('the probe made no GitHub review call', ghCalls().filter((call) => call.kind === 'api').length === reviewCalls(101).length)

  await watching.stop()
  const released = await agentlink('luis', ['run', productionId], { env: TOKEN_ENV })
  check('agentlink run releases and reviews in the foreground', released.code === 0, released.stdout + released.stderr)
  const productionApproval = reviewCalls(102).find((call) => call.event === 'APPROVE')
  check('the released review is an APPROVE for the released commit', productionApproval?.commit_id === headOf(102), JSON.stringify(productionApproval))

  console.log('6. delivery while the watch is stopped')
  const offlineId = await sendRequest(104)
  check('the relay accepts the send', offlineId.length === 26)
  const waiting = await agentlink('luis', ['status'])
  check('the request waits on the relay', /1 mensagem\(ns\) aguardando no relay/.test(waiting.stdout), waiting.stdout)
  check('nothing was reviewed meanwhile', reviewCalls(104).length === 0)
  watching = background('luis', ['watch'], TOKEN_ENV)
  const lateApproval = await waitFor('the late APPROVE review', () => reviewCalls(104).find((call) => call.event === 'APPROVE'), REVIEW_TIMEOUT_MS)
  check('the review happens once the watch starts', lateApproval.commit_id === headOf(104), JSON.stringify(lateApproval))
  await waitFor(
    'the late request to be done',
    async () => ((await history('luis')).find((row) => row.id === offlineId)?.state === 'done' ? true : undefined),
    REVIEW_TIMEOUT_MS,
  )
  await watching.stop()

  console.log('6b. a commit pushed after agentlink run is not approved')
  const releasedHead = headOf(106)
  const pushedHead = 'b'.repeat(40)
  addPr(106, { author: 'lucas-gh', baseRefName: 'production', headRefOid: releasedHead })
  const pushedId = await sendRequest(106)
  await agentlink('luis', ['inbox'])
  const pretendWatch = acquireLock(homes.luis)
  if (pretendWatch === null) throw new AssertionFailure('the watch lock of luis is still held')
  const releasedEarly = await agentlink('luis', ['run', pushedId], { env: TOKEN_ENV })
  pretendWatch.release()
  check('run only releases while another process holds the lock', releasedEarly.code === 0 && releasedEarly.stdout.includes(`Pedido ${pushedId} liberado.`), releasedEarly.stdout + releasedEarly.stderr)
  addPr(106, { author: 'lucas-gh', baseRefName: 'production', headRefOid: pushedHead })
  const noticesBefore = awaitingNotifications(106)
  watching = background('luis', ['watch'], TOKEN_ENV)
  await waitFor('the watch to withdraw the outdated release', () => (awaitingNotifications(106) > noticesBefore ? true : undefined), REVIEW_TIMEOUT_MS)
  check('nothing was reviewed for the commit pushed after the release', reviewCalls(106).length === 0, JSON.stringify(reviewCalls(106)))
  check('the request waits for a new release', (await history('luis')).find((row) => row.id === pushedId)?.state === 'pending')
  const rereleased = await agentlink('luis', ['run', pushedId], { env: TOKEN_ENV })
  check('the owner releases the new commit', rereleased.code === 0, rereleased.stdout + rereleased.stderr)
  const pushedApproval = await waitFor('the review of the re-released commit', () => reviewCalls(106).find((call) => call.event === 'APPROVE'), SCAN_TIMEOUT_MS)
  check('the approval is bound to the re-released commit', pushedApproval.commit_id === pushedHead, JSON.stringify(pushedApproval))
  check('only one review was published for that PR', reviewCalls(106).length === 1)
  await watching.stop()

  const runs = runnerRuns()
  check('every runner run (watch and run) got no GitHub token', runs.length === 4 && runs.every((run) => run.tokens.length === 0), JSON.stringify(runs.map((run) => run.tokens)))

  console.log('7. relay mailbox is empty')
  const luisKeys = await loadDeviceKeys(createSecretStore({ AGENTLINK_HOME: homes.luis, AGENTLINK_SECRET_STORE: 'file' }))
  if (luisKeys === null) throw new AssertionFailure('luis has no device keys')
  const leftovers = await new RelayClient({ relayUrl, handle: 'luis', keys: luisKeys }).fetchPending()
  check('GET /v1/mailboxes/luis/messages returns an empty list', leftovers.length === 0, JSON.stringify(leftovers))

  console.log('8. no repository data at rest')
  const offenders: string[] = []
  const scan = (directory: string): void => {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry)
      if (statSync(path).isDirectory()) scan(path)
      else if (!LEAKED_SECRET_FILES_SKIPPED.includes(entry) && readFileSync(path).includes(ORG)) offenders.push(path)
    }
  }
  scan(homes.lucas)
  scan(homes.luis)
  check(`no file but config.toml mentions ${ORG}`, offenders.length === 0, offenders.join('\n'))
}

process.on('SIGINT', () => void cleanup().then(() => process.exit(130)))
process.on('SIGTERM', () => void cleanup().then(() => process.exit(143)))

let exitCode = 0
try {
  await main()
  console.log('\nend-to-end run passed')
} catch (error) {
  exitCode = 1
  console.error(`\nFAILED: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  await cleanup()
}
process.exit(exitCode)
