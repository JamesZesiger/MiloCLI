// The models panel: local models through Ollama. Installed lists what's on
// this machine, and Discover searches ollama.com, where each model opens into
// its tags with their sizes and whether they fit. Downloads show as bars and
// carry on with the panel closed.
import React, { useEffect, useMemo, useState } from 'react'
import { Box, Text, type Key } from 'ink'
import { c } from './milo.js'
import { shade } from './theme.js'
import { installed as listInstalled, loaded as listLoaded, remove, unload, type Installed } from './ollama/api.js'
import { cancelPull, clearFinished, startPull, useDownloads, type Download } from './ollama/downloads.js'
import { fit, search, tags as listTags, type Found, type Tag } from './ollama/library.js'
import { ensureServer, hardware, type Hardware } from './ollama/server.js'

type Tab = 'installed' | 'discover'

type Action =
  | { kind: 'download'; download: Download }
  | { kind: 'installed'; model: Installed; loaded: boolean }
  | { kind: 'found'; found: Found }
  | { kind: 'tag'; tag: Tag }

export type ModelRow = { text: string; action?: number }

/** 5583457485 → 5.2 GB */
export const bytes = (n: number) => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
}

/** A progress bar `width` cells wide. */
export const bar = (done: number, total: number, width: number) => {
  const filled = total ? Math.round((Math.min(done, total) / total) * width) : 0
  return c.accent('█'.repeat(filled)) + c.dim('░'.repeat(width - filled))
}

const percent = (d: Download) => (d.total ? Math.floor((d.completed / d.total) * 100) : 0)

/** A download in a line: the status line's form, and the panel's without the name. */
export const downloadText = (d: Download, withName = true) =>
  `${withName ? `⇣ ${d.model} ` : ''}${d.total ? `${percent(d)}%` : d.status}${d.rate > 0 ? ` · ${bytes(d.rate)}/s` : ''}`

const FIT_LEGEND = `${c.ok('●')} GPU  ${c.accent('◐')} CPU only  ${c.error('✕')} too big  ${c.ok('✓')} here`

const FIT_MARK = { gpu: () => c.ok('●'), cpu: () => c.accent('◐'), 'too-big': () => c.error('✕') }

/** The panel's state and keys; the screen draws `rows` and sends keys and clicks here. */
export const useModels = (options: {
  open: boolean
  height: number
  onUse: (model: string) => void
  say: (text: string) => void
  warn: (text: string) => void
  confirmed: (action: string) => boolean
}) => {
  const { open, height, onUse, say, warn, confirmed } = options
  const downloads = useDownloads()
  const [tab, setTab] = useState<Tab>('installed')
  const [models, setModels] = useState<Installed[]>()
  const [inMemory, setInMemory] = useState<ReadonlySet<string>>(new Set())
  const [problem, setProblem] = useState<string>()
  const [hw, setHw] = useState<Hardware>()
  const [query, setQuery] = useState<{ text: string; typing: boolean }>()
  const [found, setFound] = useState<Found[]>()
  const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState<string>()
  const [tagsOf, setTagsOf] = useState<Record<string, Tag[] | string>>({})
  const [pick, setPick] = useState(0)
  const [top, setTop] = useState(0)

  const refresh = async () => {
    const server = await ensureServer(say)
    if (!server.ok) return setProblem(server.error)
    setProblem(undefined)
    try {
      const [list, running] = await Promise.all([listInstalled(), listLoaded()])
      setModels(list.sort((a, b) => a.name.localeCompare(b.name)))
      setInMemory(new Set(running.map(m => m.name)))
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    if (!open) return
    void refresh()
    void hardware().then(setHw)
  }, [open])

  // A finished download shows up under Installed.
  const finished = downloads.filter(d => d.done && !d.error).length
  useEffect(() => {
    if (open && finished) void refresh()
  }, [finished])

  const runSearch = (text: string) => {
    setTab('discover')
    setSearching(true)
    setExpanded(undefined)
    search(text)
      .then(setFound, err => {
        setFound([])
        warn(err instanceof Error ? err.message : String(err))
      })
      .finally(() => setSearching(false))
    setPick(0)
    setTop(0)
  }

  const installedNames = useMemo(() => new Set(models?.map(m => m.name)), [models])

  // The rows: headings and details have no action; picking moves between those that do.
  const { rows, actions } = useMemo(() => {
    const rows: ModelRow[] = []
    const actions: Action[] = []
    const add = (text: string, action?: Action) => {
      if (action) actions.push(action)
      rows.push({ text, action: action ? actions.length - 1 : undefined })
    }
    const live = downloads.filter(d => !d.done || d.error)
    if (live.length) {
      add(c.dim('Downloading'))
      for (const d of live) {
        add(`${d.error ? c.error('✕') : c.accent('⇣')} ${d.model}`, { kind: 'download', download: d })
        add(`  ${d.error ? c.error(d.error) : `${bar(d.completed, d.total, 14)} ${c.dim(downloadText(d, false))}`}`)
      }
      add(' ')
    }
    if (tab === 'installed') {
      if (problem) return { rows: [...rows, { text: c.error(problem) }], actions }
      if (!models) add(c.dim('Asking Ollama…'))
      else if (!models.length) add(c.dim('Nothing installed yet. Tab goes to Discover.'))
      for (const model of models ?? []) {
        const loaded = inMemory.has(model.name)
        const size = c.dim(bytes(model.size))
        add(`${loaded ? c.ok('●') : c.dim('○')} ${model.name}  ${size}${loaded ? c.dim(' · in memory') : ''}`, { kind: 'installed', model, loaded })
      }
    } else {
      if (searching) add(c.dim('Searching ollama.com…'))
      else if (!found) add(c.dim('Press / to search ollama.com.'))
      else if (!found.length) add(c.dim('Nothing found.'))
      else if (expanded) add(FIT_LEGEND)
      for (const model of searching ? [] : (found ?? [])) {
        const open = expanded === model.name
        const badges = model.capabilities.length ? ` ${c.focus(model.capabilities.join(' '))}` : ''
        add(`${open ? '▾' : '▸'} ${c.bold(model.name)}${badges} ${c.dim(model.pulls)}`, { kind: 'found', found: model })
        add(`  ${c.dim(model.description || model.sizes.join(' '))}`)
        if (!open) continue
        const list = tagsOf[model.name]
        if (list === undefined) add(c.dim('    Reading its tags…'))
        else if (typeof list === 'string') add(`    ${c.error(list)}`)
        else
          for (const tag of list) {
            const mark = installedNames.has(tag.name) ? c.ok('✓') : hw ? FIT_MARK[fit(tag.size, hw)]() : ' '
            add(`  ${mark} ${tag.name.slice(model.name.length + 1)}  ${c.dim(`${bytes(tag.size)} · ${tag.context}${tag.input !== 'Text' ? ` · ${tag.input}` : ''}`)}`, { kind: 'tag', tag })
          }
      }
    }
    return { rows, actions }
  }, [tab, downloads, models, inMemory, problem, found, searching, expanded, tagsOf, hw, installedNames])

  const picked = Math.max(0, Math.min(pick, actions.length - 1))
  const body = Math.max(1, height - 3)

  /** Picks action `index`, scrolling just enough to show it and the line under it. */
  const choose = (index: number) => {
    const i = Math.max(0, Math.min(actions.length - 1, index))
    setPick(i)
    const at = rows.findIndex(row => row.action === i)
    if (at >= 0) setTop(t => (at - 1 < t ? Math.max(0, at - 1) : Math.max(t, at + 2 - body)))
  }

  const pull = (name: string) => {
    if (installedNames.has(name)) return onUse(name)
    startPull(name, d => (d.error ? warn(`Couldn't pull ${name}: ${d.error}`) : say(`Pulled ${name}`)))
    say(`Pulling ${name}`)
  }

  const expand = (name: string) => {
    if (expanded === name) return setExpanded(undefined)
    setExpanded(name)
    if (Array.isArray(tagsOf[name])) return
    listTags(name).then(
      list => setTagsOf(t => ({ ...t, [name]: list })),
      err => setTagsOf(t => ({ ...t, [name]: err instanceof Error ? err.message : String(err) })),
    )
  }

  const act = (action: Action | undefined) => {
    if (!action) return
    if (action.kind === 'installed') onUse(action.model.name)
    else if (action.kind === 'found') expand(action.found.name)
    else if (action.kind === 'tag') pull(action.tag.name)
  }

  /** Handles a key while the panel has the keyboard; false for those it leaves to the screen. */
  const key = (ch: string, k: Key): boolean => {
    const action = actions[picked]
    if (query?.typing) {
      if (k.escape) return setQuery(undefined), true
      if (k.return) {
        setQuery({ text: query.text, typing: false })
        if (query.text.trim()) runSearch(query.text.trim())
        return true
      }
      if (k.backspace || k.delete) return setQuery({ text: query.text.slice(0, -1), typing: true }), true
      if (ch && !k.ctrl && !k.meta && !k.tab && !k.upArrow && !k.downArrow) return setQuery({ text: query.text + ch.replace(/[\r\n]/g, ' '), typing: true }), true
    }
    if (k.tab && !k.shift) {
      setTab(t => (t === 'installed' ? 'discover' : 'installed'))
      setPick(0)
      setTop(0)
      return true
    }
    if (ch === '/') {
      setTab('discover')
      setQuery({ text: query?.text ?? '', typing: true })
      return true
    }
    if (k.upArrow) return choose(picked - 1), true
    if (k.downArrow) return choose(picked + 1), true
    if (k.home) return choose(0), true
    if (k.end) return choose(actions.length - 1), true
    if (k.pageUp || k.pageDown) return choose(picked + (k.pageUp ? -1 : 1) * Math.max(1, Math.floor(body / 2))), true
    if (k.return || ch === ' ') return act(action), true
    if (ch === 'p' && action?.kind === 'tag') return pull(action.tag.name), true
    if (ch === 'r') return void refresh(), say('Refreshed'), true
    if (ch === 'c') return clearFinished(), true
    if (ch === 'x' && action?.kind === 'download') return cancelPull(action.download.model), true
    if (ch === 'u' && action?.kind === 'installed' && action.loaded) {
      unload(action.model.name).then(refresh, err => warn(String(err)))
      return true
    }
    if ((ch === 'd' || k.delete) && action?.kind === 'installed') {
      const name = action.model.name
      if (!confirmed(`delete ${name}`)) return warn(`Press d again to delete ${name} (${bytes(action.model.size)}).`), true
      remove(name).then(
        () => (say(`Deleted ${name}`), refresh()),
        err => warn(`Couldn't delete ${name}: ${err instanceof Error ? err.message : String(err)}`),
      )
      return true
    }
    return false
  }

  /** Deletes a model by name, as /models rm does. */
  const removeModel = (name: string) =>
    ensureServer(say)
      .then(server => (server.ok ? remove(name) : Promise.reject(new Error(server.error))))
      .then(
        () => (say(`Deleted ${name}`), refresh()),
        err => warn(`Couldn't delete ${name}: ${err instanceof Error ? err.message : String(err)}`),
      )

  /** A click on screen row `line` of the list. */
  const click = (line: number) => {
    const index = rows[top + line]?.action
    if (index === undefined) return
    setPick(index)
    act(actions[index])
  }

  const scroll = (delta: number) => setTop(t => Math.max(0, Math.min(rows.length - body, t + delta)))

  /** The rows with the picked one highlighted. */
  const lines = (focused: boolean) =>
    rows.map(row => (row.action === picked && focused ? { ...row, text: c.inverse(row.text.replace(/\x1b\[[0-9;]*m/g, '')) } : row))

  return { tab, query, lines, top, key, click, scroll, runSearch, pull, refresh, remove: removeModel }
}

export const ModelsView = ({
  width,
  height,
  lines,
  top,
  focused,
  tab,
  query,
}: {
  width: number
  height: number
  lines: ModelRow[]
  top: number
  focused: boolean
  tab: Tab
  query: { text: string; typing: boolean } | undefined
}) => {
  const tabs = `${tab === 'installed' ? c.bold('Installed') : c.dim('Installed')} ${c.dim('·')} ${tab === 'discover' ? c.bold('Discover') : c.dim('Discover')}`
  const searchText = query ? ` ${c.focus(`/${query.text}`)}${query.typing && focused ? c.inverse(' ') : ''}` : ''
  return (
    <Box borderStyle="round" borderColor={focused ? shade('focus') : undefined} width={width} height={height} flexDirection="column" paddingX={1} overflow="hidden">
      <Text wrap="truncate">{`${tabs}${searchText}`}</Text>
      {lines.slice(top, top + Math.max(1, height - 3)).map((line, i) => (
        <Text key={top + i} wrap="truncate">
          {line.text || ' '}
        </Text>
      ))}
    </Box>
  )
}

/** What the keys do, for the status line as the panel opens. */
export const MODELS_KEYS = '↑↓ move · Enter use, open or pull · Tab Installed/Discover · / search · d delete · u unload · x cancel · Esc to the prompt · Ctrl+L closes'
