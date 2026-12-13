import { AwsClient } from 'aws4fetch'

/** Private, bounded objects. @example await store.put('media/photo.jpg', bytes, 'image/jpeg') */
export interface ObjectStore {
  put(key: string, value: Uint8Array, contentType: string): Promise<void>
  get(key: string, maxBytes: number): Promise<Uint8Array | null>
  remove(key: string): Promise<void>
}

/** Restrict keys to portable path segments, independent of the host filesystem. @example objectKey('boards/42.pdf') */
export function objectKey(key: string) {
  if (key.length > 512 || key.split('/').some((s) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(s)))
    throw new Error('Invalid object key')
  return key
}

async function bounded(body: ReadableStream<Uint8Array>, size: number, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || size > limit) {
    await body.cancel()
    throw new RangeError('Object too large')
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) {
        await reader.cancel()
        throw new RangeError('Object too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return bytes
}

/** S3 path-style endpoint with SigV4, including R2 (region auto). @example s3Store({ endpoint, bucket, accessKeyId, secretAccessKey }) */
export function s3Store(config: {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  region?: string
  prefix?: string
  sessionToken?: string
  fetch?: typeof fetch
}): ObjectStore {
  const { endpoint, bucket, prefix = '', accessKeyId, secretAccessKey, region = 'auto', sessionToken } = config
  const url = new URL(endpoint)
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (
    (!local && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !accessKeyId ||
    !secretAccessKey ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
  )
    throw new Error('Invalid S3 configuration')
  const base = url.href.replace(/\/$/, '') + '/' + bucket + '/' + (prefix ? objectKey(prefix) + '/' : '')
  const client = new AwsClient({ service: 's3', accessKeyId, secretAccessKey, sessionToken, region })
  async function send(method: string, key: string, init?: RequestInit) {
    const signed = await client.sign(base + objectKey(key), { method, ...init })
    const res = await (config.fetch ?? fetch)(signed, { redirect: 'manual', signal: AbortSignal.timeout(30000) })
    if (!res.ok && !(method !== 'PUT' && res.status === 404)) {
      await res.body?.cancel()
      throw new Error('Object store returned HTTP ' + res.status)
    }
    return res
  }
  return {
    async put(key, value, contentType) {
      const r = await send('PUT', key, { body: new Uint8Array(value), headers: { 'content-type': contentType } })
      await r.body?.cancel()
    },
    async get(key, maxBytes) {
      const r = await send('GET', key)
      if (r.status === 404) {
        await r.body?.cancel()
        return null
      }
      if (!r.body) throw new Error('Object store returned an empty stream')
      return bounded(r.body, Number(r.headers.get('content-length')), maxBytes)
    },
    async remove(key) {
      await (await send('DELETE', key)).body?.cancel()
    },
  }
}

/** Adapt the R2 binding directly. @example r2Store(env.MEDIA, 'staging') */
export function r2Store(
  bucket: {
    get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>
    put(key: string, value: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>
    delete(key: string): Promise<void>
  },
  prefix = '',
): ObjectStore {
  const path = (key: string) => (prefix ? objectKey(prefix) + '/' : '') + objectKey(key)
  return {
    async put(key, value, contentType) {
      await bucket.put(path(key), new Uint8Array(value), { httpMetadata: { contentType } })
    },
    async get(key, limit) {
      const value = await bucket.get(path(key))
      return value ? bounded(value.body, value.size, limit) : null
    },
    remove: (key) => bucket.delete(path(key)),
  }
}

/** An isolated, copying test double. @example const objects = memoryObjects() */
export function memoryObjects(): ObjectStore {
  const objects = new Map<string, Uint8Array>()
  return {
    async put(key, value) {
      objects.set(objectKey(key), new Uint8Array(value))
    },
    async get(key, limit) {
      const value = objects.get(objectKey(key))
      if (!value) return null
      if (!Number.isSafeInteger(limit) || limit < 1 || value.length > limit) throw new RangeError('Object too large')
      return value.slice()
    },
    async remove(key) {
      objects.delete(objectKey(key))
    },
  }
}
