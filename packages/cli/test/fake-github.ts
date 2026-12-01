import { parsePrUrl } from '@agentlink/protocol'
import { GitHubError, type GitHub, type PullRequestInfo, type ReviewMaterial } from '../src/github'

export interface SubmittedReview {
  pr: PullRequestInfo
  event: 'APPROVE' | 'COMMENT'
  body: string
}

export interface FakeGitHub extends GitHub {
  prs: Map<string, PullRequestInfo>
  materials: Map<string, ReviewMaterial>
  reviews: SubmittedReview[]
  addPr(pr: PullRequestInfo): string
}

export const DEFAULT_DIFF = 'diff --git a/src/app.ts b/src/app.ts\n-const total = 1\n+const total = 2'

function knownPr(prs: Map<string, PullRequestInfo>, prUrl: string): { url: string; pr: PullRequestInfo } {
  const parsed = parsePrUrl(prUrl)
  const pr = parsed === null ? undefined : prs.get(parsed.canonicalUrl)
  if (parsed === null || pr === undefined) throw new GitHubError('not-found', 'pull request not found')
  return { url: parsed.canonicalUrl, pr }
}

export function createFakeGitHub(): FakeGitHub {
  const prs = new Map<string, PullRequestInfo>()
  const materials = new Map<string, ReviewMaterial>()
  const reviews: SubmittedReview[] = []
  return {
    prs,
    materials,
    reviews,
    addPr: (pr) => {
      const url = parsePrUrl(`https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`)!.canonicalUrl
      prs.set(url, pr)
      return url
    },
    viewPr: async (prUrl) => knownPr(prs, prUrl).pr,
    reviewMaterial: async (prUrl) => {
      const { url, pr } = knownPr(prs, prUrl)
      return materials.get(url) ?? { title: `PR ${pr.number}`, body: 'Descrição do PR', diff: DEFAULT_DIFF }
    },
    submitReview: async (input) => {
      reviews.push(input)
    },
  }
}
