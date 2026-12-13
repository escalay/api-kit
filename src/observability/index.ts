/** Fixed operation names prevent user identifiers from entering metric labels. @example const op: Operation = 'http' */
export type Operation =
  | 'http'
  | 'storage.read'
  | 'storage.write'
  | 'storage.delete'
  | 'image'
  | 'pdf'
  | 'job'
  | 'cron'
  | 'deploy'
  | 'database'
/** One observation. Times are Unix milliseconds. @example const event = {operation:'http',start,end,status:200} */
export type Observation = {
  operation: Operation
  start: number
  end: number
  status: number
  pending?: number
  lag?: number
  retries?: number
  uncertain?: number
}
/** An app can replace the exporter without changing the handlers. @example await sink.record(event) */
export type Observer = { record: (event: Observation) => Promise<void> }

/** Time work without letting collector outages change application responses. @example await observe(sink,'pdf',render) */
export async function observe<T>(
  sink: Observer | undefined,
  operation: Operation,
  work: () => Promise<T>,
  waitUntil?: (task: Promise<void>) => void,
): Promise<T> {
  if (!sink) return work()
  const start = Date.now()
  let status = 500
  try {
    const result = await work()
    status = result instanceof Response ? result.status : 200
    return result
  } finally {
    const event = { operation, start, end: Date.now(), status }
    const task = Promise.resolve()
      .then(() => sink.record(event))
      .catch(() => undefined)
    if (waitUntil) waitUntil(task)
    else await task
  }
}

const attributes = (tags: Record<string, string>) =>
  Object.entries(tags).map(([key, stringValue]) => ({ key, value: { stringValue } }))
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n)
const hex = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => b.toString(16).padStart(2, '0')).join('')

/** Export OTLP/HTTP JSON to a collector. @example const sink=otlp({endpoint,service:'desk',runtime:'docker'}) */
export function otlp(options: {
  endpoint: string
  service: string
  runtime: 'docker' | 'cloudflare'
  version?: string
  authorization?: string
  fetch?: typeof fetch
  onFailure?: () => void
}): Observer {
  const url = new URL(options.endpoint)
  if (
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', 'collector'].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Use an HTTPS collector or a local service')
  const resource = {
    attributes: attributes({
      'service.name': options.service,
      'service.version': options.version ?? 'dev',
      'deployment.runtime': options.runtime,
    }),
  }
  const scope = { name: 'escalay.kit' }
  async function send(path: string, body: unknown) {
    const response = await (options.fetch ?? fetch)(url.href.replace(/\/$/, '') + '/v1/' + path, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(options.authorization ? { authorization: options.authorization } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error('Collector rejected ' + path)
  }
  return {
    async record(event) {
      const timeUnixNano = nanos(event.end)
      const startTimeUnixNano = nanos(event.start)
      const traceId = hex(16),
        spanId = hex(8)
      const error = event.status >= 500
      const labels = attributes({
        operation: event.operation,
        runtime: options.runtime,
        outcome: error ? 'error' : event.status >= 400 ? 'rejected' : 'ok',
      })
      const point = { attributes: labels, timeUnixNano, startTimeUnixNano }
      const sum = (name: string, unit: string, value: number) => ({
        name,
        unit,
        sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ ...point, asDouble: value }] },
      })
      const metrics: unknown[] = [
        sum('kit.operations', '1', 1),
        sum('kit.duration', 's', Math.max(0, event.end - event.start) / 1000),
      ]
      for (const [name, value] of Object.entries({
        pending: event.pending,
        lag: event.lag,
        retries: event.retries,
        uncertain: event.uncertain,
      })) {
        if (value !== undefined)
          metrics.push({
            name: 'kit.jobs.' + name,
            unit: name === 'lag' ? 's' : '{job}',
            gauge: { dataPoints: [{ attributes: labels, timeUnixNano, asDouble: value }] },
          })
      }
      const span = {
        traceId,
        spanId,
        name: event.operation,
        kind: event.operation === 'http' ? 2 : 1,
        attributes: labels,
        startTimeUnixNano,
        endTimeUnixNano: timeUnixNano,
        status: { code: error ? 2 : 1 },
      }
      const log = {
        traceId,
        spanId,
        timeUnixNano,
        severityNumber: error ? 17 : 9,
        body: { stringValue: event.operation + ' ' + event.status },
        attributes: labels,
      }
      const result = await Promise.allSettled([
        send('metrics', { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics }] }] }),
        send('traces', { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [span] }] }] }),
        send('logs', { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [log] }] }] }),
      ])
      if (result.some((entry) => entry.status === 'rejected')) options.onFailure?.()
    },
  }
}
