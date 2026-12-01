import { x25519, ed25519 } from '@noble/curves/ed25519.js'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import { base64urlDecode, base64urlEncode, utf8Decode, utf8Encode } from './encoding'
import type { DeviceKeys, PublicIdentity } from './keys'
import { parsePayload, type Payload } from './payload'
import { isMessageId, ulid } from './ulid'

export interface Envelope {
  id: string
  from: string
  to: string
  sentAt: string
  nonce: string
  ciphertext: string
  signature: string
}

export type OpenResult =
  | { ok: true; payload: Payload }
  | { ok: false; reason: 'bad-signature' | 'decrypt-failed' | 'unsupported' | 'invalid-payload' }

const ENVELOPE_FIELDS = ['id', 'from', 'to', 'sentAt', 'nonce', 'ciphertext', 'signature'] as const
const SIGNATURE_DOMAIN = 'agentlink/v1/env|'
const FIELD_SEPARATOR = '|'
const BOX_KDF_INFO = utf8Encode('agentlink/v1/box')
const NONCE_BYTES = 24
const BOX_KEY_BYTES = 32

function hasSeparator(envelope: Pick<Envelope, 'id' | 'from' | 'to'>): boolean {
  return [envelope.id, envelope.from, envelope.to].some((field) => typeof field !== 'string' || field.includes(FIELD_SEPARATOR))
}

function boxKey(secret: Uint8Array, peerPublic: Uint8Array, nonce: Uint8Array): Uint8Array {
  const shared = x25519.getSharedSecret(secret, peerPublic)
  return hkdf(sha256, shared, nonce, BOX_KDF_INFO, BOX_KEY_BYTES)
}

function authenticatedData(envelope: Pick<Envelope, 'id' | 'from' | 'to' | 'sentAt' | 'nonce'>): string {
  const { id, from, to, sentAt, nonce } = envelope
  return `${id}|${from}|${to}|${sentAt}|${nonce}`
}

function signedText(envelope: Pick<Envelope, 'id' | 'from' | 'to' | 'sentAt' | 'nonce' | 'ciphertext'>): Uint8Array {
  return utf8Encode(`${SIGNATURE_DOMAIN}${authenticatedData(envelope)}|${envelope.ciphertext}`)
}

export function sealEnvelope(input: {
  payload: Payload
  senderHandle: string
  senderKeys: DeviceKeys
  recipient: PublicIdentity
  id?: string
  now?: Date
}): Envelope {
  const now = input.now ?? new Date()
  const recipientBoxPublic = base64urlDecode(input.recipient.boxPublic)
  if (!recipientBoxPublic) throw new Error('recipient box key is not valid base64url')

  const nonceBytes = randomBytes(NONCE_BYTES)
  const nonce = base64urlEncode(nonceBytes)
  const header = {
    id: input.id ?? ulid(now),
    from: input.senderHandle,
    to: input.recipient.handle,
    sentAt: now.toISOString(),
    nonce,
  }
  if (hasSeparator(header)) throw new Error(`envelope id and handles must not contain "${FIELD_SEPARATOR}"`)
  const key = boxKey(input.senderKeys.boxSecret, recipientBoxPublic, nonceBytes)
  const cipher = xchacha20poly1305(key, nonceBytes, utf8Encode(authenticatedData(header)))
  const ciphertext = base64urlEncode(cipher.encrypt(utf8Encode(JSON.stringify(input.payload))))
  const signature = base64urlEncode(ed25519.sign(signedText({ ...header, ciphertext }), input.senderKeys.signSecret))
  return { ...header, ciphertext, signature }
}

function signatureMatches(envelope: Envelope, signPublic: string): boolean {
  const signature = base64urlDecode(envelope.signature)
  const publicKey = base64urlDecode(signPublic)
  if (!signature || !publicKey) return false
  try {
    return ed25519.verify(signature, signedText(envelope), publicKey)
  } catch {
    return false
  }
}

function decrypt(envelope: Envelope, recipientKeys: DeviceKeys, sender: PublicIdentity): string | null {
  const nonce = base64urlDecode(envelope.nonce)
  const ciphertext = base64urlDecode(envelope.ciphertext)
  const senderBoxPublic = base64urlDecode(sender.boxPublic)
  if (!nonce || !ciphertext || !senderBoxPublic) return null
  try {
    const key = boxKey(recipientKeys.boxSecret, senderBoxPublic, nonce)
    const cipher = xchacha20poly1305(key, nonce, utf8Encode(authenticatedData(envelope)))
    return utf8Decode(cipher.decrypt(ciphertext))
  } catch {
    return null
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function openEnvelope(input: { envelope: Envelope; recipientKeys: DeviceKeys; sender: PublicIdentity }): OpenResult {
  const { envelope, recipientKeys, sender } = input
  if (hasSeparator(envelope) || !isMessageId(envelope.id) || envelope.from !== sender.handle) return { ok: false, reason: 'bad-signature' }
  if (!signatureMatches(envelope, sender.signPublic)) return { ok: false, reason: 'bad-signature' }

  const plaintext = decrypt(envelope, recipientKeys, sender)
  if (plaintext === null) return { ok: false, reason: 'decrypt-failed' }

  const parsed = parsePayload(parseJson(plaintext))
  return parsed.ok ? { ok: true, payload: parsed.payload } : parsed
}

export function isEnvelope(value: unknown): value is Envelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== ENVELOPE_FIELDS.length) return false
  return ENVELOPE_FIELDS.every((field) => typeof record[field] === 'string') && isMessageId(record.id)
}
