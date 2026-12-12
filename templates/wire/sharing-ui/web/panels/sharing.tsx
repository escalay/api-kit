import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SharePanel } from '../kit/browser/sharing-block'
import { useFeatures } from '../lib/features'
import { sharing } from '../lib/sharing'

type Space = { id: string; __over_first__: unknown }

/** Manage invitations to one __over_label__. @example <SharingPanel /> */
export const SharingPanel = () => {
  const { status, error, client } = useFeatures()
  const [manual, setManual] = useState(false)
  const [id, setId] = useState('')
  const [space, setSpace] = useState('')
  const { data: recent = [] } = useQuery({
    queryKey: ['sharing', '__over_name__'],
    enabled: status === 'ready' && !error,
    retry: false,
    queryFn: async ({ signal }): Promise<Space[]> => {
      const response = await client.watchFetch(fetch)('/api/__over_name__?limit=50', { signal })
      if (!response.ok) return []
      const page = await response.json()
      return page?._embedded?.__over_camel__ ?? []
    },
  })
  const byId = manual || !recent.length
  if (status !== 'ready' || error) return null
  return (
    <section className="mt-8 grid gap-3 border-t border-neutral-200 pt-6" aria-label="Sharing">
      <h2 className="text-lg font-semibold">Sharing</h2>
      {recent.length > 0 && (
        <select
          aria-label="Recent __over_labels__"
          className="h-10 w-full rounded-md border border-neutral-300 bg-background px-3 text-sm"
          value={manual ? 'other' : space}
          onChange={(event) => {
            const value = event.target.value
            setManual(value === 'other')
            setSpace(value === 'other' ? '' : value)
          }}
        >
          <option value="">Choose from recent __over_labels__</option>
          {recent.map((row) => (
            <option key={row.id} value={row.id}>{String(row.__over_first__ || row.id)}</option>
          ))}
          <option value="other">Enter an ID</option>
        </select>
      )}
      {byId && (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            setSpace(id.trim())
          }}
        >
          <Input
            aria-label="__over_Singular__ ID"
            placeholder="__over_Singular__ ID"
            value={id}
            onChange={(event) => {
              setManual(true)
              setId(event.target.value)
              setSpace('')
            }}
          />
          <Button type="submit" disabled={!id.trim()}>Open</Button>
        </form>
      )}
      {space && <SharePanel client={sharing} space={space} />}
    </section>
  )
}
