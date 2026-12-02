// Tools Milo gives Claude: hand a task to a Codex agent running an OpenAI
// model, or to a local model through Ollama, and get back what it said and
// did. Passing the thread or conversation id back keeps going with the same
// agent, so Claude can review its work and send it round again.
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import { z } from 'zod'
import * as codex from './codex.js'
import * as agent from './ollama/agent.js'
import * as ollama from './ollama/api.js'
import { ensureServer } from './ollama/server.js'
import { settings } from './settings.js'
import type { SlotStore } from './store.js'

/** The tool's name as Claude Code knows it: mcp__<server>__<tool>. */
export const TOOL = 'mcp__codex__agent'

const INSTRUCTIONS =
  'Another agent, Claude, handed you this task inside Milo, a terminal app. Do it, then finish with a short report for Claude: what you found or changed, and anything left undone.'

const describe = () => {
  const models = codex.codexModels().map(m => m.slug)
  return [
    "Hands a task to a Codex agent running one of OpenAI's models, on the user's ChatGPT plan. It works in the current folder with its own tools (shell, file edits) and reports back what it said, ran and changed.",
    'Use it when the user or a skill asks for a Codex or OpenAI agent, or wants a second model to take a task or a second look.',
    models.length ? `Models: ${models.join(', ')}. Leave model out for Codex's default.` : "Leave model out for Codex's default.",
    'It returns a thread_id: pass it back to continue with the same agent, for follow-ups or fixes.',
    'Set read_only for research or review. In Plan mode it is always read-only.',
  ].join(' ')
}

/**
 * A fresh server for each Claude Code session: one can only be connected once.
 * Always loaded, not deferred behind tool search, so a skill can name the tool
 * and Claude can call it straight away. Its agents work in the session's
 * folder and mode; `stopAll` ends any still running, for when Claude stops.
 */
export const server = (store: SlotStore) => {
  // Agents still working, so stopping or restarting Claude ends them too.
  const running = new Set<AbortController>()
  const stopAll = () => {
    for (const agent of running) agent.abort()
    running.clear()
  }
  const config = createSdkMcpServer({
    name: 'codex',
    version: '1.0.0',
    alwaysLoad: true,
    tools: [
      tool(
        'agent',
        describe(),
        {
          prompt: z.string().describe('The task, with everything the agent needs to know: it sees none of this conversation.'),
          model: z.string().optional().describe('An OpenAI model, like gpt-6-astra.'),
          read_only: z.boolean().optional().describe('Look but change nothing.'),
          thread_id: z.string().optional().describe('Continue an earlier agent instead of starting a new one.'),
        },
        async ({ prompt, model, read_only, thread_id }, extra) => {
          const stop = new AbortController()
          ;(extra as { signal?: AbortSignal }).signal?.addEventListener('abort', () => stop.abort())
          running.add(stop)
          const { mode, cwd } = store.getState()
          let threadId = thread_id
          let reply = ''
          const commands: string[] = []
          const files = new Set<string>()
          const problems: string[] = []
          const end = await codex
            .run({
              cwd,
              threadId: thread_id,
              model,
              mode,
              sandbox: read_only || mode === 'plan' ? 'read-only' : undefined,
              instructions: INSTRUCTIONS,
              text: prompt,
              images: [],
              signal: stop.signal,
              onThread: id => (threadId = id),
              show: (item, done) => {
                if (item.type === 'command_execution' && !done && store.getState().busy)
                  store.setState({ status: `Codex: ${codex.commandText(item.command).slice(0, 60)}` })
                if (!done) return
                if (item.type === 'agent_message') reply = item.text
                else if (item.type === 'command_execution')
                  commands.push(`${codex.commandText(item.command)}${item.exit_code ? ` (exit ${item.exit_code})` : ''}`)
                else if (item.type === 'file_change') item.changes.forEach(change => files.add(relative(cwd, change.path) || change.path))
                else if (item.type === 'error') problems.push(item.message)
              },
            })
            .finally(() => running.delete(stop))
          const used = threadId ? codex.status(threadId).model : undefined
          const report = [
            end.ok ? reply || '(The agent finished without saying anything.)' : end.stopped ? 'Stopped before it finished.' : `Failed: ${end.error}`,
            '',
            `Agent: ${used ?? model ?? "Codex's default model"}`,
            commands.length ? `Ran:\n${commands.map(c => `- ${c}`).join('\n')}` : 'Ran no commands.',
            files.size ? `Changed: ${[...files].join(', ')}` : 'Changed no files.',
            ...problems.map(p => `Problem: ${p}`),
            ...(threadId ? [`thread_id: ${threadId} (pass it back to continue with this agent)`] : []),
          ]
          return { content: [{ type: 'text', text: report.join('\n') }], isError: !end.ok }
        },
      ),
    ],
  })
  return { config, stopAll }
}

// --- A local model -----------------------------------------------------------

/** The local agent's name as Claude Code knows it. */
export const LOCAL_TOOL = 'mcp__ollama__agent'

const LOCAL_INSTRUCTIONS =
  'Another agent, Claude, handed you this task inside Milo, a terminal app. Do it, then finish with a short report for Claude: what you found, with file paths, and anything you could not check.'

const describeLocal = () => {
  const models = [...ollama.installedNames]
  return [
    "Hands a task to a local model running on the user's machine through Ollama: private, and free of plan limits, but smaller and slower than you.",
    'It can read, list and search files in the current folder and fetch web pages, but cannot change files or run commands.',
    'Use it when the user asks for a local model, or for reading and summarising work that should stay on the machine.',
    models.length ? `Installed models: ${models.join(', ')}.` : '',
    settings.localModel ? `Leave model out for ${settings.localModel}.` : 'Leave model out for the first installed model that can use tools.',
    'It returns a conversation_id: pass it back to continue with the same agent.',
  ]
    .filter(Boolean)
    .join(' ')
}

/** The model to use when Claude doesn't name one: the setting, or the first installed one with tools. */
const defaultLocalModel = async () => {
  if (settings.localModel) return settings.localModel
  for (const model of await ollama.installed())
    if ((await agent.modelInfo(model.name)).capabilities.includes('tools')) return model.name
  return undefined
}

/** Like `server`, for the local agent; its conversations last as long as the Claude Code session. */
export const localServer = (store: SlotStore) => {
  const running = new Set<AbortController>()
  const conversations = new Map<string, { model: string; messages: ollama.Message[] }>()
  const stopAll = () => {
    for (const stop of running) stop.abort()
    running.clear()
  }
  const config = createSdkMcpServer({
    name: 'ollama',
    version: '1.0.0',
    alwaysLoad: true,
    tools: [
      tool(
        'agent',
        describeLocal(),
        {
          prompt: z.string().describe('The task, with everything the agent needs to know: it sees none of this conversation.'),
          model: z.string().optional().describe('An installed Ollama model, like qwen3:8b.'),
          conversation_id: z.string().optional().describe('Continue an earlier agent instead of starting a new one.'),
        },
        async ({ prompt, model, conversation_id }, extra) => {
          const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true })
          const started = await ensureServer(text => store.setState({ status: text }))
          if (!started.ok) return fail(started.error)
          const id = conversation_id && conversations.has(conversation_id) ? conversation_id : randomUUID()
          const messages = conversations.get(id)?.messages ?? []
          const name = model ?? conversations.get(id)?.model ?? (await defaultLocalModel().catch(() => undefined))
          if (!name) return fail('No local model can take this: none is installed that can use tools. The user can pull one with /models.')
          conversations.set(id, { model: name, messages })
          const stop = new AbortController()
          ;(extra as { signal?: AbortSignal }).signal?.addEventListener('abort', () => stop.abort())
          running.add(stop)
          const { mode, cwd } = store.getState()
          if (!messages.length) messages.push(agent.systemMessage(mode, LOCAL_INSTRUCTIONS))
          if (store.getState().busy) store.setState({ status: `${name} is working…` })
          const end = await agent.run({ cwd, model: name, mode, messages, text: prompt, signal: stop.signal }).finally(() => running.delete(stop))
          const report = [
            end.ok ? end.reply || '(The agent finished without saying anything.)' : end.stopped ? 'Stopped before it finished.' : `Failed: ${end.error}`,
            '',
            `Agent: ${name}`,
            end.calls.length ? `Used:\n${end.calls.map(c => `- ${c}`).join('\n')}` : 'Used no tools.',
            `conversation_id: ${id} (pass it back to continue with this agent)`,
          ]
          return { content: [{ type: 'text', text: report.join('\n') }], isError: !end.ok }
        },
      ),
    ],
  })
  return { config, stopAll }
}
