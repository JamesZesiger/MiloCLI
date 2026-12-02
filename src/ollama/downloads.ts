// Models being pulled, kept apart from any panel so a download carries on
// when the models panel closes. The status line and the panel both read it.
import { useSyncExternalStore } from 'react'
import { pull } from './api.js'

export type Download = {
  model: string
  status: string
  completed: number
  total: number
  /** Bytes a second, over the last few seconds. */
  rate: number
  error?: string
  done: boolean
}

let downloads: Download[] = []
const stops = new Map<string, AbortController>()

const listeners = new Set<() => void>()
const changed = () => listeners.forEach(listener => listener())

const update = (model: string, patch: Partial<Download>) => {
  downloads = downloads.map(d => (d.model === model ? { ...d, ...patch } : d))
  changed()
}

export const getDownloads = () => downloads
export const downloading = (model: string) => downloads.some(d => d.model === model && !d.done)

// How far back the rate looks.
const RATE_WINDOW_MS = 4000

/**
 * Pulls `model` in the background; `onEnd` hears how it went. Pulling one
 * already on its way does nothing.
 */
export const startPull = (model: string, onEnd: (download: Download) => void) => {
  if (downloading(model)) return
  const stop = new AbortController()
  stops.set(model, stop)
  downloads = [...downloads.filter(d => d.model !== model), { model, status: 'starting', completed: 0, total: 0, rate: 0, done: false }]
  changed()
  const samples: { at: number; completed: number }[] = []
  void pull(model, stop.signal, progress => {
    const now = Date.now()
    samples.push({ at: now, completed: progress.completed })
    while (samples.length > 2 && now - samples[0]!.at > RATE_WINDOW_MS) samples.shift()
    const first = samples[0]!
    const rate = now > first.at ? ((progress.completed - first.completed) * 1000) / (now - first.at) : 0
    update(model, { ...progress, rate })
  })
    .then(
      () => update(model, { status: 'success', done: true }),
      err => update(model, { done: true, error: stop.signal.aborted ? 'cancelled' : err instanceof Error ? err.message : String(err) }),
    )
    .finally(() => {
      stops.delete(model)
      onEnd(downloads.find(d => d.model === model)!)
    })
}

export const cancelPull = (model: string) => stops.get(model)?.abort()

/** Forgets finished downloads, so the panel shows only those still going. */
export const clearFinished = () => {
  downloads = downloads.filter(d => !d.done)
  changed()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export const useDownloads = () => useSyncExternalStore(subscribe, getDownloads)
