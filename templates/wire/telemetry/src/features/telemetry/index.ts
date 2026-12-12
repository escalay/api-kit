import { TELEMETRY_MIGRATIONS, TELEMETRY_TAG, telemetry, telemetryTools, type Caller } from '../../kit/index.js'
import type { Feature } from '../index.js'

export const usage = telemetry({
  product: '__name__',
  schemaVersion: 1,
  version: '0.1.0',
  url: 'https://collector.invalid',
  collect: () => ({}),
})

export const feature: Feature = {
  name: 'telemetry',
  tag: TELEMETRY_TAG,
  migrations: TELEMETRY_MIGRATIONS,
  register: (app, { db }) => usage.register(app, {
    db,
    env: () => ({ TELEMETRY: 'off' }),
    isOwner: (c) => {
      const caller = c.get('caller' as never) as Caller | undefined
      return caller?.kind === 'person' ? caller.role === 'owner' : Boolean(caller?.scopes?.includes('admin'))
    },
  }),
  tools: telemetryTools(),
  samples: async () => ({ get_telemetry: {} }),
}
