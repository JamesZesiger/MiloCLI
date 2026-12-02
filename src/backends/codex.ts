// OpenAI models through Codex (see ../codex.ts): one turn per prompt, on a
// thread that carries the conversation from one prompt to the next.
import * as codex from '../codex.js'
import { type Backend, type Context } from './backend.js'

export const codexBackend = ({ store, endTurn }: Context): Backend => {
  const { getState, setState, push } = store
  let turn: AbortController | undefined
  // undefined is Codex's own default model.
  let model: string | undefined

  const refresh = () => {
    const id = getState().sessionId
    const found = id ? codex.status(id) : {}
    setState(s => ({
      model: found.model ?? s.model,
      contextPct: found.contextPct ?? s.contextPct,
      usage: found.usage ?? s.usage,
    }))
  }

  return {
    label: 'Codex',
    owns: codex.isCodexModel,
    start: resume => {
      setState({ sessionId: resume, model: model ? codex.modelName(model) : 'Codex', commands: [] })
      if (resume) refresh()
    },
    send: (text, prompt, handoff) => {
      const current = new AbortController()
      turn = current
      void codex
        .run({
          cwd: getState().cwd,
          store,
          threadId: getState().sessionId,
          model,
          mode: getState().mode,
          text: handoff ? handoff + text : text,
          images: [...prompt.images, ...prompt.frames],
          signal: current.signal,
          onThread: id => current === turn && setState({ sessionId: id }),
        })
        .then(end => {
          if (current !== turn) return
          turn = undefined
          if (!end.ok && end.error) push({ kind: 'note', text: `Codex: ${end.error}`, tone: 'error' })
          endTurn(end.ok ? undefined : end.stopped ? 'interrupted' : 'error')
        })
    },
    interrupt: () => turn?.abort(),
    close: () => {
      turn?.abort()
      turn = undefined
    },
    // Codex picks its sandbox from the mode at the start of each turn.
    setMode: async () => {},
    refresh,
    use: async name => {
      model = name.toLowerCase() === 'codex' ? undefined : name
      setState({ model: model ? codex.modelName(model) : 'Codex' })
      return model ? `Now talking to ${getState().model} through Codex.` : 'Now talking to Codex.'
    },
  }
}
