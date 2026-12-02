// Finding Ollama for local models: one already running at OLLAMA_HOST or the
// ollama_url setting, or else one Milo starts in a podman container. The
// container stays up after Milo exits, so the next start is quick; its models
// live in a podman volume.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { totalmem } from 'node:os'
import { promisify } from 'node:util'
import { settings } from '../settings.js'

const run = promisify(execFile)

const CONTAINER = 'milo-ollama'
const IMAGE = 'docker.io/ollama/ollama'
const READY_MS = 20_000

/** Ollama's address: OLLAMA_HOST (which may leave out the scheme), the setting, or the default. */
export const baseUrl = () => {
  const host = process.env.OLLAMA_HOST?.trim()
  if (host) {
    const url = /^https?:\/\//.test(host) ? host : `http://${host}`
    return url.replace(/\/+$/, '').replace('//0.0.0.0', '//127.0.0.1')
  }
  return settings.ollamaUrl ?? 'http://127.0.0.1:11434'
}

const answers = () =>
  fetch(`${baseUrl()}/api/version`, { signal: AbortSignal.timeout(1500) })
    .then(response => response.ok)
    .catch(() => false)

/** Podman can hand the container the NVIDIA GPU only once nvidia-ctk has written a CDI spec. */
const gpuPassthrough = () => ['/etc/cdi/nvidia.yaml', '/var/run/cdi/nvidia.yaml'].some(existsSync)

export type Started = { ok: true; container: boolean; gpu: boolean } | { ok: false; error: string }

const startContainer = async (say: (text: string) => void): Promise<Started> => {
  const url = new URL(baseUrl())
  if (!['127.0.0.1', 'localhost'].includes(url.hostname))
    return { ok: false, error: `Ollama isn't answering at ${baseUrl()}, and Milo only starts it on this machine.` }
  const gpu = gpuPassthrough()
  try {
    const exists = await run('podman', ['container', 'exists', CONTAINER]).then(
      () => true,
      () => false,
    )
    if (exists) {
      say('Starting Ollama in podman…')
      await run('podman', ['start', CONTAINER])
    } else {
      say('Starting Ollama in podman; the first time downloads its image…')
      const port = url.port || '11434'
      await run('podman', [
        'run', '-d', '--name', CONTAINER,
        '-p', `127.0.0.1:${port}:11434`,
        '-v', `${CONTAINER}:/root/.ollama`,
        ...(gpu ? ['--device', 'nvidia.com/gpu=all'] : []),
        IMAGE,
      ])
    }
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
    const detail = missing ? 'podman is not installed' : ((err as { stderr?: string }).stderr?.trim() || String(err))
    return { ok: false, error: `Couldn't start Ollama in podman: ${detail}` }
  }
  for (const until = Date.now() + READY_MS; Date.now() < until; await new Promise(r => setTimeout(r, 500)))
    if (await answers()) return { ok: true, container: true, gpu }
  return { ok: false, error: `Ollama started in podman but isn't answering at ${baseUrl()}.` }
}

let starting: Promise<Started> | undefined

/**
 * Makes sure Ollama answers, starting the podman container if it must and
 * local_runtime allows. Calls at the same time share one start.
 */
export const ensureServer = (say: (text: string) => void = () => {}): Promise<Started> => {
  starting ??= (async (): Promise<Started> => {
    if (await answers()) return { ok: true, container: false, gpu: true }
    if (settings.localRuntime === 'none')
      return { ok: false, error: `Ollama isn't answering at ${baseUrl()}. Start it, or set local_runtime = "podman".` }
    return startContainer(say)
  })().finally(() => (starting = undefined))
  return starting
}

/** Stops Milo's container; false if there wasn't one running. */
export const stopServer = () =>
  run('podman', ['stop', CONTAINER]).then(
    () => true,
    () => false,
  )

export type Hardware = { ramMB: number; vramMB: number; gpu?: string }

let hardwareFound: Hardware | undefined

/** This machine's memory and NVIDIA GPU, if it has one, for telling whether a model fits. */
export const hardware = async (): Promise<Hardware> => {
  if (hardwareFound) return hardwareFound
  const ramMB = Math.round(totalmem() / 2 ** 20)
  try {
    const { stdout } = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'])
    const [gpu, memory] = stdout.trim().split('\n')[0]!.split(',').map(part => part.trim())
    hardwareFound = { ramMB, vramMB: Number(memory) || 0, gpu }
  } catch {
    hardwareFound = { ramMB, vramMB: 0 }
  }
  return hardwareFound
}
