// The background sessions for the full-screen app. Each one sends prompts to
// its backend (Claude Code, Codex with an OpenAI model picked, or Ollama with
// a local one; see backends/), queues the ones sent mid-turn, and stops, moves and switches it.
// Several can run at once, each in its own folder; the exports act on the one
// on screen.
import { deleteSession, type PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import { statSync } from 'node:fs'
import { settings } from './settings.js'
import { clip, summarize, type Backend } from './backends/backend.js'
import { claude } from './backends/claude.js'
import { codexBackend } from './backends/codex.js'
import { ollamaBackend } from './backends/ollama.js'
import { history } from './commands.js'
import { withAttachments } from './images.js'
import { mascot } from './characters.js'
import { pick } from './milo.js'
import { MODES } from './settings.js'
import { activeKey, addSlot, getSlots, removeSlot, showSlot, storeFor, type Entry, type Provider } from './store.js'

export { summarize }

// --- Handing the conversation across a switch ------------------------------

// Claude Code and Codex can't read each other's conversations, so a switch
// sends the new one what's on screen: prompts, replies and tool calls, newest
// first to stay when it's long.
const HANDOFF_CHARS = 8000

const transcript = (entries: Entry[]) => {
  const lines: string[] = []
  let size = 0
  for (const e of [...entries].reverse()) {
    const line =
      e.kind === 'user'
        ? `User: ${e.text}`
        : e.kind === 'assistant'
          ? `Assistant: ${clip(e.text, 600)}`
          : e.kind === 'tool'
            ? `  (${e.name} ${e.detail}${e.status === 'error' ? ', failed' : ''})`
            : undefined
    if (!line) continue
    if (size + line.length > HANDOFF_CHARS) break
    lines.unshift(line)
    size += line.length + 1
  }
  return lines.join('\n')
}

const handoffFrom = (entries: Entry[], from: string) => {
  const earlier = transcript(entries)
  if (!earlier) return undefined
  return [
    `This conversation started with ${from} in this folder. Here is what happened so far, for context; the user's new message follows it.`,
    '<earlier-conversation>',
    earlier,
    '</earlier-conversation>',
    '',
    '',
  ].join('\n')
}

// How long a backend gets to end the turn after an interrupt before Milo
// stops waiting and restarts it.
const STOP_GRACE_MS = 3000

// --- One session -----------------------------------------------------------

/** A session that writes to slot `key` and works in that slot's folder. */
const createSession = (key: string) => {
  const store = storeFor(key)
  const { getState, setState, push } = store

  const context = { store, endTurn: (failure?: string, cost?: string) => endTurn(failure, cost), forceStop: () => forceStop() }
  const claudeCode = claude(context)
  // The first that claims a model's name runs it: Ollama before Codex, so a
  // local gpt-oss:20b stays local, and Claude takes whatever's left.
  const backends: Record<Provider, Backend> = { ollama: ollamaBackend(context), codex: codexBackend(context), claude: claudeCode }
  const backend = () => backends[getState().provider]
  const queued: string[] = []

  /** A turn is over: says how it went, then moves, restyles or sends the next prompt. */
  const endTurn = (failure?: string, cost = '') => {
    clearStop()
    const ms = Date.now() - getState().turnStarted
    const outcome = failure === undefined ? `${mascot().name} ${pick(mascot().past)}` : `Stopped (${failure})`
    push({ kind: 'note', text: `${outcome} · ${Math.max(1, Math.round(ms / 1000))}s${cost}`, tone: failure === undefined ? 'dim' : 'error' })
    setState({ busy: false, mood: failure === undefined ? 'idle' : 'error', status: outcome, lastTurnMs: ms, currentTool: undefined })
    backend().refresh()
    if (movedTo || restyled) follow()
    const next = queued.shift()
    if (next !== undefined) submit(next)
  }

  const start = (resume?: string, permissionMode?: PermissionMode) => backend().start(resume, permissionMode)

  const close = () => {
    clearStop()
    Object.values(backends).forEach(b => b.close())
  }

  /** Sends a prompt; one sent while the backend is busy waits for the turn to end. */
  const submit = (text: string) => {
    if (getState().busy) {
      queued.push(text)
      push({ kind: 'note', text: `Queued: ${clip(text, 60)}`, tone: 'dim' })
      return
    }
    const prompt = withAttachments(text)
    push({ kind: 'user', text, images: prompt.images, videos: prompt.videos, files: prompt.files })
    for (const problem of prompt.problems) push({ kind: 'note', text: problem, tone: 'error' })
    setState({ busy: true, mood: 'thinking', status: pick(mascot().verbs), turnStarted: Date.now(), turnTools: 0 })
    // The first prompt after a switch carries the conversation so far.
    const before = handoff
    handoff = undefined
    backend().send(text, prompt, before)
  }

  // The conversation so far, sent with the first prompt after a switch.
  let handoff: string | undefined

  // --- Stopping a reply ------------------------------------------------------

  let stopTimer: NodeJS.Timeout | undefined

  const clearStop = () => {
    clearTimeout(stopTimer)
    stopTimer = undefined
  }

  /** Abandons a turn that won't end: restarts the backend on the same conversation. */
  const forceStop = () => {
    clearStop()
    if (!getState().busy) return
    const id = getState().sessionId
    close()
    queued.length = 0
    push({ kind: 'note', text: `${backend().label} didn't stop, so Milo restarted it.`, tone: 'error' })
    setState({
      busy: false,
      mood: 'idle',
      status: 'Stopped',
      agents: 0,
      currentTool: undefined,
      pending: undefined,
      showDiff: false,
    })
    start(id)
  }

  /** Asks the backend to stop; asking again, or no answer in time, forces it. */
  const interrupt = () => {
    if (stopTimer) return forceStop()
    queued.length = 0
    const asking = getState().pending
    if (asking?.kind === 'permission') asking.resolve('no')
    setState({ status: 'Stopping' })
    stopTimer = setTimeout(forceStop, STOP_GRACE_MS)
    backend().interrupt()
  }

  /**
   * A fresh conversation, or an earlier Claude Code one picked up where it left
   * off; resuming one goes back to Claude.
   */
  const restart = async (resume?: string) => {
    const entries = resume ? await history(resume, summarize, getState().cwd) : []
    if (resume) setState({ provider: 'claude' })
    handoff = undefined
    // Keep the mode the user picked; a new session would start in the default.
    const mode = getState().mode as PermissionMode
    close()
    queued.length = 0
    setState({
      entries: resume ? [...entries, { kind: 'note', text: 'Resumed this conversation.', tone: 'dim' }] : [],
      busy: false,
      mood: 'idle',
      status: resume ? 'Resumed' : 'Fresh start',
      agents: 0,
      contextPct: undefined,
      usage: undefined,
      lastDiff: undefined,
      showDiff: false,
      pending: undefined,
      // Known now, not only once Claude Code first answers, so the sessions
      // list doesn't offer the same conversation again as a saved one.
      sessionId: resume,
    })
    start(resume, MODES.includes(mode) ? mode : undefined)
  }

  // --- Following the command line's folder, and a new personality ----------

  // A backend's working folder and system prompt are fixed when it starts, so
  // a new folder or mascot means restarting it on the same conversation.
  // Mid-turn, that waits for the turn to end.
  let movedTo: string | undefined
  let restyled = false

  const follow = () => {
    const dir = movedTo
    movedTo = undefined
    const moving = !!dir && dir !== getState().cwd
    if (!moving && !restyled) return
    if (moving)
      try {
        if (!statSync(dir).isDirectory()) throw new Error('not a folder')
        if (activeKey() === key) process.chdir(dir)
        setState({ cwd: dir })
      } catch (err) {
        push({ kind: 'note', text: `Couldn't move to ${dir}: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
        return
      }
    restyled = false
    const { sessionId, mode } = getState()
    close()
    setState({ agents: 0 })
    start(sessionId, MODES.includes(mode as PermissionMode) ? (mode as PermissionMode) : undefined)
    if (moving) push({ kind: 'note', text: `Now working in ${dir}`, tone: 'dim' })
  }

  /** Moves the backend to `dir`, once any reply in progress has finished. */
  const moveTo = (dir: string) => {
    movedTo = dir
    if (getState().busy) push({ kind: 'note', text: `Moving to ${dir} once this reply ends`, tone: 'dim' })
    else follow()
  }

  /** Restarts the backend with the current mascot's personality, once any reply in progress has finished. */
  const restyle = () => {
    restyled = true
    if (getState().busy) push({ kind: 'note', text: 'The new personality starts once this reply ends.', tone: 'dim' })
    else follow()
  }

  const setMode = async (mode: PermissionMode) => {
    await backend().setMode(mode)
    setState({ mode })
  }

  /**
   * Switches model, moving to whichever backend runs it ("codex" for Codex's
   * default, qwen3:8b for a local one); a move starts a fresh conversation. Returns false for a Claude
   * model while on Claude, which /model handles itself.
   */
  const useModel = async (name: string): Promise<boolean> => {
    const to = (Object.keys(backends) as Provider[]).find(p => backends[p].owns(name))!
    const from = getState().provider
    if (to === 'claude' && from === 'claude') return false
    if (to === from) {
      await backend().use(name)
      push({ kind: 'note', text: `${backend().label} now uses ${getState().model}.`, tone: 'dim' })
      return true
    }
    const kept = getState().entries
    setState({ provider: to, model: '' })
    await restart()
    const now = await backend().use(name)
    // The conversation stays on screen, and goes along with the next prompt.
    handoff = handoffFrom(kept, backends[from].label)
    setState(s => ({
      entries: [...kept, ...s.entries, { kind: 'note', text: handoff ? `${now} It gets the conversation so far with your next message.` : now, tone: 'dim' }],
    }))
    return true
  }

  /** Shift+Tab: the next permission mode, skipping any this account can't use. */
  const cycleMode = async () => {
    const from = MODES.indexOf(getState().mode as PermissionMode)
    for (let step = 1; step < MODES.length; step++) {
      const mode = MODES[(from + step) % MODES.length]!
      try {
        await setMode(mode)
        return
      } catch {
        // Not available here: try the next one.
      }
    }
  }

  return { current: claudeCode.query, start, close, submit, interrupt, restart, moveTo, restyle, setMode, useModel, cycleMode }
}

type Session = ReturnType<typeof createSession>

// --- Every open session ----------------------------------------------------

const sessions = new Map<string, Session>(getSlots().map(slot => [slot.key, createSession(slot.key)]))
const active = () => sessions.get(activeKey())!

export { MODES }

/** The running Claude Code session on screen, for commands that ask it directly. */
export const current = () => active().current()
export const start = (resume?: string, permissionMode?: PermissionMode) => active().start(resume, permissionMode)
export const submit = (text: string) => active().submit(text)
export const interrupt = () => active().interrupt()
export const restart = (resume?: string) => active().restart(resume)
export const moveTo = (dir: string) => active().moveTo(dir)
export const setMode = (mode: PermissionMode) => active().setMode(mode)
export const useModel = (name: string) => active().useModel(name)
export const cycleMode = () => active().cycleMode()
/** Every session takes on the current mascot's personality. */
export const restyle = () => sessions.forEach(session => session.restyle())
export const closeAll = () => sessions.forEach(session => session.close())

/** Puts slot `key` on screen, and moves Milo into its folder. */
export const show = (key: string) => {
  showSlot(key)
  try {
    process.chdir(storeFor(key).getState().cwd)
  } catch {
    // The folder has gone; the session still shows.
  }
}

/**
 * Opens another session in `cwd`, alongside the rest, and shows it: a fresh
 * conversation, or a saved Claude Code one picked up where it left off.
 */
export const open = async (cwd: string, resume?: string) => {
  const already = resume && getSlots().find(slot => slot.state.sessionId === resume)
  if (already) {
    show(already.key)
    return already.key
  }
  const mode = storeFor(activeKey()).getState().mode as PermissionMode
  const key = addSlot(cwd, { mode: MODES.includes(mode) ? mode : (settings.defaultMode ?? 'default') })
  const session = createSession(key)
  sessions.set(key, session)
  show(key)
  await session.restart(resume)
  return key
}

/** Stops and forgets slot `key`; the last one can't go. */
export const closeSession = (key: string) => {
  const session = sessions.get(key)
  if (!session || sessions.size < 2) return false
  session.close()
  sessions.delete(key)
  const wasShown = activeKey() === key
  removeSlot(key)
  if (wasShown) show(activeKey())
  return true
}

/**
 * Deletes a conversation for good. An open one is closed first, so Claude Code
 * stops writing to it; the last open one becomes a fresh conversation instead.
 */
export const remove = async ({ key, sessionId, dir }: { key?: string; sessionId?: string; dir?: string }) => {
  const open = getSlots().find(slot => (key ? slot.key === key : !!sessionId && slot.state.sessionId === sessionId))
  if (open) {
    const was = open.state
    if (!closeSession(open.key)) await sessions.get(open.key)!.restart()
    // A stopped Claude Code can take a moment to finish writing its file.
    if (was.busy) await new Promise(resolve => setTimeout(resolve, 500))
  }
  if (sessionId) await deleteSession(sessionId, { dir })
}
