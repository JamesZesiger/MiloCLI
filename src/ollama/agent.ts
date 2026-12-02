// Milo's own agent loop for local models: send the conversation to Ollama,
// run any tools the model asks for, send back what they found, and go round
// until it answers without asking for more. Small models are quick to say
// they can't, so an answer like that gets sent back once or twice with a
// nudge to use the tools.
import { readFileSync } from 'node:fs'
import { mascot, persona } from '../characters.js'
import type { TurnEnd } from '../codex.js'
import { pick } from '../milo.js'
import type { SlotStore } from '../store.js'
import { chat, details, type Message, type ToolCall } from './api.js'
import { DECLINED, runTool, toolSchemas } from './tools.js'

// Rounds of tool calls in one turn before Milo stops it.
const MAX_STEPS = 25
// Times one turn's answer is sent back for giving up.
const MAX_NUDGES = 2
// Searches in one turn: more than this and the model is going round in circles,
// and search engines start turning Milo away.
const MAX_SEARCHES = 5

const GUIDE = [
  'You are working in a terminal app called Milo, in the folder the user is working in.',
  'Your tools only look: read_file, list_dir, glob and grep read the working folder; web_search searches the web and web_fetch reads a page. You cannot change files or run commands; say what to change instead.',
  'Use your tools before you answer. Never say you cannot access the internet, real-time or current information: you can, with web_search and web_fetch. For anything current (weather, news, prices, scores, releases, documentation), web_search first, then web_fetch the best result, and answer from what you read.',
  'Look before you answer questions about the code, and name the files and lines you mean.',
  "If a tool fails or finds nothing, try other words, another result or another file before giving up. Ask the user only for what your tools can't find out.",
].join('\n')

const NUDGE =
  'You have tools for this. Use them now rather than saying you cannot: web_search for anything current or on the web, then web_fetch a result to read it; read_file, list_dir, glob and grep for the folder. Then answer the question.'

// Answers that give up rather than look. The weak ones are only giving up
// when the model hasn't looked at anything yet: after a search, "I can't
// find…" may be the honest answer.
const GIVES_UP =
  /\b(real[- ]?time|up[- ]to[- ]date (information|data)|current (date|time|weather|events|information|data)|as an ai|(knowledge|training) (cutoff|data)|(internet|web) access|browse the (web|internet))\b/i
const MAY_GIVE_UP = /\b(don'?t|do not|can'?t|cannot|unable to|not able to)\b[^.]{0,40}\b(access|browse|check|look up|retrieve|fetch|provide|know)\b/i

/** Whether an answer gives up instead of using the tools; `looked` is whether it used any this turn. */
export const gaveUp = (text: string, looked: boolean) => !text.trim() || GIVES_UP.test(text) || (!looked && MAY_GIVE_UP.test(text))

/** Today, as the system prompt states it: models don't know the date unless told. */
const today = () =>
  new Date().toLocaleString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })

const PLAN = 'Plan mode is on: look around and propose a plan, but change nothing until the user switches modes.'

const known = new Map<string, Promise<{ capabilities: string[]; context?: number }>>()

/** What a model can do and its context size, asked once per model. */
export const modelInfo = (model: string) => {
  if (!known.has(model)) known.set(model, details(model).catch(err => (known.delete(model), Promise.reject(err))))
  return known.get(model)!
}

/** The system message a conversation starts with. */
export const systemMessage = (mode: string, instructions = persona()): Message => ({
  role: 'system',
  content: [instructions, GUIDE, `It is now ${today()}.`, mode === 'plan' ? PLAN : ''].filter(Boolean).join('\n\n'),
})

export type Turn = TurnEnd & {
  /** The last thing the model said. */
  reply: string
  /** Each tool call, as name and what it was given. */
  calls: string[]
  /** Percent of the model's context the conversation fills. */
  contextPct?: number
}

const describeCall = (call: ToolCall) => {
  const input = call.function.arguments ?? {}
  const key = ['path', 'pattern', 'url', 'query'].find(k => typeof input[k] === 'string')
  return key ? String(input[key]) : ''
}

/**
 * Sends `text` to `model` on the end of `messages`, which it extends with the
 * whole turn so the next prompt carries on. With a `store`, the turn shows in
 * that session's log as it happens.
 */
export const run = async (options: {
  cwd: string
  model: string
  mode: string
  messages: Message[]
  text: string
  images?: string[]
  signal: AbortSignal
  store?: SlotStore
  ask?: (tool: string, detail: string) => Promise<boolean>
}): Promise<Turn> => {
  const { cwd, model, mode, messages, text, signal, store, ask } = options
  const calls: string[] = []
  let reply = ''
  let contextPct: number | undefined
  const say = (note: string) => store?.push({ kind: 'note', text: note, tone: 'dim' })
  try {
    const info = await modelInfo(model)
    const tools = info.capabilities.includes('tools') ? toolSchemas : undefined
    if (!tools && !messages.some(m => m.role === 'user')) say(`${model} can't use tools, so it answers from what it knows.`)
    const images = options.images?.length && info.capabilities.includes('vision') ? options.images.map(path => readFileSync(path).toString('base64')) : undefined
    if (options.images?.length && !images) say(`${model} can't see images, so it gets only the text.`)
    messages.push({ role: 'user', content: text, ...(images ? { images } : {}) })

    let nudges = 0
    for (let step = 0; step < MAX_STEPS; step++) {
      let content = ''
      const asked: ToolCall[] = []
      let entry = -1
      for await (const chunk of chat({ model, messages, tools, signal })) {
        const piece = chunk.message?.content ?? ''
        if (piece) {
          content += piece
          store?.setState(s => {
            if (entry >= 0) return { entries: s.entries.map((e, i) => (i === entry ? { kind: 'assistant', text: content } : e)) }
            entry = s.entries.length
            return { entries: [...s.entries, { kind: 'assistant', text: content }] }
          })
        }
        asked.push(...(chunk.message?.tool_calls ?? []))
        if (chunk.done && info.context && chunk.prompt_eval_count != null)
          contextPct = Math.round(((chunk.prompt_eval_count + (chunk.eval_count ?? 0)) / info.context) * 100)
      }
      messages.push({ role: 'assistant', content, ...(asked.length ? { tool_calls: asked } : {}) })
      if (content.trim()) reply = content
      if (!asked.length) {
        if (!tools || nudges >= MAX_NUDGES || !gaveUp(content, calls.length > 0)) return { ok: true, reply, calls, contextPct }
        nudges++
        say(`Sent ${model} back to look it up with its tools.`)
        messages.push({ role: 'user', content: NUDGE })
        continue
      }

      for (const [i, call] of asked.entries()) {
        const name = call.function.name
        const detail = describeCall(call)
        const id = `local-${Date.now()}-${step}-${i}`
        calls.push(`${name} ${detail}`.trim())
        store?.push({ kind: 'tool', id, name, detail, status: 'running' })
        store?.setState(s => ({ mood: 'working', currentTool: name, turnTools: s.turnTools + 1, status: pick(mascot().verbs) }))
        const searches = calls.filter(c => c.startsWith('web_search')).length
        const result =
          name === 'web_search' && searches > MAX_SEARCHES
            ? { output: `That's ${MAX_SEARCHES} searches this turn. Read a result with web_fetch, or answer with what you have.`, error: true }
            : await runTool(name, call.function.arguments ?? {}, { cwd, mode, signal, ask })
        store?.setState(s => ({
          entries: s.entries.map(e =>
            e.kind === 'tool' && e.id === id
              ? { ...e, status: result.error ? 'error' : result.output === DECLINED ? 'error' : 'done', error: result.error ? result.output : undefined }
              : e,
          ),
          mood: 'thinking',
          currentTool: undefined,
        }))
        messages.push({ role: 'tool', tool_name: name, content: result.error ? `Error: ${result.output}` : result.output })
        if (signal.aborted) return { ok: false, stopped: true, reply, calls, contextPct }
      }
    }
    return { ok: false, stopped: false, error: `stopped after ${MAX_STEPS} rounds of tool calls`, reply, calls, contextPct }
  } catch (err) {
    if (signal.aborted) return { ok: false, stopped: true, reply, calls, contextPct }
    return { ok: false, stopped: false, error: err instanceof Error ? err.message : String(err), reply, calls, contextPct }
  }
}
