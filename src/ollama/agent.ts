// Milo's own agent loop for local models: send the conversation to Ollama,
// run any tools the model asks for, send back what they found, and go round
// until it answers without asking for more.
import { readFileSync } from 'node:fs'
import { mascot, persona } from '../characters.js'
import type { TurnEnd } from '../codex.js'
import { pick } from '../milo.js'
import type { SlotStore } from '../store.js'
import { chat, details, type Message, type ToolCall } from './api.js'
import { DECLINED, runTool, toolSchemas } from './tools.js'

// Rounds of tool calls in one turn before Milo stops it.
const MAX_STEPS = 25

const GUIDE = [
  'You are working in a terminal app called Milo, in the folder the user is working in.',
  'Your tools only look: read_file, list_dir, glob and grep read the working folder, and web_fetch reads a web page. You cannot change files or run commands; say what to change instead.',
  'Look before you answer questions about the code, and name the files and lines you mean.',
].join('\n')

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
  content: [instructions, GUIDE, mode === 'plan' ? PLAN : ''].filter(Boolean).join('\n\n'),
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
  const key = ['path', 'pattern', 'url'].find(k => typeof input[k] === 'string')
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
      if (!asked.length) return { ok: true, reply, calls, contextPct }

      for (const [i, call] of asked.entries()) {
        const name = call.function.name
        const detail = describeCall(call)
        const id = `local-${Date.now()}-${step}-${i}`
        calls.push(`${name} ${detail}`.trim())
        store?.push({ kind: 'tool', id, name, detail, status: 'running' })
        store?.setState(s => ({ mood: 'working', currentTool: name, turnTools: s.turnTools + 1, status: pick(mascot().verbs) }))
        const result = await runTool(name, call.function.arguments ?? {}, { cwd, mode, signal, ask })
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
