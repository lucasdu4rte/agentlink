import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base64urlEncode, utf8Encode } from './encoding'

export interface DeviceKeys {
  signPublic: Uint8Array
  signSecret: Uint8Array
  boxPublic: Uint8Array
  boxSecret: Uint8Array
}

export interface PublicIdentity {
  handle: string
  signPublic: string
  boxPublic: string
}

export const HANDLE_PATTERN = /^[a-z0-9-]{2,32}$/

const FINGERPRINT_DIGITS = 30
const FINGERPRINT_GROUP_SIZE = 5

export function generateDeviceKeys(): DeviceKeys {
  const signing = ed25519.keygen()
  const box = x25519.keygen()
  return {
    signPublic: signing.publicKey,
    signSecret: signing.secretKey,
    boxPublic: box.publicKey,
    boxSecret: box.secretKey,
  }
}

export function toPublicIdentity(handle: string, keys: DeviceKeys): PublicIdentity {
  return {
    handle,
    signPublic: base64urlEncode(keys.signPublic),
    boxPublic: base64urlEncode(keys.boxPublic),
  }
}

function identityLine(identity: PublicIdentity): string {
  return `${identity.handle}|${identity.signPublic}|${identity.boxPublic}`
}

export function fingerprint(a: PublicIdentity, b: PublicIdentity): string {
  const [first, second] = identityLine(a) <= identityLine(b) ? [a, b] : [b, a]
  const digest = sha256(utf8Encode(`${identityLine(first)}\n${identityLine(second)}`))
  const number = digest.reduce((total, byte) => (total << 8n) | BigInt(byte), 0n)
  const digits = (number % 10n ** BigInt(FINGERPRINT_DIGITS)).toString().padStart(FINGERPRINT_DIGITS, '0')
  return digits.match(new RegExp(`.{${FINGERPRINT_GROUP_SIZE}}`, 'g'))!.join(' ')
}
