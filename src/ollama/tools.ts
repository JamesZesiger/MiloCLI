// The tools a local model gets: looking around the session's folder, and
// searching the web and reading pages. Nothing writes or runs commands. Reads
// stay inside the folder; the web reaches outside the machine, so it asks
// first unless the mode is Auto or the user said always.
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { SlotStore } from '../store.js'
import type { ToolSchema } from './api.js'

const exec = promisify(execFile)

// Most a tool sends back, so one answer can't fill a small model's context.
const MAX_CHARS = 20_000
const MAX_LINES = 400
const SKIP = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', '__pycache__'])

export type ToolContext = {
  cwd: string
  mode: string
  signal: AbortSignal
  /** Asks the user; undefined when there's no one to ask, as for an agent working for Claude. */
  ask?: (tool: string, detail: string) => Promise<boolean>
}

type Tool = { schema: ToolSchema; run: (input: Record<string, unknown>, context: ToolContext) => Promise<string> }

const cap = (text: string) => (text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n… (cut off at ${MAX_CHARS} characters)` : text)

const schema = (name: string, description: string, properties: Record<string, { type: string; description: string }>, required: string[]): ToolSchema => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
})

/** A path inside the folder, or an error saying it isn't. */
const inside = (cwd: string, path: unknown) => {
  const full = resolve(cwd, typeof path === 'string' && path ? path : '.')
  const rel = relative(cwd, full)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${String(path)} is outside the working folder.`)
  return full
}

/** Every file under `dir`, as paths relative to `root`, skipping build output and dependencies. */
const walk = (root: string, dir = root, found: string[] = []) => {
  if (found.length > 20_000) return found
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(root, path, found)
    else if (entry.isFile()) found.push(relative(root, path))
  }
  return found
}

/** src/**\/*.ts → a pattern for relative paths. */
export const globPattern = (glob: string) => {
  let pattern = ''
  let braces = 0
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (glob.startsWith('**/', i)) {
      pattern += '(?:.*/)?'
      i += 2
    } else if (glob.startsWith('**', i)) {
      pattern += '.*'
      i += 1
    } else if (ch === '*') pattern += '[^/]*'
    else if (ch === '?') pattern += '[^/]'
    else if (ch === '{') {
      pattern += '(?:'
      braces++
    } else if (ch === '}' && braces) {
      pattern += ')'
      braces--
    } else if (ch === ',' && braces) pattern += '|'
    else pattern += ch.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${pattern}$`)
}

const entities = (text: string) =>
  text
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x?27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')

const readPage = async (url: string, signal: AbortSignal) => {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), redirect: 'follow' })
  const body = await response.text()
  const type = response.headers.get('content-type') ?? ''
  const text = type.includes('html')
    ? entities(
        body
          .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ')
          .replace(/<\/(p|div|h\d|li|tr|br|section|article)>/gi, '\n')
          .replace(/<[^>]+>/g, ' '),
      )
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n\n')
    : body
  return `${response.status} ${response.url}\n\n${text.trim()}`
}

export type Result = { title: string; url: string; snippet: string }

const flat = (html = '') => entities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()

/** The results on a DuckDuckGo Lite page: each link, and the summary under it. */
export const parseResults = (html: string): Result[] =>
  [...html.matchAll(/<a[^>]*href="([^"]+)"[^>]*class='result-link'>([\s\S]*?)<\/a>([\s\S]*?)(?=<a\b[^>]*class='result-link'|$)/g)]
    .map(([, url, title, rest]) => ({
      title: flat(title),
      url: entities(url!),
      snippet: flat(/class='result-snippet'>([\s\S]*?)<\/td>/.exec(rest!)?.[1]),
    }))
    .filter(result => /^https?:\/\//.test(result.url))

/** The results in a Bing RSS feed. */
export const parseFeed = (xml: string): Result[] =>
  [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map(([, item]) => {
      const field = (name: string) => flat(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(item!)?.[1])
      return { title: field('title'), url: field('link'), snippet: field('description') }
    })
    .filter(result => /^https?:\/\//.test(result.url))

const AGENT = 'Mozilla/5.0 (X11; Linux x86_64) Milo'

/**
 * DuckDuckGo's Lite page answers scripts without a key, and picks local
 * results by the asker's address, so "weather" finds the weather here. It
 * turns away a burst of searches with a challenge page, and Bing's feed
 * stands in until it lets them through again; Bing's guess at the location
 * is often wrong, so its results say so.
 */
const searchWeb = async (query: string, signal: AbortSignal): Promise<{ results: Result[]; note?: string }> => {
  const timeout = () => AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  const duck = await fetch('https://lite.duckduckgo.com/lite/', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': AGENT },
    body: new URLSearchParams({ q: query }),
    signal: timeout(),
  })
  const page = await duck.text()
  if (duck.status === 200 && !/anomaly/i.test(page)) return { results: parseResults(page) }
  const bing = await fetch(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`, { headers: { 'user-agent': AGENT }, signal: timeout() })
  if (!bing.ok) throw new Error('Web search is turning Milo away for now. Answer from what you have, or web_fetch a page you know.')
  return { results: parseFeed(await bing.text()), note: "(From Bing: these may not be local to the user, so check a result's place before relying on it.)" }
}

export const DECLINED = 'The user declined this action.'

const TOOLS: Record<string, Tool> = {
  read_file: {
    schema: schema(
      'read_file',
      'Reads a text file in the working folder, with line numbers. Long files come in parts: pass offset to read further.',
      {
        path: { type: 'string', description: 'The file, relative to the working folder.' },
        offset: { type: 'number', description: 'The first line to read, counting from 1.' },
        limit: { type: 'number', description: `How many lines to read, at most ${MAX_LINES}.` },
      },
      ['path'],
    ),
    run: async ({ path, offset, limit }, { cwd }) => {
      const lines = readFileSync(inside(cwd, path), 'utf8').split('\n')
      const from = Math.max(1, Number(offset) || 1)
      const count = Math.min(MAX_LINES, Math.max(1, Number(limit) || MAX_LINES))
      const shown = lines.slice(from - 1, from - 1 + count).map((line, i) => `${String(from + i).padStart(5)}  ${line}`)
      const more = from - 1 + count < lines.length ? `\n… ${lines.length - (from - 1 + count)} more lines; pass offset ${from + count}` : ''
      return cap(shown.join('\n') + more)
    },
  },
  list_dir: {
    schema: schema(
      'list_dir',
      'Lists a folder in the working folder: subfolders end in /, files show their size.',
      { path: { type: 'string', description: 'The folder, relative to the working folder; leave out for the working folder itself.' } },
      [],
    ),
    run: async ({ path }, { cwd }) => {
      const dir = inside(cwd, path)
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      return cap(entries.map(e => (e.isDirectory() ? `${e.name}/` : `${e.name}  ${statSync(join(dir, e.name)).size} bytes`)).join('\n') || '(empty)')
    },
  },
  glob: {
    schema: schema(
      'glob',
      'Finds files in the working folder by name pattern, like src/**/*.ts or *.{json,md}. Skips .git, node_modules and build output.',
      { pattern: { type: 'string', description: 'The pattern, relative to the working folder.' } },
      ['pattern'],
    ),
    run: async ({ pattern }, { cwd }) => {
      const wanted = globPattern(String(pattern ?? '*'))
      const found = walk(cwd).filter(path => wanted.test(path))
      return found.length ? cap(found.join('\n')) : 'No files match.'
    },
  },
  grep: {
    schema: schema(
      'grep',
      'Searches file contents in the working folder with a regular expression, and shows each matching line as path:line: text.',
      {
        pattern: { type: 'string', description: 'An extended regular expression.' },
        path: { type: 'string', description: 'A file or folder to search; leave out for the whole working folder.' },
        ignore_case: { type: 'boolean', description: 'Match upper and lower case alike.' },
      },
      ['pattern'],
    ),
    run: async ({ pattern, path, ignore_case }, { cwd, signal }) => {
      const where = relative(cwd, inside(cwd, path)) || '.'
      const args = ['-rnIE', ...[...SKIP].map(dir => `--exclude-dir=${dir}`), ...(ignore_case ? ['-i'] : []), '--', String(pattern ?? ''), where]
      try {
        const { stdout } = await exec('grep', args, { cwd, signal, maxBuffer: 8 * 2 ** 20 })
        const lines = stdout.trimEnd().split('\n')
        return cap(lines.slice(0, MAX_LINES).join('\n') + (lines.length > MAX_LINES ? `\n… ${lines.length - MAX_LINES} more matches` : ''))
      } catch (err) {
        // grep exits 1 when nothing matches.
        if ((err as { code?: number }).code === 1) return 'No matches.'
        throw new Error((err as { stderr?: string }).stderr?.trim() || String(err))
      }
    },
  },
  web_search: {
    schema: schema(
      'web_search',
      'Searches the web and lists the top results, each with its title, URL and a summary. Use it for anything current or outside the folder: news, weather, prices, releases, documentation. Results are local to where the user is, so "weather today" finds their weather without asking where they are. Then web_fetch the most promising result to read it.',
      { query: { type: 'string', description: 'What to search for, as you would type it into a search engine.' } },
      ['query'],
    ),
    run: async ({ query }, { mode, signal, ask }) => {
      const words = String(query ?? '').trim()
      if (!words) throw new Error('query is empty')
      if (mode !== 'auto' && ask && !(await ask('Web search', words))) return DECLINED
      const { results, note } = await searchWeb(words, signal)
      if (!results.length) return 'No results. Try other words.'
      const list = results.slice(0, 8).map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
      return cap([...(note ? [note] : []), ...list].join('\n\n'))
    },
  },
  web_fetch: {
    schema: schema(
      'web_fetch',
      'Fetches a web page and returns its text. Use it to read a result from web_search, or documentation and other public pages.',
      { url: { type: 'string', description: 'The full http or https URL.' } },
      ['url'],
    ),
    run: async ({ url }, { mode, signal, ask }) => {
      const address = String(url ?? '')
      if (!/^https?:\/\//.test(address)) throw new Error('url should start with http:// or https://')
      if (mode !== 'auto' && ask && !(await ask('Web fetch', address))) return DECLINED
      return cap(await readPage(address, signal))
    },
  },
}

export const toolSchemas = Object.values(TOOLS).map(tool => tool.schema)

/** Runs a tool call; a failure comes back as text for the model to read, marked as an error. */
export const runTool = async (name: string, input: Record<string, unknown>, context: ToolContext): Promise<{ output: string; error: boolean }> => {
  const tool = TOOLS[name]
  if (!tool) return { output: `There is no tool called ${name}. The tools are: ${Object.keys(TOOLS).join(', ')}.`, error: true }
  try {
    return { output: await tool.run(input, context), error: false }
  } catch (err) {
    return { output: err instanceof Error ? err.message : String(err), error: true }
  }
}

/**
 * Asks on screen before a tool runs, the way Claude's requests are asked.
 * "Always" lets that tool through for the rest of the conversation.
 */
export const asker = (store: SlotStore) => {
  const allowed = new Set<string>()
  return (tool: string, detail: string) =>
    new Promise<boolean>(answer => {
      if (allowed.has(tool)) return answer(true)
      store.setState({
        pending: {
          kind: 'permission',
          tool,
          detail,
          canAlways: true,
          resolve: choice => {
            store.setState({ pending: undefined })
            if (choice === 'always') allowed.add(tool)
            if (choice === 'no') store.push({ kind: 'note', text: `Declined ${tool}`, tone: 'dim' })
            answer(choice !== 'no')
          },
        },
      })
    })
}
