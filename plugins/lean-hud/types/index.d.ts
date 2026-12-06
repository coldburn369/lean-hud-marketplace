export type Hud = {
  model: string
  place: string
  branch: string
  contextPercent?: number
  limits: { label: string; percent: number; resetsAt?: number }[]
  contextTokens?: number
  contextWindow?: number
  modelId?: string
  cache?: { warm: boolean; expiresAt?: number; ttl: '5m' | '1h'; recacheTokens?: number }
  coldRestarts: number
  git?: { dirty: boolean; ahead: number; behind: number }
  costUsd?: number
  startedAt?: number
  now: number
  running: string[]
  tools: { name: string; count: number }[]
  agents: number
  todos?: { done: number; total: number }
}

declare module 'claude-code' {
  interface PluginState {
    'lean-hud': { hud: Hud }
  }
}
