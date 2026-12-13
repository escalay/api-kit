/** A page is laid out by the application, using points measured from its top left. @example { width: 800, height: 600, elements: [] } */
export type Sheet = {
  width: number
  height: number
  elements: Array<
    | { kind: 'box'; x: number; y: number; width: number; height: number; color: string }
    | {
        kind: 'text'
        x: number
        y: number
        value: string
        size: number
        color: string
        bold?: boolean
        width?: number
        lines?: number
      }
    | { kind: 'image'; x: number; y: number; width: number; height: number; key: string; fit?: 'cover' | 'contain' }
  >
}

/** Media operations refer to private objects, never caller-provided URLs. @example await processor.image({key:'incoming/a'}) */
export interface Processor {
  image(input: {
    key: string
    width?: number
    height?: number
    fit?: 'cover' | 'inside'
    quality?: number
  }): Promise<{ key: string; bytes: number; palette: string[]; sha256: string }>
  pdf(input: {
    title: string
    author?: string
    pages: Sheet[]
  }): Promise<{ key: string; bytes: number; sha256: string }>
}

/** Connect to a private Forgery v1 endpoint. @example const media = forgery({url,token}) */
export function forgery(options: { url: string; token: string; fetch?: typeof fetch; timeoutMs?: number }): Processor {
  const url = new URL(options.url)
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost', 'forgery'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !loopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    options.token.length < 32
  )
    throw new Error('Use HTTPS and a dedicated Forgery token of at least 32 characters')
  async function call<T>(path: string, input: unknown): Promise<T> {
    const response = await (options.fetch ?? fetch)(url.href.replace(/\/$/, '') + '/v1/' + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + options.token, 'content-type': 'application/json' },
      redirect: 'manual',
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(options.timeoutMs ?? 60000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Forgery ' + path + ' returned HTTP ' + response.status)
    }
    const result = (await response.json()) as { sha256: string; key: string; bytes: number; palette?: unknown }
    const ext = path === 'images' ? 'jpg' : 'pdf'
    if (
      !/^[a-f0-9]{64}$/.test(result.sha256) ||
      result.key !== 'processed/' + result.sha256 + '.' + ext ||
      !Number.isSafeInteger(result.bytes) ||
      result.bytes < 1 ||
      (ext === 'jpg' &&
        (!Array.isArray(result.palette) ||
          result.palette.length > 8 ||
          !result.palette.every((c) => /^#[0-9a-f]{6}$/i.test(c))))
    )
      throw new Error('Invalid Forgery result')
    return result as T
  }
  return { image: (input) => call('images', input), pdf: (input) => call('documents', input) }
}
