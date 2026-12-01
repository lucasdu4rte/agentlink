export interface PrRef {
  owner: string
  repo: string
  number: number
  canonicalUrl: string
}

const NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const PR_NUMBER_PATTERN = /^[1-9]\d*$/

export function parsePrUrl(url: string): PrRef | null {
  const parsed = URL.parse(url)
  if (!parsed) return null
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.hostname !== 'github.com') return null

  const [owner, repo, kind, rawNumber] = parsed.pathname.split('/').filter(Boolean)
  if (!owner || !repo || !rawNumber) return null
  if (kind !== 'pull') return null
  if (!NAME_PATTERN.test(owner) || !NAME_PATTERN.test(repo)) return null
  if (!PR_NUMBER_PATTERN.test(rawNumber)) return null

  const number = Number(rawNumber)
  if (!Number.isSafeInteger(number)) return null
  return { owner, repo, number, canonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}` }
}
