// What a session needs from whoever answers it: Claude Code, Codex, or a
// model of the user's own. Each backend writes to its session's slot and calls
// back when a turn ends; the session keeps the queue, stopping and switching.
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type { Prompt } from '../images.js'
import type { SlotStore } from '../store.js'

export type Context = {
  store: SlotStore
  /** A turn is over; `failure` says why it stopped early. */
  endTurn: (failure?: string, cost?: string) => void
  /** Gives up on a turn that won't stop, and restarts the backend. */
  forceStop: () => void
}

export type Backend = {
  /** Its name in notes: "Claude Code", "Codex". */
  label: string
  /** True for a model name this backend runs. */
  owns: (model: string) => boolean
  start: (resume?: string, mode?: PermissionMode) => void
  /** Sends one prompt; the conversation so far goes in front of it after a switch. */
  send: (text: string, prompt: Prompt, handoff?: string) => void
  interrupt: () => void
  close: () => void
  setMode: (mode: PermissionMode) => Promise<void>
  /** Updates the header's numbers after a turn. */
  refresh: () => void
  /** Picks `model` on the running backend; returns what to say on switching to it. */
  use: (model: string) => Promise<string>
}

export const clip = (text: string, max = 90) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export const summarize = (input: Record<string, unknown>): string => {
  const key = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'].find(
    k => typeof input[k] === 'string',
  )
  return key ? clip(String(input[key])) : ''
}
