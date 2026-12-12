import { KEYS_MIGRATIONS, KEYS_TAG, keyTools, parseApiKeys, registerKeys } from '../../kit/index.js'
import type { Feature } from '../index.js'

export const feature: Feature = {
  name: 'keys',
  tag: KEYS_TAG,
  migrations: KEYS_MIGRATIONS,
  register: (app, { db, env }) => registerKeys(app, { db, fixedKeys: [...parseApiKeys(env.API_KEYS).values()] }),
  tools: keyTools({ toolset: 'keys' }),
  samples: async (request) => {
    const { id } = (await (await request('/api/keys', { method: 'POST', body: JSON.stringify({ name: 'sample-reader' }) })).json()) as { id: string }
    return { who_am_i: {}, list_keys: {}, get_key: { id }, create_key: { name: 'sample-writer' }, delete_key: { id } }
  },
}
