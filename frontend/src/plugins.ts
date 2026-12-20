import type { DraftAttachment } from './attachments'

export type Plugin = 'GitHub' | 'Wikipedia'
export type Source = DraftAttachment & { url: string }

const clean = (value: string) => value.replace(/\s+/g, ' ').trim()

async function request(url: URL, signal: AbortSignal) {
  const response = await fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal,
  })
  if (response.status === 404) throw new Error('Nothing found. Check the name and try again.')
  if ([403, 429].includes(response.status)) throw new Error('Request limit reached. Try again later.')
  if (!response.ok) throw new Error('The source is unavailable. Try again shortly.')
  return response.json()
}

export async function lookup(plugin: Plugin, input: string, signal: AbortSignal): Promise<Source> {
  const query = clean(input)
  if (plugin === 'GitHub') {
    const repo = query.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/, '')
    if (!/^[\w-]{1,39}\/[\w.-]{1,100}$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
      throw new Error('Enter a public repository as owner/repository or a GitHub URL.')
    }
    const data = await request(new URL('https://api.github.com/repos/' + repo), signal)
    const url = 'https://github.com/' + repo
    return {
      name: 'GitHub · ' + repo,
      text: [url, clean(data.description || '').slice(0, 350),
        'Language: ' + (data.language || 'Unspecified'), 'Stars: ' + data.stargazers_count,
        'Forks: ' + data.forks_count, 'Last push: ' + data.pushed_at,
        'License: ' + (data.license?.name || 'Unspecified')].join('\n'),
      url,
    }
  }
  if (!query || /[|#]/.test(query)) throw new Error('Enter one Wikipedia article title.')
  const host = /[\u0E00-\u0E7F]/.test(query) ? 'th.wikipedia.org' : 'en.wikipedia.org'
  const api = new URL('https://' + host + '/w/api.php')
  api.search = new URLSearchParams({
    action: 'query', origin: '*', format: 'json', titles: query, redirects: '1',
    prop: 'extracts', exintro: '1', explaintext: '1', exchars: '760',
  }).toString()
  const data = await request(api, signal)
  const page = Object.values<{ title: string; extract?: string }>(data.query?.pages ?? {})[0]
  if (!page?.extract) throw new Error('No article found. Try the exact article title.')
  const url = 'https://' + host + '/wiki/' + encodeURIComponent(page.title.replace(/ /g, '_'))
  return {
    name: 'Wikipedia · ' + page.title,
    url,
    text: url + '\nWikipedia contributors (CC BY-SA)\n' + clean(page.extract),
  }
}
