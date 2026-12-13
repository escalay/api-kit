/** Use one database URL and pin the resulting Hyperdrive ID for subsequent releases. */
export async function cloudflare(path: string, method = 'GET', body?: unknown) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID
  const token = process.env.CLOUDFLARE_API_TOKEN
  if (!account || !token) throw new Error('Missing Cloudflare account or deploy token')
  const response = await fetch('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  })
  const data = (await response.json()) as { success: boolean; result: unknown; errors?: Array<{ code: number }> }
  if (!response.ok || !data.success)
    throw new Error(
      'Cloudflare ' + method + ' ' + path + ' returned ' + response.status + ' (' + data.errors?.[0]?.code + ')',
    )
  return data.result
}
type Configuration = {
  id: string
  name: string
  caching?: { disabled?: boolean }
  origin?: { host?: string; service_id?: string; port?: number; database?: string; user?: string }
}
export async function hyperdrive(url: string, name: string) {
  const source = new URL(url)
  if (!/^postgres(ql)?:$/.test(source.protocol) || !source.username || !source.password || source.pathname.length < 2)
    throw new Error('Supply a direct PostgreSQL connection string')
  const service = process.env.VPC_SERVICE_ID
  const host = source.hostname
  const database = decodeURIComponent(source.pathname.slice(1))
  const user = decodeURIComponent(source.username)
  const port = Number(source.port || 5432)
  const path = '/hyperdrive/configs'
  const id = process.env.HYPERDRIVE_ID
  const existing = id
    ? ((await cloudflare(path + '/' + encodeURIComponent(id))) as Configuration)
    : ((await cloudflare(path)) as Configuration[]).find((config) => config.name === name)
  if (existing) {
    const origin = existing.origin
    if (
      !existing.caching?.disabled ||
      !origin ||
      origin.user !== user ||
      origin.database !== database ||
      (service ? origin.service_id !== service : origin.host !== host || origin.port !== port)
    )
      throw new Error('Check the Hyperdrive origin and disable caching before switching')
    return existing.id
  }
  if (!service && ['localhost', '127.0.0.1', '[::1]', 'postgres'].includes(host))
    throw new Error('For a private database configure a VPC service first')
  const created = (await cloudflare(path, 'POST', {
    name,
    caching: { disabled: true },
    origin: {
      scheme: 'postgres',
      user,
      database,
      password: decodeURIComponent(source.password),
      ...(service ? { service_id: service } : { host, port }),
    },
  })) as Configuration
  if (!created.id) throw new Error('Missing Hyperdrive configuration ID')
  return created.id
}
