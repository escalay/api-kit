import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

/** Pairs each scenario with its registry parts. @example scenarios('server') */
export const scenarios = (kind: 'server' | 'browser') => {
  const covered = new Set<string>()
  it('exercises every ' + kind + ' part in the registry', () => {
    const registry = JSON.parse(readFileSync('../../registry.json', 'utf8')) as {
      items: { name: string; meta?: { root?: boolean; web?: boolean } }[]
    }
    const parts = registry.items
      .filter((p) => !p.meta?.root && Boolean(p.meta?.web) === (kind === 'browser'))
      .map((p) => p.name)
    expect([...covered].sort()).toEqual(parts.sort())
  })
  return (parts: string[], name: string, run: () => Promise<void>) => {
    for (const part of parts) covered.add(part)
    it(name, run)
  }
}
