const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })

export function utf8Encode(text: string): Uint8Array {
  return textEncoder.encode(text)
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

export function base64urlEncode(bytes: Uint8Array): string {
  let encoded = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    const sextets = Math.min(bytes.length - i + 1, 4)
    for (let s = 0; s < sextets; s++) encoded += ALPHABET[(chunk >> (18 - 6 * s)) & 63]
  }
  return encoded
}

export function base64urlDecode(text: string): Uint8Array | null {
  if (typeof text !== 'string') return null
  if (text.length % 4 === 1) return null
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4))
  let buffer = 0
  let bits = 0
  let offset = 0
  for (const char of text) {
    const value = ALPHABET.indexOf(char)
    if (value === -1) return null
    buffer = (buffer << 6) | value
    bits += 6
    if (bits < 8) continue
    bits -= 8
    bytes[offset++] = (buffer >> bits) & 255
    buffer &= (1 << bits) - 1
  }
  return base64urlEncode(bytes) === text ? bytes : null
}
