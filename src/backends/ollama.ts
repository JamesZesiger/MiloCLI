// Local models through Ollama, run by Milo's own agent loop (see
// ../ollama/agent.ts). The conversation lives here, in memory, so it lasts
// through a move or a new personality but not past Milo closing.
import { randomUUID } from 'node:crypto'
import { persona } from '../characters.js'
import { installed, installedNames, type Message } from '../ollama/api.js'
import { run, systemMessage } from '../ollama/agent.js'
import { startPull } from '../ollama/downloads.js'
import { ensureServer } from '../ollama/server.js'
import { asker } from '../ollama/tools.js'
import { type Backend, type Context } from './backend.js'

/** qwen3:8b, llama3.2 (which Ollama reads as llama3.2:latest), or anything written ollama:<name>. */
export const isLocalModel = (name: string) => {
  const model = localName(name)
  return /^ollama:/i.test(name) || model.includes(':') || installedNames.has(model) || installedNames.has(`${model}:latest`)
}

export const localName = (name: string) => name.trim().replace(/^ollama:/i, '')

const GPU_HINT =
  "Ollama is running in podman without the GPU, so models run on the CPU. To use the GPU, install nvidia-container-toolkit, run `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`, then `podman rm -f milo-ollama` and switch to the model again."

export const ollamaBackend = ({ store, endTurn }: Context): Backend => {
  const { getState, setState, push } = store
  const ask = asker(store)
  let model: string | undefined
  let messages: Message[] = []
  let turn: AbortController | undefined
  let hinted = false

  const say = (text: string) => setState({ status: text })

  /** Ollama is running, or a note says why not. */
  const ready = async () => {
    const server = await ensureServer(say)
    if (!server.ok) {
      push({ kind: 'note', text: server.error, tone: 'error' })
      return false
    }
    if (server.container && !server.gpu && !hinted) {
      hinted = true
      push({ kind: 'note', text: GPU_HINT, tone: 'dim' })
    }
    return true
  }

  /** Offers to download a model that isn't here yet. */
  const offerPull = async (name: string) => {
    const models = await installed().catch(() => [])
    if (models.some(m => m.name === name || m.name === `${name}:latest`)) return
    if (!(await ask('Download', `${name} isn't downloaded yet. Pull it from ollama.com?`))) return
    push({ kind: 'note', text: `Pulling ${name}; /models shows how far along it is.`, tone: 'dim' })
    startPull(name, download =>
      push(
        download.error
          ? { kind: 'note', text: `Couldn't pull ${name}: ${download.error}`, tone: 'error' }
          : { kind: 'note', text: `Pulled ${name}. It's ready.`, tone: 'dim' },
      ),
    )
  }

  return {
    label: 'Ollama',
    owns: isLocalModel,
    start: resume => {
      // A restart on the same conversation keeps it; anything else starts over.
      if (!resume || resume !== getState().sessionId) messages = []
      setState({ sessionId: resume, model: model ?? 'Ollama', usage: 'local', commands: [] })
    },
    send: (text, prompt, handoff) => {
      const current = new AbortController()
      turn = current
      void (async () => {
        if (!model) {
          push({ kind: 'note', text: 'Pick a local model first: /models, or /model <name>.', tone: 'error' })
          return endTurn('no model')
        }
        const up = await ready()
        if (current !== turn) return
        if (!up) return endTurn('error')
        if (!getState().sessionId) setState({ sessionId: `local-${randomUUID()}` })
        // The mode and personality can change between prompts.
        messages[0] = systemMessage(getState().mode, persona())
        const end = await run({
          cwd: getState().cwd,
          model,
          mode: getState().mode,
          messages,
          text: handoff ? handoff + text : text,
          images: [...prompt.images, ...prompt.frames],
          signal: current.signal,
          store,
          ask,
        })
        if (current !== turn) return
        turn = undefined
        if (end.contextPct !== undefined) setState({ contextPct: end.contextPct })
        if (!end.ok && end.error) push({ kind: 'note', text: `${model}: ${end.error}`, tone: 'error' })
        endTurn(end.ok ? undefined : end.stopped ? 'interrupted' : 'error')
      })()
    },
    interrupt: () => turn?.abort(),
    close: () => {
      turn?.abort()
      turn = undefined
    },
    // Each turn reads the mode as it starts.
    setMode: async () => {},
    refresh: () => setState({ usage: 'local' }),
    use: async name => {
      model = localName(name)
      setState({ model })
      if (await ready()) await offerPull(model)
      return `Now talking to ${model}, running on this machine.`
    },
  }
}
