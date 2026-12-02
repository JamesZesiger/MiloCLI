// Ollama's HTTP API, the parts Milo uses: what's installed and loaded, pulling
// and deleting models, and chat with tools. Streaming answers come as one JSON
// object per line.
import { baseUrl } from './server.js'

export type Installed = { name: string; size: number; modified_at: string; details?: { parameter_size?: string; quantization_level?: string } }
export type Loaded = { name: string; size: number; size_vram: number; expires_at: string }

export type ToolCall = { function: { name: string; arguments: Record<string, unknown> } }
export type Message =
  | { role: 'system' | 'user'; content: string; images?: string[] }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; content: string; tool_name: string }
export type ToolSchema = {
  type: 'function'
  function: { name: string; description: string; parameters: { type: 'object'; properties: Record<string, unknown>; required: string[] } }
}

const call = async (path: string, init?: RequestInit) => {
  const response = await fetch(`${baseUrl()}${path}`, init)
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const error = (() => {
      try {
        return (JSON.parse(body) as { error?: string }).error
      } catch {
        return undefined
      }
    })()
    throw new Error(error ?? `Ollama answered ${response.status} to ${path}`)
  }
  return response
}

const post = (path: string, body: unknown, signal?: AbortSignal) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })

/** Each JSON object in a streamed answer, as it arrives. */
async function* lines<T>(response: Response): AsyncGenerator<T> {
  const decoder = new TextDecoder()
  let buffered = ''
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end).trim()
      buffered = buffered.slice(end + 1)
      if (line) yield JSON.parse(line) as T
    }
  }
  if (buffered.trim()) yield JSON.parse(buffered) as T
}

/** Installed model names, as of the last time Milo asked, for telling a local model's name at once. */
export const installedNames = new Set<string>()

export const installed = async () => {
  const { models } = (await (await call('/api/tags')).json()) as { models: Installed[] }
  installedNames.clear()
  for (const model of models) installedNames.add(model.name)
  return models
}

export const loaded = async () => ((await (await call('/api/ps')).json()) as { models: Loaded[] }).models

/** What a model can do ("tools", "vision", "thinking"…) and how much context it takes. */
export const details = async (model: string) => {
  const info = (await (await post('/api/show', { model })).json()) as { capabilities?: string[]; model_info?: Record<string, unknown> }
  const context = Object.entries(info.model_info ?? {}).find(([key]) => key.endsWith('.context_length'))?.[1]
  return { capabilities: info.capabilities ?? [], context: typeof context === 'number' ? context : undefined }
}

export const remove = async (model: string) => {
  await call('/api/delete', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) })
}

/** Takes a model out of memory now, rather than when it times out. */
export const unload = async (model: string) => {
  await post('/api/generate', { model, keep_alive: 0 })
}

export type Progress = { status: string; completed: number; total: number }

type PullLine = { status: string; digest?: string; total?: number; completed?: number; error?: string }

/** Adds up a pull's layers: each line reports one layer by its digest. */
export const tally = () => {
  const layers = new Map<string, { total: number; completed: number }>()
  return (line: PullLine): Progress => {
    if (line.digest && line.total) layers.set(line.digest, { total: line.total, completed: line.completed ?? 0 })
    let total = 0
    let completed = 0
    for (const layer of layers.values()) {
      total += layer.total
      completed += layer.completed
    }
    return { status: line.status, completed, total }
  }
}

/** Downloads a model, reporting progress as it goes. */
export const pull = async (model: string, signal: AbortSignal, onProgress: (progress: Progress) => void) => {
  const add = tally()
  for await (const line of lines<PullLine>(await post('/api/pull', { model }, signal))) {
    if (line.error) throw new Error(line.error)
    onProgress(add(line))
  }
}

export type ChatChunk = {
  message?: { content?: string; thinking?: string; tool_calls?: ToolCall[] }
  done: boolean
  prompt_eval_count?: number
  eval_count?: number
  error?: string
}

export const chat = async function* (options: { model: string; messages: Message[]; tools?: ToolSchema[]; signal: AbortSignal }) {
  const { model, messages, tools, signal } = options
  for await (const chunk of lines<ChatChunk>(await post('/api/chat', { model, messages, tools, stream: true }, signal))) {
    if (chunk.error) throw new Error(chunk.error)
    yield chunk
  }
}
