// Claude Code through the Agent SDK: one long-lived session per slot, fed a
// message per prompt. Its messages become log entries, and its permission
// requests and questions go to the screen.
import {
  query,
  type CanUseTool,
  type PermissionMode,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { commandNames, syntheticText } from '../commands.js'
import { mascot, persona } from '../characters.js'
import * as delegate from '../delegate.js'
import type { Content } from '../images.js'
import { pick } from '../milo.js'
import type { Choice, Diff, Entry, Question } from '../store.js'
import { summarize, type Backend, type Context } from './backend.js'

const DECLINED = 'The user declined this action.'

// --- Input queue: one long-lived session, fed a message per prompt ---------

// Each session gets its own inbox, so a closed session's generator can't
// wake up later and swallow prompts meant for the next one.
const createInbox = () => {
  const pending: SDKUserMessage[] = []
  let wake: (() => void) | undefined
  let closed = false
  async function* messages(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (pending.length) yield pending.shift()!
      if (closed) return
      await new Promise<void>(resolve => (wake = resolve))
    }
  }
  return {
    messages: messages(),
    send: (content: Content) => {
      pending.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null })
      wake?.()
    },
    close: () => {
      closed = true
      pending.length = 0
      wake?.()
    },
  }
}

// --- Helpers ---------------------------------------------------------------

const readIfSmall = (file: string) => {
  try {
    return existsSync(file) && statSync(file).size < 512 * 1024 ? readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

/**
 * Starts Claude Code in a session of its own, away from Milo's terminal.
 * Otherwise it can write to the terminal directly, as "[Request interrupted by
 * user]" when Milo closes it mid-reply, and that shows after Milo has left the
 * screen. Its stderr goes unread, so it's dropped rather than left to fill up.
 */
const spawnClaudeCode = ({ command, args, cwd, env, signal }: SpawnOptions) =>
  spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true })

const CONTEXT_LINES = 3

/** An edit shown where it sits in the file, with a few lines either side. */
const editInContext = (file: string, oldText: string, newText: string): Diff => {
  const content = readIfSmall(file)
  const at = oldText ? content.indexOf(oldText) : -1
  if (at < 0) return { file, before: oldText, after: newText, start: 1 }
  const lines = content.split('\n')
  const first = content.slice(0, at).split('\n').length - 1
  const last = first + oldText.split('\n').length - 1
  const from = Math.max(0, first - CONTEXT_LINES)
  const before = lines.slice(from, Math.min(lines.length, last + CONTEXT_LINES + 1)).join('\n')
  const offset = at - lines.slice(0, from).reduce((n, line) => n + line.length + 1, 0)
  const after = before.slice(0, offset) + newText + before.slice(offset + oldText.length)
  return { file, before, after, start: from + 1 }
}

/** The before and after text of a file edit, for the side-by-side view. */
const diffFor = (tool: string, input: Record<string, unknown>): Diff | undefined => {
  const file = typeof input.file_path === 'string' ? input.file_path : undefined
  if (!file) return undefined
  if (tool === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string')
    return editInContext(file, input.old_string, input.new_string)
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
    const edits = input.edits as { old_string: string; new_string: string }[]
    return {
      file,
      before: edits.map(e => e.old_string).join('\n⋯\n'),
      after: edits.map(e => e.new_string).join('\n⋯\n'),
      start: 1,
    }
  }
  if (tool === 'Write' && typeof input.content === 'string')
    return { file, before: readIfSmall(file), after: input.content, start: 1 }
  return undefined
}

const toolName = (name: string) => (name === delegate.TOOL ? 'Codex agent' : name === delegate.LOCAL_TOOL ? 'Local agent' : name)

/** claude-opus-5-5 → Opus 5.5; anything else as given. */
const modelName = (id: string) => {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:\b|$)/.exec(id)
  if (!match) return id
  const [, family, major, minor] = match
  return `${family![0]!.toUpperCase()}${family!.slice(1)} ${major}${minor ? `.${minor}` : ''}`
}

// --- The backend -----------------------------------------------------------

export const claude = ({ store, endTurn, forceStop }: Context): Backend & { query: () => ReturnType<typeof query> | undefined } => {
  const { getState, setState, push } = store
  let inbox: ReturnType<typeof createInbox> | undefined

  const appendText = (text: string) =>
    setState(s => {
      const last = s.entries.at(-1)
      if (last?.kind === 'assistant')
        return { entries: [...s.entries.slice(0, -1), { ...last, text: last.text + text }] }
      return { entries: [...s.entries, { kind: 'assistant', text }] }
    })

  const updateTool = (id: string, patch: Partial<Extract<Entry, { kind: 'tool' }>>) =>
    setState(s => ({ entries: s.entries.map(e => (e.kind === 'tool' && e.id === id ? { ...e, ...patch } : e)) }))

  // Subagents: Agent tool calls in flight plus background tasks.
  const agentCalls = new Set<string>()
  const tasks = new Set<string>()
  const countAgents = () => setState({ agents: agentCalls.size + tasks.size })

  // --- Permissions and questions: Claude asks, the screen answers ------------

  const canUseTool: CanUseTool = (tool, input, { signal, suggestions, decisionReason }) =>
    new Promise(resolve => {
      signal.addEventListener('abort', () => {
        setState({ pending: undefined, showDiff: false })
        resolve({ behavior: 'deny', message: DECLINED })
      })

      if (tool === 'AskUserQuestion') {
        setState({
          pending: {
            kind: 'question',
            questions: (input.questions ?? []) as Question[],
            index: 0,
            answers: {},
            resolve: answers => {
              setState({ pending: undefined })
              resolve({ behavior: 'allow', updatedInput: { ...input, answers } })
            },
          },
        })
        return
      }

      const diff = diffFor(tool, input)
      const canAlways = !!suggestions?.length
      setState(s => ({
        showDiff: !!diff,
        lastDiff: diff ?? s.lastDiff,
        pending: {
          kind: 'permission',
          tool: toolName(tool),
          detail: summarize(input),
          reason: decisionReason,
          diff,
          canAlways,
          resolve: (choice: Choice) => {
            setState({ pending: undefined, showDiff: false })
            if (choice === 'no') {
              push({ kind: 'note', text: `Declined ${toolName(tool)}`, tone: 'dim' })
              resolve({ behavior: 'deny', message: DECLINED })
            } else if (choice === 'always' && canAlways)
              resolve({ behavior: 'allow', updatedInput: input, updatedPermissions: suggestions })
            else resolve({ behavior: 'allow', updatedInput: input })
          },
        },
      }))
    })

  // --- The Claude Code session ----------------------------------------------

  let session: ReturnType<typeof query> | undefined
  // The Codex and local agent tools given to this session's Claude.
  let tools: ReturnType<typeof delegate.server> | undefined
  let localTools: ReturnType<typeof delegate.localServer> | undefined
  // Plans with a usage limit (Pro, Max, Team, Enterprise) don't charge per token,
  // so the SDK's dollar estimate only means something without a subscription.
  let billedPerToken = false

  // Also picks up a model changed with /model.
  const refreshContext = () =>
    session
      ?.getContextUsage()
      .then(usage => setState({ contextPct: Math.round(usage.percentage), model: modelName(usage.model) }))
      .catch(() => {})

  const refreshUsage = () =>
    session
      ?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
      .then(usage => {
        const used = usage.rate_limits?.five_hour?.utilization
        if (used != null) setState({ usage: `${Math.round(used)}%` })
        else if (!usage.subscription_type) setState({ usage: `$${usage.session.total_cost_usd.toFixed(2)}` })
      })
      .catch(() => {})

  const handle = (msg: SDKMessage) => {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          setState({ sessionId: msg.session_id, mode: msg.permissionMode, model: modelName(msg.model) })
          refreshContext()
          refreshUsage()
        } else if (msg.subtype === 'task_started') {
          tasks.add(msg.task_id)
          countAgents()
        } else if (msg.subtype === 'task_notification') {
          tasks.delete(msg.task_id)
          countAgents()
        }
        return

      case 'stream_event': {
        if (msg.parent_tool_use_id) return
        const event = msg.event
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') appendText(event.delta.text)
        return
      }

      case 'assistant': {
        if (msg.parent_tool_use_id) return
        const reply = syntheticText(msg)
        if (reply) push({ kind: 'assistant', text: reply })
        for (const block of msg.message.content) {
          if (block.type !== 'tool_use') continue
          const input = block.input as Record<string, unknown>
          const diff = diffFor(block.name, input)
          const file = typeof input.file_path === 'string' ? input.file_path : undefined
          push({ kind: 'tool', id: block.id, name: toolName(block.name), detail: summarize(input), status: 'running', file, diff })
          if (block.name === 'Agent' || block.name === 'Task' || block.name === delegate.TOOL || block.name === delegate.LOCAL_TOOL) {
            agentCalls.add(block.id)
            countAgents()
          }
          setState(s => ({
            mood: 'working',
            currentTool: toolName(block.name),
            turnTools: s.turnTools + 1,
            status: pick(mascot().verbs),
            lastDiff: diff ?? s.lastDiff,
          }))
        }
        return
      }

      case 'user': {
        if (msg.parent_tool_use_id || !Array.isArray(msg.message.content)) return
        for (const block of msg.message.content) {
          if (block.type !== 'tool_result') continue
          const text = typeof block.content === 'string' ? block.content : ''
          if (block.is_error && text !== DECLINED) updateTool(block.tool_use_id, { status: 'error', error: text })
          else updateTool(block.tool_use_id, { status: block.is_error ? 'error' : 'done' })
          if (agentCalls.delete(block.tool_use_id)) countAgents()
          setState({ mood: 'thinking', currentTool: undefined })
        }
        return
      }

      case 'result': {
        const cost = billedPerToken && msg.total_cost_usd ? ` · $${msg.total_cost_usd.toFixed(2)}` : ''
        endTurn(msg.subtype === 'success' ? undefined : msg.subtype.replaceAll('_', ' '), cost)
        return
      }
    }
  }

  const start = (resume?: string, permissionMode?: PermissionMode) => {
    inbox = createInbox()
    tools = delegate.server(store)
    localTools = delegate.localServer(store)
    const current = query({
      prompt: inbox.messages,
      options: {
        cwd: getState().cwd,
        resume,
        permissionMode,
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: persona() },
        settingSources: ['user', 'project', 'local'],
        mcpServers: { codex: tools.config, ollama: localTools.config },
        canUseTool,
        spawnClaudeCodeProcess: spawnClaudeCode,
      },
    })
    session = current
    current
      .supportedCommands()
      .then(commands => setState({ commands: commandNames(commands) }))
      .catch(() => {})
    current
      .accountInfo()
      .then(account => (billedPerToken = !account.subscriptionType))
      .catch(() => {})
    void (async () => {
      try {
        for await (const msg of current) if (current === session) handle(msg)
      } catch (err) {
        if (current !== session) return
        push({ kind: 'note', text: `Claude Code stopped: ${err instanceof Error ? err.message : String(err)}`, tone: 'error' })
        setState({ busy: false, mood: 'error', status: 'Claude Code stopped' })
      }
    })()
  }

  return {
    label: 'Claude Code',
    // Whatever no other backend claims: Claude Code's /model knows its own.
    owns: () => true,
    query: () => session,
    start,
    send: (_text, prompt, handoff) => {
      if (!handoff) inbox?.send(prompt.content)
      else
        inbox?.send(
          typeof prompt.content === 'string' ? handoff + prompt.content : [{ type: 'text', text: handoff }, ...prompt.content],
        )
    },
    interrupt: () => void session?.interrupt().catch(forceStop),
    close: () => {
      tools?.stopAll()
      tools = undefined
      localTools?.stopAll()
      localTools = undefined
      inbox?.close()
      inbox = undefined
      session?.close()
      session = undefined
      agentCalls.clear()
      tasks.clear()
    },
    setMode: async mode => {
      await session?.setPermissionMode(mode)
    },
    refresh: () => {
      refreshContext()
      refreshUsage()
    },
    use: async model => {
      await session?.setModel(model).catch(() => push({ kind: 'note', text: `Claude Code doesn't know ${model}.`, tone: 'error' }))
      refreshContext()
      return 'Back to Claude Code.'
    },
  }
}
