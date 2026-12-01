import { randomBytes } from '@noble/hashes/utils.js'

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_CHARS = 10
const RANDOM_CHARS = 16
const MESSAGE_ID_PATTERN = new RegExp(`^[${CROCKFORD}]{${TIME_CHARS + RANDOM_CHARS}}$`)

export function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && MESSAGE_ID_PATTERN.test(value)
}

export function ulid(now: Date): string {
  let time = now.getTime()
  let encodedTime = ''
  for (let i = 0; i < TIME_CHARS; i++) {
    encodedTime = CROCKFORD[time % 32] + encodedTime
    time = Math.floor(time / 32)
  }
  const encodedRandom = Array.from(randomBytes(RANDOM_CHARS), (byte) => CROCKFORD[byte % 32]).join('')
  return encodedTime + encodedRandom
}
