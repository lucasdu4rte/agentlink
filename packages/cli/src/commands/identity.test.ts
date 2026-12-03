import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ADMIN_SECRET, createFakeRelay, INVITE_SECRET, type FakeRelay } from '../../test/fake-relay'
import type { Deps } from '../deps'
import { RelayClient } from '../relay-client'
import { PAIR_WAIT_MS } from './pair'
import { createDevice, RELAY_URL, type Device } from '../../test/harness'

let relay: FakeRelay
let devices: Device[]

function device(options: Parameters<typeof createDevice>[1] = {}): Device {
  const created = createDevice(relay, options)
  devices.push(created)
  return created
}

async function initialized(handle: string, answers: string[] = []): Promise<Device> {
  const created = device({ answers })
  expect(await created.run('init', handle, '--relay', RELAY_URL)).toBe(0)
  return created
}

async function codeShownBy(creator: Device): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const line = creator.stdout.find((text) => text.startsWith('Código de pareamento: '))
    if (line) return line.slice('Código de pareamento: '.length)
    await Bun.sleep(1)
  }
  throw new Error('pair create never printed a code')
}

function fingerprintPrinted(by: Device): string {
  const line = by.stdout.find((text) => text.startsWith('Fingerprint: '))
  if (!line) throw new Error('no fingerprint printed')
  return line.slice('Fingerprint: '.length)
}

beforeEach(() => {
  relay = createFakeRelay()
  devices = []
})

afterEach(() => {
  for (const created of devices) created.cleanup()
})

test('init registers and writes the default config', async () => {
  const lucas = device({ env: { AGENTLINK_INVITE: undefined }, answers: [INVITE_SECRET] })

  expect(await lucas.run('init', 'lucas', '--relay', `${RELAY_URL}/`)).toBe(0)

  const config = lucas.config()
  expect(config.handle).toBe('lucas')
  expect(config.relayUrl).toBe(RELAY_URL)
  expect(config.modes).toEqual({ default: 'auto', production: 'manual' })
  expect(config.peers).toEqual({})
  expect(await lucas.deps.keys.load()).not.toBeNull()
  expect(lucas.prompts).toEqual([{ question: 'Segredo de convite: ', secret: true }])
  expect(lucas.stdout.join('\n')).not.toContain(INVITE_SECRET)
  expect(await lucas.deps.relay(RELAY_URL, 'lucas', (await lucas.deps.keys.load())!).mailboxStatus()).toMatchObject({ pending: 0 })
})

test('init creates the storage key of the message database', async () => {
  const lucas = await initialized('lucas')

  expect(await lucas.deps.secrets.get('storage-key')).toMatch(/^[A-Za-z0-9_-]{43}$/)
})

test('init reads the invite secret from AGENTLINK_INVITE without prompting', async () => {
  const lucas = await initialized('lucas')
  expect(lucas.prompts).toEqual([])
})

test('init refuses to overwrite existing keys', async () => {
  const lucas = await initialized('lucas')
  const keysBefore = await lucas.deps.keys.load()

  expect(await lucas.run('init', 'other', '--relay', RELAY_URL)).toBe(1)

  expect(lucas.stderr.join('\n')).toContain('já tem chaves')
  expect(lucas.config().handle).toBe('lucas')
  expect(await lucas.deps.keys.load()).toEqual(keysBefore)
})

test('init on a taken handle explains that an admin must delete the mailbox', async () => {
  await initialized('lucas')
  const impostor = device()

  expect(await impostor.run('init', 'lucas', '--relay', RELAY_URL)).toBe(1)

  expect(impostor.stderr.join('\n')).toContain('administrador')
  expect(impostor.stderr.join('\n')).toContain('apagar')
  expect(await impostor.deps.keys.load()).toBeNull()
  expect(() => impostor.config()).toThrow()
})

test('init with a wrong invite secret saves nothing', async () => {
  const lucas = device({ env: { AGENTLINK_INVITE: 'wrong' } })
  expect(await lucas.run('init', 'lucas', '--relay', RELAY_URL)).toBe(1)
  expect(lucas.stderr.join('\n')).toContain('convite inválido')
  expect(await lucas.deps.keys.load()).toBeNull()
})

test('init without the relay option is a usage error', async () => {
  const lucas = device()
  expect(await lucas.run('init', 'lucas')).toBe(2)
  expect(lucas.stderr.join('\n')).toContain('--relay')
})

test('commands that need an identity explain how to run init first', async () => {
  const lucas = device()
  expect(await lucas.run('status')).toBe(1)
  expect(lucas.stderr.join('\n')).toContain('agentlink init')
})

test('pair create + pair join leave both sides with the same fingerprint', async () => {
  const lucas = await initialized('lucas', ['luis-gh'])
  const luis = await initialized('luis', ['lucas-gh'])

  const creating = lucas.run('pair', 'create')
  const code = await codeShownBy(lucas)
  expect(code).toMatch(/^\d{6}$/)
  expect(await luis.run('pair', 'join', 'lucas', code)).toBe(0)
  expect(await creating).toBe(0)

  expect(fingerprintPrinted(lucas)).toBe(fingerprintPrinted(luis))
  expect(fingerprintPrinted(lucas)).toMatch(/^\d{5}( \d{5}){5}$/)
  expect(lucas.stdout).toContain('Compare os seis grupos com o que aparece para a outra pessoa, por outro canal (voz ou chat).')
  expect(lucas.config().peers.luis?.githubLogin).toBe('luis-gh')
  expect(luis.config().peers.lucas?.githubLogin).toBe('lucas-gh')
  expect(lucas.config().peers.luis).toMatchObject({ signPublic: expect.any(String), boxPublic: expect.any(String) })
  expect(lucas.prompts.at(-1)?.question).toBe('Login do GitHub de luis: ')

  const lucasClient = lucas.deps.relay(RELAY_URL, 'lucas', (await lucas.deps.keys.load())!)
  const luisClient = luis.deps.relay(RELAY_URL, 'luis', (await luis.deps.keys.load())!)
  expect((await lucasClient.listPeers()).map((peer) => peer.handle)).toEqual(['luis'])
  expect((await luisClient.listPeers()).map((peer) => peer.handle)).toEqual(['lucas'])
})

test('pair create gives up after ten minutes without a joiner', async () => {
  const lucas = device({
    answers: [],
    sleep: async (ms) => {
      relay.advance(ms)
    },
  })
  await lucas.run('init', 'lucas', '--relay', RELAY_URL)

  expect(await lucas.run('pair', 'create')).toBe(1)

  expect(lucas.stderr.join('\n')).toContain('Tempo esgotado')
  expect(lucas.config().peers).toEqual({})
})

test('pair join with a wrong code exits 1 and saves nothing', async () => {
  const lucas = await initialized('lucas')
  const luis = await initialized('luis', ['lucas-gh'])
  const creating = lucas.run('pair', 'create')
  const code = await codeShownBy(lucas)
  const wrong = code === '000000' ? '000001' : '000000'

  expect(await luis.run('pair', 'join', 'lucas', wrong)).toBe(1)

  expect(luis.stderr.join('\n')).toContain('incorreto')
  expect(luis.config().peers).toEqual({})
  expect(luis.prompts).toEqual([])
  const luisClient = luis.deps.relay(RELAY_URL, 'luis', (await luis.deps.keys.load())!)
  expect(await luisClient.listPeers()).toEqual([])

  relay.advance(PAIR_WAIT_MS)
  expect(await creating).toBe(1)
})

test('pair join with a malformed code is a usage error', async () => {
  const luis = await initialized('luis')
  expect(await luis.run('pair', 'join', 'lucas', '12')).toBe(2)
})

test('an invalid GitHub login is asked again, then gives up without saving the peer', async () => {
  const lucas = await initialized('lucas', ['luis-gh'])
  const luis = await initialized('luis', ['no spaces', '-bad', ''])
  const creating = lucas.run('pair', 'create')

  expect(await luis.run('pair', 'join', 'lucas', await codeShownBy(lucas))).toBe(1)

  expect(luis.prompts).toHaveLength(3)
  expect(luis.stderr.filter((line) => line.includes('Login do GitHub inválido'))).toHaveLength(3)
  expect(luis.config().peers).toEqual({})
  expect(await creating).toBe(0)
})

test('unpair removes the peer from config and relay', async () => {
  const lucas = await initialized('lucas', ['luis-gh'])
  const luis = await initialized('luis', ['lucas-gh'])
  const creating = lucas.run('pair', 'create')
  await luis.run('pair', 'join', 'lucas', await codeShownBy(lucas))
  await creating

  expect(await lucas.run('unpair', 'luis')).toBe(0)

  expect(lucas.config().peers).toEqual({})
  const lucasClient = lucas.deps.relay(RELAY_URL, 'lucas', (await lucas.deps.keys.load())!)
  expect(await lucasClient.listPeers()).toEqual([])
})

test('unpair of an unknown peer exits 1', async () => {
  const lucas = await initialized('lucas')
  expect(await lucas.run('unpair', 'ghost')).toBe(1)
  expect(lucas.stderr.join('\n')).toContain('ghost')
})

test('status shows the handle, relay, connection, peers and local message counts', async () => {
  const lucas = await initialized('lucas', ['luis-gh'])
  const luis = await initialized('luis', ['lucas-gh'])
  const creating = lucas.run('pair', 'create')
  await luis.run('pair', 'join', 'lucas', await codeShownBy(lucas))
  await creating
  expect(fingerprintPrinted(lucas)).toBe(fingerprintPrinted(luis))
  const store = await lucas.deps.store()
  store.insert({ id: '01A', direction: 'in', peer: 'luis', payload: null, state: 'pending' })
  store.insert({ id: '01B', direction: 'in', peer: 'luis', payload: null, state: 'done' })
  store.insert({ id: '01C', direction: 'in', peer: 'luis', payload: null, state: 'done' })
  lucas.stdout.length = 0

  expect(await lucas.run('status')).toBe(0)

  expect(lucas.stdout).toEqual([
    'Apelido: lucas',
    `Relay: ${RELAY_URL}`,
    'Conexão: conectado (0 mensagem(ns) aguardando no relay)',
    'Pares:',
    `  luis (GitHub: luis-gh) fingerprint ${fingerprintPrinted(luis)}`,
    'Mensagens locais:',
    '  pendentes: 1',
    '  em processamento: 0',
    '  concluídas: 2',
    '  com falha: 0',
    '  não suportadas: 0',
  ])
})

test('status reports an unreachable relay without failing', async () => {
  const lucas = await initialized('lucas')
  const offline = device()
  offline.saveConfig(lucas.config())
  await offline.deps.keys.save((await lucas.deps.keys.load())!)
  offline.deps.relay = (relayUrl, handle, keys) =>
    new RelayClient({
      relayUrl,
      handle,
      keys,
      fetch: (async () => {
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch,
    })

  expect(await offline.run('status')).toBe(0)

  expect(offline.stdout.join('\n')).toContain('Conexão: com problema: Não foi possível alcançar o relay')
})

test('init works again after an admin deletes the mailbox', async () => {
  await initialized('lucas')
  const deleted = await relay.fetch(`${RELAY_URL}/v1/mailboxes/lucas`, { method: 'DELETE', headers: { 'x-agentlink-admin': ADMIN_SECRET } })
  expect(deleted.status).toBe(204)
  const reinstalled = device()
  expect(await reinstalled.run('init', 'lucas', '--relay', RELAY_URL)).toBe(0)
})

test('an unknown command exits 2 and prints usage', async () => {
  const lucas = device()
  expect(await lucas.run('frobnicate')).toBe(2)
  expect(lucas.stderr.join('\n')).toContain('Comando desconhecido: frobnicate')
  expect(lucas.stderr.join('\n')).toContain('Uso: agentlink')
})

test('running without a command exits 2 and prints usage', async () => {
  const lucas = device()
  expect(await lucas.run()).toBe(2)
  expect(lucas.stderr.join('\n')).toContain('Uso: agentlink')
})

test('help exits 0 and prints usage on stdout', async () => {
  const lucas = device()
  expect(await lucas.run('--help')).toBe(0)
  expect(lucas.stdout.join('\n')).toContain('Uso: agentlink')
})

async function relayPeerHandles(by: Device, handle: string): Promise<string[]> {
  const peers = await by.deps.relay(RELAY_URL, handle, (await by.deps.keys.load())!).listPeers()
  return peers.map((peer) => peer.handle)
}

test('unpair removes a peer that exists only on the relay', async () => {
  const lucas = await initialized('lucas', ['luis-gh'])
  const luis = await initialized('luis', ['no spaces', '-bad', ''])
  const creating = lucas.run('pair', 'create')
  expect(await luis.run('pair', 'join', 'lucas', await codeShownBy(lucas))).toBe(1)
  await creating
  expect(luis.config().peers).toEqual({})
  expect(await relayPeerHandles(luis, 'luis')).toEqual(['lucas'])

  expect(await luis.run('unpair', 'lucas')).toBe(0)

  expect(await relayPeerHandles(luis, 'luis')).toEqual([])
  expect(luis.config().peers).toEqual({})
})

test('pair create picks up a relay-only peer left by an interrupted pairing', async () => {
  const lucas = await initialized('lucas', ['', '', '', 'luis-gh'])
  const luis = await initialized('luis', ['lucas-gh'])
  const first = lucas.run('pair', 'create')
  expect(await luis.run('pair', 'join', 'lucas', await codeShownBy(lucas))).toBe(0)
  expect(await first).toBe(1)
  expect(lucas.config().peers).toEqual({})
  lucas.stdout.length = 0

  expect(await lucas.run('pair', 'create')).toBe(0)

  expect(lucas.config().peers.luis?.githubLogin).toBe('luis-gh')
  expect(fingerprintPrinted(lucas)).toBe(fingerprintPrinted(luis))
})

test('after a failed login prompt on the joiner both sides re-pair with equal fingerprints', async () => {
  const lucas = await initialized('lucas', ['luis-gh', 'luis-gh-again'])
  const luis = await initialized('luis', ['no spaces', '-bad', '', 'lucas-gh'])
  const firstAttempt = lucas.run('pair', 'create')
  expect(await luis.run('pair', 'join', 'lucas', await codeShownBy(lucas))).toBe(1)
  expect(await firstAttempt).toBe(0)
  expect(luis.stderr.join('\n')).toContain('agentlink unpair lucas')
  lucas.stdout.length = 0

  expect(await luis.run('unpair', 'lucas')).toBe(0)
  expect(await lucas.run('unpair', 'luis')).toBe(0)
  const secondAttempt = lucas.run('pair', 'create')
  const code = await codeShownBy(lucas)
  expect(await luis.run('pair', 'join', 'lucas', code)).toBe(0)
  expect(await secondAttempt).toBe(0)

  expect(lucas.config().peers.luis?.githubLogin).toBe('luis-gh-again')
  expect(luis.config().peers.lucas?.githubLogin).toBe('lucas-gh')
  expect(fingerprintPrinted(lucas)).toBe(fingerprintPrinted(luis))
})

test('pair create keeps polling while the relay is unreachable', async () => {
  let unreachable = false
  let failures = 0
  const lucas = device({
    answers: ['luis-gh'],
    sleep: async () => {
      if (failures >= 2) unreachable = false
      await Bun.sleep(1)
    },
  })
  await lucas.run('init', 'lucas', '--relay', RELAY_URL)
  const luis = await initialized('luis', ['lucas-gh'])
  lucas.deps.relay = (relayUrl, handle, keys) =>
    new RelayClient({
      relayUrl,
      handle,
      keys,
      now: relay.now,
      fetch: (async (input: string | URL, init?: RequestInit) => {
        if (unreachable && new URL(String(input)).pathname.endsWith('/peers')) {
          failures += 1
          throw new TypeError('fetch failed')
        }
        return relay.fetch(input, init)
      }) as typeof fetch,
    })

  const creating = lucas.run('pair', 'create')
  const code = await codeShownBy(lucas)
  unreachable = true
  expect(await luis.run('pair', 'join', 'lucas', code)).toBe(0)
  expect(await creating).toBe(0)

  expect(failures).toBeGreaterThanOrEqual(2)
  expect(lucas.config().peers.luis?.githubLogin).toBe('luis-gh')
})

test('pair create prints the expiry as a local time, not an ISO string', async () => {
  const lucas = device({ sleep: async (ms) => relay.advance(ms) })
  await lucas.run('init', 'lucas', '--relay', RELAY_URL)
  await lucas.run('pair', 'create')

  const line = lucas.stdout.find((text) => text.startsWith('Válido até '))
  expect(line).toMatch(/^Válido até \d{2}:\d{2}\. Peça/)
  expect(line).not.toMatch(/\dT\d|Z/)
})

test('init accepts http only for loopback hosts', async () => {
  for (const url of ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787']) {
    const lucas = device()
    expect(await lucas.run('init', 'lucas', '--relay', url)).toBe(0)
    expect(lucas.config().relayUrl).toBe(url)
    relay = createFakeRelay()
  }
})

test('init rejects http for a non-loopback host with exit 2', async () => {
  const lucas = device()
  expect(await lucas.run('init', 'lucas', '--relay', 'http://relay.example.com')).toBe(2)
  expect(lucas.stderr.join('\n')).toContain('https')
  expect(await lucas.deps.keys.load()).toBeNull()
})

async function jsonEvent(from: Device, event: string): Promise<Record<string, string>> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    for (const line of from.stdout) {
      if (!line.startsWith('{')) continue
      const parsed = JSON.parse(line) as Record<string, string>
      if (parsed.event === event) return parsed
    }
    await Bun.sleep(1)
  }
  throw new Error(`no ${event} event printed`)
}

test('pair with --github and --json pairs without prompting and prints JSON events', async () => {
  const lucas = await initialized('lucas')
  const luis = await initialized('luis')

  const creating = lucas.run('pair', 'create', '--github', 'luis-gh', '--json')
  const code = await jsonEvent(lucas, 'code')
  expect(code).toMatchObject({ handle: 'lucas' })
  expect(code.code).toMatch(/^\d{6}$/)
  expect(await luis.run('pair', 'join', 'lucas', code.code!, '--github', 'lucas-gh', '--json')).toBe(0)
  expect(await creating).toBe(0)

  const lucasPaired = await jsonEvent(lucas, 'paired')
  const luisPaired = await jsonEvent(luis, 'paired')
  expect(lucasPaired).toMatchObject({ peer: 'luis', githubLogin: 'luis-gh' })
  expect(luisPaired).toMatchObject({ peer: 'lucas', githubLogin: 'lucas-gh' })
  expect(lucasPaired.fingerprint).toBe(luisPaired.fingerprint!)
  expect(lucas.prompts).toEqual([])
  expect(luis.prompts).toEqual([])
  expect(lucas.config().peers.luis?.githubLogin).toBe('luis-gh')
})

test('pair rejects an invalid --github login before touching the relay', async () => {
  const lucas = await initialized('lucas')
  expect(await lucas.run('pair', 'create', '--github', 'not valid')).toBe(2)
  expect(lucas.stderr.join('\n')).toContain('Login do GitHub inválido')
})

test('status --json reports an uninitialized device without failing', async () => {
  const fresh = device()
  expect(await fresh.run('status', '--json')).toBe(0)
  expect(JSON.parse(fresh.stdout.join('\n'))).toEqual({ initialized: false })
})

test('status --json reports handle, connection, peers and counts', async () => {
  const lucas = await initialized('lucas')
  const luis = await initialized('luis')
  const creating = lucas.run('pair', 'create', '--github', 'luis-gh', '--json')
  await luis.run('pair', 'join', 'lucas', (await jsonEvent(lucas, 'code')).code!, '--github', 'lucas-gh')
  await creating
  const { fingerprint } = await jsonEvent(lucas, 'paired')
  const store = await lucas.deps.store()
  store.insert({ id: '01A', direction: 'in', peer: 'luis', payload: null, state: 'pending' })
  lucas.stdout.length = 0

  expect(await lucas.run('status', '--json')).toBe(0)

  expect(JSON.parse(lucas.stdout.join('\n'))).toEqual({
    initialized: true,
    handle: 'lucas',
    relayUrl: RELAY_URL,
    connection: { ok: true, pending: 0 },
    peers: [{ handle: 'luis', githubLogin: 'luis-gh', fingerprint }],
    messages: { pending: 1, processing: 0, done: 0, failed: 0, unsupported: 0 },
  })
})
