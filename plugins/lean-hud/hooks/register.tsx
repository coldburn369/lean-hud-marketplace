import { atom, read, update } from 'claude-code'
import type { Register, EngineInterface, SessionUsage, Color } from 'claude-code'

import type { Hud } from '../types'

// Everything is read through the engine in-process: no bash or node is ever
// started, so there is nothing for an antivirus to scan on each refresh. The one
// exception is a single `git status` after each completed turn (gitStatus below),
// never on the 15-second tick.

const BAR = 10
const TICK_MS = 15_000
const SEP = ' │ '
// Room the band keeps for its own collapse button.
const MARGIN = 5

const empty: Hud = { model: '', place: '', branch: '', limits: [], now: 0, running: [], tools: [], agents: 0, coldRestarts: 0 }

// Dollars per million input tokens (cache-keeper's table). A cache write costs
// 1.25x on the 5m TTL and 2x on the 1h TTL.
const INPUT_PRICE: [string, number][] = [
  ['fable', 10], ['mythos', 10], ['opus-5-5', 4], ['opus', 5], ['sonnet-5', 2], ['sonnet', 3], ['haiku', 1],
]
const rewriteUsd = (modelId: string | undefined, tokens: number, ttl: '5m' | '1h') => {
  const id = (modelId ?? '').toLowerCase()
  const price = INPUT_PRICE.find(([key]) => id.includes(key))?.[1] ?? 4
  return (tokens * price * (ttl === '1h' ? 2 : 1.25)) / 1e6
}

const tokenText = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)))
const leftText = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

// Was warm at the last reading: a flip to cold on a big context is a cold restart.
let wasWarm = false
const hud = atom({ plugin: 'lean-hud', key: 'hud' } as const, empty)

// Per-call bookkeeping that is never drawn directly.
let running = new Map<string, string>()
let counts = new Map<string, number>()
let tasks = new Map<string, string>()

const prettyModel = (id: string) => {
  const match = id.match(/^claude-([a-z]+)-(\d+)-(\d+)(.*)$/)
  if (!match) return id
  const [, family = '', major, minor, rest = ''] = match
  return `${family[0]?.toUpperCase()}${family.slice(1)} ${major}.${minor}${rest.includes('[1m]') ? ' 1M' : ''}`
}

const basename = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path

const join = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, '')}/${name}`

const parent = (dir: string): string | undefined => {
  const trimmed = dir.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return cut > 0 ? trimmed.slice(0, cut) : undefined
}

// Reads the branch from .git/HEAD the way git itself would, following the
// `gitdir:` pointer a worktree's .git file holds.
const readBranch = async ($: EngineInterface, cwd: string) => {
  for (let dir: string | undefined = cwd; dir !== undefined; ) {
    const here: string = dir
    dir = parent(here)
    const dotGit = join(here, '.git')
    const stat = await $.fs.stat(dotGit).catch(() => undefined)
    if (!stat) continue
    let gitDir = dotGit
    if (stat.kind === 'file') {
      const pointer = (await $.fs.read(dotGit)).match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
      if (!pointer) return ''
      gitDir = /^([a-zA-Z]:)?[\\/]/.test(pointer) ? pointer : join(here, pointer)
    }
    const head = (await $.fs.read(join(gitDir, 'HEAD'))).trim()
    return head.startsWith('ref: refs/heads/') ? head.slice(16) : head.slice(0, 7)
  }
  return ''
}

// One process per completed turn: dirty marker and ahead/behind in a single call.
const gitStatus = async ($: EngineInterface): Promise<Hud['git']> => {
  const out = await $.process.run(['git', '--no-optional-locks', 'status', '--porcelain=2', '--branch'], { timeoutMs: 10_000 }).catch(() => undefined)
  if (!out || out.exitCode !== 0) return undefined
  const lines = out.stdout.split('\n')
  const ab = lines.find(line => line.startsWith('# branch.ab '))?.match(/\+(\d+) -(\d+)/)
  return {
    dirty: lines.some(line => line !== '' && !line.startsWith('#')),
    ahead: Number(ab?.[1] ?? 0),
    behind: Number(ab?.[2] ?? 0),
  }
}

const fromUsage = (usage: Pick<SessionUsage, 'context' | 'rateLimits' | 'cost'> & { promptCache?: SessionUsage['promptCache'] }) => ({
  contextPercent: usage.context.percent,
  contextTokens: usage.context.tokens,
  contextWindow: usage.context.window,
  cache: usage.promptCache
    ? { warm: usage.promptCache.isWarm, expiresAt: usage.promptCache.expiresAt, ttl: usage.promptCache.ttl, recacheTokens: usage.promptCache.recacheTokens }
    : undefined,
  limits: usage.rateLimits.map(limit => ({
    label: limit.kind.replace('five_hour', '5h').replace('seven_day', '7d'),
    percent: limit.percentUsed,
    resetsAt: limit.resetsAt ? Date.parse(limit.resetsAt) : undefined,
  })),
  costUsd: usage.cost?.usd,
})

const activity = (): Pick<Hud, 'running' | 'tools' | 'todos'> => {
  const tools = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => ({ name, count }))
  const live = [...tasks.values()].filter(status => status !== 'deleted')
  return {
    running: [...new Set(running.values())],
    tools,
    ...(live.length ? { todos: { done: live.filter(status => status === 'completed').length, total: live.length } } : {}),
  }
}

const set = ($: EngineInterface, change: (current: Hud) => Hud) =>
  void update($, hud, change).catch(() => undefined)

const refresh = async ($: EngineInterface) => {
  const cwd = await $.session.cwd()
  const [usage, model, branch, now] = await Promise.all([
    $.session.usage().catch(() => undefined),
    $.session.model().catch(() => ''),
    readBranch($, cwd).catch(() => ''),
    $.clock.now(),
  ])
  set($, current => ({
    ...current,
    ...(usage ? { ...fromUsage(usage), startedAt: usage.startedAt } : {}),
    model: model ? prettyModel(model) : current.model,
    modelId: model || current.modelId,
    place: basename(cwd),
    branch,
    now,
  }))
}

const elapsed = (ms: number) => {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

type Span = [text: string, color: Color]

const level = (percent: number): Color => (percent >= 85 ? 'error' : percent >= 60 ? 'warning' : 'success')

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.ui.status(undefined)
    wasWarm = false
    running = new Map()
    counts = new Map()
    tasks = new Map()
    await update($, hud, () => empty)
    await refresh($)
    const git = await gitStatus($)
    set($, current => ({ ...current, git }))
    // One cheap in-process tick: the elapsed time and a branch switch made
    // outside the session.
    $.clock.every(TICK_MS, () => void refresh($).catch(() => undefined))
    return started
  })

  on('session.measure', ($, e, next) => {
    const fresh = fromUsage(e as Parameters<typeof fromUsage>[0])
    // Warm to cold with a sizeable context: the next send rewrites it.
    const cold = fresh.cache !== undefined && !fresh.cache.warm
    const big = (fresh.contextTokens ?? 0) >= 30_000
    const restart = wasWarm && cold && big
    if (fresh.cache) wasWarm = fresh.cache.warm
    set($, current => ({ ...current, ...fresh, coldRestarts: current.coldRestarts + (restart ? 1 : 0) }))
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const id = e.tool_use_id ?? `${e.tool}-${Math.random()}`
    running.set(id, e.tool)
    counts.set(e.tool, (counts.get(e.tool) ?? 0) + 1)
    if (e.tool === 'TodoWrite') {
      tasks = new Map(e.todos.map((todo, index) => [String(index), todo.status]))
    }
    if (e.tool === 'TaskUpdate' && e.status) tasks.set(e.taskId, e.status)
    const isAgent = e.tool === 'Agent'
    set($, current => ({ ...current, ...activity(), agents: current.agents + (isAgent ? 1 : 0) }))

    try {
      const result = await next(e)
      if (e.tool === 'TaskCreate' && result.deny === undefined) {
        const created = JSON.stringify(result).match(/#(\d+)/)?.[1]
        if (created && !tasks.has(created)) tasks.set(created, 'pending')
      }
      return result
    } finally {
      running.delete(id)
      set($, current => ({ ...current, ...activity() }))
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await refresh($)
    const git = await gitStatus($)
    set($, current => ({ ...current, git }))
    return done
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const state = await read($, hud)
    if (!state.model) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    // One line of colored spans inside a single Text: separate Text elements
    // are laid out as columns and wrap into a tall block.
    const groups: Span[][] = [[[state.model, 'claude'], [` ${state.place}`, 'text'], ...(state.branch ? [[` ⎇ ${state.branch}${state.git?.dirty ? '*' : ''}`, 'suggestion'] as Span] : []), ...(state.git?.ahead ? [[` ↑${state.git.ahead}`, 'success'] as Span] : []), ...(state.git?.behind ? [[` ↓${state.git.behind}`, 'warning'] as Span] : [])]]
    // Groups that always start a new line: context under git, cache under context.
    const breaks = new Set<Span[]>()
    const percent = state.contextPercent
    if (percent !== undefined) {
      const filled = Math.round((Math.min(100, percent) / 100) * BAR)
      const size = state.contextTokens !== undefined && state.contextWindow ? ` ${tokenText(state.contextTokens)}/${tokenText(state.contextWindow)}` : ''
      const contextGroup: Span[] = [['█'.repeat(filled), level(percent)], ['░'.repeat(BAR - filled), 'subtle'], [` ${Math.round(percent)}%`, level(percent)], [size, 'inactive']]
      breaks.add(contextGroup)
      groups.push(contextGroup)
    }
    if (state.limits.length) {
      groups.push(
        state.limits.flatMap((limit, index): Span[] => [
          [`${index ? ' ' : ''}${limit.label} `, 'subtle'],
          [`${Math.round(limit.percent)}%`, level(limit.percent)],
          ...(limit.resetsAt !== undefined && limit.resetsAt > state.now ? [[` ↻${leftText(limit.resetsAt - state.now)}`, 'inactive'] as Span] : []),
        ]),
      )
    }
    const cache = state.cache
    if (cache) {
      const ttl = cache.ttl
      const tokens = cache.recacheTokens ?? state.contextTokens ?? 0
      const left = cache.expiresAt !== undefined ? cache.expiresAt - state.now : 0
      const cost = tokens > 0 ? ` ≈$${rewriteUsd(state.modelId, tokens, ttl).toFixed(2)}` : ''
      if (cache.warm && left > 5 * 60_000) groups.push([[`● cache ${leftText(left)} (${ttl})`, 'success']])
      else if (cache.warm) groups.push([[`◐ cache cools ${leftText(left)}${cost}`, 'warning']])
      else groups.push([[`○ cache cold${tokens >= 30_000 ? ` rewrite${cost}` : ''}`, tokens >= 150_000 ? 'error' : 'inactive']])
      breaks.add(groups.at(-1) as Span[])
      if (state.coldRestarts) groups.push([[`❄${state.coldRestarts}`, 'inactive']])
    }
    const meta = [
      state.costUsd !== undefined ? `$${state.costUsd.toFixed(2)}` : '',
      state.startedAt !== undefined ? elapsed(state.now - state.startedAt) : '',
    ].filter(Boolean)
    if (meta.length) groups.push([[meta.join(' '), 'inactive']])
    if (state.running.length) groups.push([[`◐ ${state.running.join(',')}`, 'warning']])
    else if (state.tools.length) groups.push([[state.tools.map(tool => `${tool.name}×${tool.count}`).join(' '), 'inactive']])
    if (state.agents) groups.push([[`▸${state.agents}`, 'permission']])
    if (state.todos) groups.push([[`✓${state.todos.done}/${state.todos.total}`, state.todos.done === state.todos.total ? 'success' : 'text']])

    // Packs whole groups into lines of the band's width, so a group moves to
    // the next line instead of being cut; a group wider than a line truncates.
    const width = Math.max(20, e.props.bodyColumns - MARGIN)
    const lines: Span[][] = []
    let used = 0
    for (const group of groups) {
      const length = group.reduce((sum, [text]) => sum + text.length, 0)
      const line = lines.at(-1)
      if (line && !breaks.has(group) && used + SEP.length + length <= width) {
        line.push([SEP, 'subtle'], ...group)
        used += SEP.length + length
      } else {
        lines.push([...group])
        used = length
      }
    }

    return (
      <Box flexDirection="column">
        {lines.map((line, row) => (
          <Text wrap="truncate-end">
            {line.map(([text, color], index) => (
              <Text color={color} bold={row === 0 && index === 0}>{text}</Text>
            ))}
          </Text>
        ))}
      </Box>
    )
  })
}
