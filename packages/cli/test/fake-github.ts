import { parsePrUrl } from '@agentlink/protocol'
import { GitHubError, type GitHub, type PullRequestInfo } from '../src/github'

export interface SubmittedReview {
  pr: PullRequestInfo
  event: 'APPROVE' | 'COMMENT'
  body: string
}

export interface FakeGitHub extends GitHub {
  prs: Map<string, PullRequestInfo>
  reviews: SubmittedReview[]
  addPr(pr: PullRequestInfo): string
}

export function createFakeGitHub(): FakeGitHub {
  const prs = new Map<string, PullRequestInfo>()
  const reviews: SubmittedReview[] = []
  return {
    prs,
    reviews,
    addPr: (pr) => {
      const url = parsePrUrl(`https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`)!.canonicalUrl
      prs.set(url, pr)
      return url
    },
    viewPr: async (prUrl) => {
      const parsed = parsePrUrl(prUrl)
      const pr = parsed === null ? undefined : prs.get(parsed.canonicalUrl)
      if (pr === undefined) throw new GitHubError('not-found', 'pull request not found')
      return pr
    },
    submitReview: async (input) => {
      reviews.push(input)
    },
    token: async () => 'fake-token',
  }
}
