import { expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataDir } from './paths'

test('AGENTLINK_HOME overrides the platform directory', () => {
  expect(dataDir({ AGENTLINK_HOME: '/tmp/custom' }, 'darwin')).toBe('/tmp/custom')
})

test('macOS uses Application Support', () => {
  expect(dataDir({}, 'darwin')).toBe(join(homedir(), 'Library', 'Application Support', 'agentlink'))
})

test('Windows uses APPDATA', () => {
  expect(dataDir({ APPDATA: 'C:\\Users\\lucas\\AppData\\Roaming' }, 'win32')).toBe(
    'C:\\Users\\lucas\\AppData\\Roaming\\agentlink',
  )
})
