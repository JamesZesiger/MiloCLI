// Finding models on ollama.com. It has no search API, so this reads the search
// and tags pages; when their layout changes, parsing finds nothing and says so
// rather than guessing. Results are kept for the rest of the run.
import type { Hardware } from './server.js'

const SITE = 'https://ollama.com'

export type Found = {
  name: string
  description: string
  /** What it can do: tools, thinking, vision, embedding… */
  capabilities: string[]
  /** Parameter counts it comes in: 0.6b, 8b… */
  sizes: string[]
  pulls: string
  tags: number
  updated: string
}

export type Tag = { name: string; size: number; context: string; input: string; latest: boolean }

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

const all = (html: string, pattern: RegExp) => [...html.matchAll(pattern)].map(match => text(match[1]!))

/** 5.2GB → bytes. */
export const parseSize = (size: string) => {
  const match = /^([\d.]+)\s*([KMGT]?)B$/i.exec(size.trim())
  if (!match) return 0
  return Math.round(Number(match[1]) * 1024 ** ' KMGT'.indexOf(match[2]!.toUpperCase() || ' '))
}

/** The model cards on a search page. */
export const parseSearch = (html: string): Found[] =>
  html
    .split(/<li\b/)
    .slice(1)
    .flatMap(card => {
      const name = /<a href="\/library\/([^"/:]+)"/.exec(card)?.[1]
      if (!name) return []
      const numbers = all(card, /tabular-nums[^>]*>([\s\S]*?)<\/span>/g)
      return [
        {
          name,
          description: text(/<p class="[^"]*line-clamp[^"]*">([\s\S]*?)<\/p>/.exec(card)?.[1] ?? ''),
          capabilities: all(card, /bg-indigo-50[^>]*>([^<]*)</g),
          sizes: all(card, /bg-\[#ddf4ff\][^>]*>([^<]*)</g),
          updated: numbers[0] ?? '',
          pulls: numbers[1] ?? '',
          tags: Number(/>(\d+) tags?</.exec(card)?.[1] ?? 0),
        },
      ]
    })

/** The tags on a model's tags page: each with its download size and context window. */
export const parseTags = (html: string, model: string): Tag[] => {
  const tags: Tag[] = []
  const seen = new Set<string>()
  for (const match of html.matchAll(/<a href="\/library\/([^"]+:[^"]+)" class="md:hidden[\s\S]*?<\/a>/g)) {
    const name = match[1]!
    if (!name.startsWith(`${model}:`) || seen.has(name)) continue
    const row = text(match[0])
    const facts = /•\s*([\d.]+\s*[KMGT]?B)\s*•\s*(\S+)\s+context window\s*•\s*(.*?)\s+input/i.exec(row)
    if (!facts) continue
    seen.add(name)
    tags.push({ name, size: parseSize(facts[1]!), context: facts[2]!, input: facts[3]!, latest: /\blatest\b/.test(row.split('•')[0]!) })
  }
  return tags
}

const cache = new Map<string, Promise<unknown>>()

const page = async (path: string) => {
  const response = await fetch(`${SITE}${path}`, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`ollama.com answered ${response.status}`)
  return response.text()
}

const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
  if (!cache.has(key)) cache.set(key, load().catch(err => (cache.delete(key), Promise.reject(err))))
  return cache.get(key) as Promise<T>
}

export const search = (query: string) =>
  once(`search:${query}`, async () => {
    const found = parseSearch(await page(`/search?q=${encodeURIComponent(query)}`))
    if (!found.length && query) throw new Error(`Found nothing for "${query}" on ollama.com, or its page has changed.`)
    return found
  })

export const tags = (model: string) =>
  once(`tags:${model}`, async () => {
    const found = parseTags(await page(`/library/${encodeURIComponent(model)}/tags`), model)
    if (!found.length) throw new Error(`Couldn't read ${model}'s tags from ollama.com; its page may have changed.`)
    return found
  })

export type Fit = 'gpu' | 'cpu' | 'too-big'

/**
 * Whether a model of `size` bytes runs on this machine: all on the GPU, from
 * memory on the CPU, or not at all. Its working memory needs room besides the
 * weights, so it doesn't count on all of either.
 */
export const fit = (size: number, hw: Hardware): Fit => {
  const mb = size / 2 ** 20
  if (hw.vramMB && mb <= hw.vramMB * 0.9) return 'gpu'
  if (mb <= hw.ramMB * 0.7) return 'cpu'
  return 'too-big'
}
