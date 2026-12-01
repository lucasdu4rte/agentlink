import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { base64urlDecode, base64urlEncode, utf8Encode } from './encoding'
import type { DeviceKeys } from './keys'

export const SIGNATURE_WINDOW_MS = 60_000
const SIGNATURE_DOMAIN = 'agentlink/v1/req\n'
const DIGITS_ONLY = /^\d+$/

export interface SignedHeaders {
  'x-agentlink-handle': string
  'x-agentlink-timestamp': string
  'x-agentlink-signature': string
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'bad-signature' | 'clock-skew' }

interface SignedRequestParts {
  method: string
  path: string
  body: string
  timestamp: string
}

function signedString({ method, path, body, timestamp }: SignedRequestParts): Uint8Array {
  const bodyHash = bytesToHex(sha256(utf8Encode(body)))
  return utf8Encode(`${SIGNATURE_DOMAIN}${method}\n${path}\n${timestamp}\n${bodyHash}`)
}

export function signRequest(input: {
  method: string
  path: string
  body: string
  handle: string
  keys: DeviceKeys
  now?: Date
}): SignedHeaders {
  const timestamp = String((input.now ?? new Date()).getTime())
  const signature = ed25519.sign(signedString({ ...input, timestamp }), input.keys.signSecret)
  return {
    'x-agentlink-handle': input.handle,
    'x-agentlink-timestamp': timestamp,
    'x-agentlink-signature': base64urlEncode(signature),
  }
}

function signatureMatches(message: Uint8Array, signature: string, signPublic: string): boolean {
  const signatureBytes = base64urlDecode(signature)
  const publicKey = base64urlDecode(signPublic)
  if (!signatureBytes || !publicKey) return false
  try {
    return ed25519.verify(signatureBytes, message, publicKey)
  } catch {
    return false
  }
}

export function verifyRequest(input: {
  method: string
  path: string
  body: string
  timestamp: string
  signature: string
  signPublic: string
  now?: Date
}): VerifyResult {
  const sentAt = Number(input.timestamp)
  if (!DIGITS_ONLY.test(input.timestamp) || !Number.isSafeInteger(sentAt)) return { ok: false, reason: 'bad-signature' }
  const skew = Math.abs((input.now ?? new Date()).getTime() - sentAt)
  if (skew > SIGNATURE_WINDOW_MS) return { ok: false, reason: 'clock-skew' }
  const valid = signatureMatches(signedString(input), input.signature, input.signPublic)
  return valid ? { ok: true } : { ok: false, reason: 'bad-signature' }
}
