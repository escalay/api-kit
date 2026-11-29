/**
 * Standard Webhooks signatures (standardwebhooks.com): `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">` keyed
 * with the secret's bytes, a secret written `whsec_<base64>`. Web Crypto only, so it runs on Node and Workers alike.
 *
 * @example
 * const headers = await signedHeaders(secret, { id: event.id, timestamp: Math.floor(Date.now() / 1000), body })
 * await verifySignature(secret, request.headers, body) // a receiver's check: true when it is signed and fresh
 */
const encoder = new TextEncoder()
const base64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const unbase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

/**
 * A new secret: 32 random bytes as `whsec_<base64>`, to be shown once.
 *
 * @example
 * const secret = newWebhookSecret() // 'whsec_…'
 */
export const newWebhookSecret = () => `whsec_${base64(crypto.getRandomValues(new Uint8Array(32)))}`

const keyOf = (secret: string) => crypto.subtle.importKey('raw', unbase64(secret.replace(/^whsec_/, '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])

/**
 * The `webhook-signature` value for one message: `v1,<base64>`.
 *
 * @example
 * await signature('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')
 */
export const signature = async (secret: string, id: string, timestamp: number, body: string) =>
  `v1,${base64(await crypto.subtle.sign('HMAC', await keyOf(secret), encoder.encode(`${id}.${timestamp}.${body}`)))}`

/**
 * The three headers a delivery carries: `webhook-id`, `webhook-timestamp` (Unix seconds), `webhook-signature`.
 *
 * @example
 * await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...(await signedHeaders(secret, { id, timestamp, body })) } })
 */
export const signedHeaders = async (secret: string, { id, timestamp, body }: { id: string; timestamp: number; body: string }) => ({
  'webhook-id': id,
  'webhook-timestamp': String(timestamp),
  'webhook-signature': await signature(secret, id, timestamp, body),
})

/**
 * A receiver's check: one of the signatures given is ours, and the timestamp is within `toleranceSeconds` (5 minutes)
 * of now. Pass the body exactly as it came: re-encoded JSON fails.
 *
 * @example
 * if (!(await verifySignature(env.WEBHOOK_SECRET, c.req.raw.headers, await c.req.text()))) return c.body(null, 401)
 */
export const verifySignature = async (secret: string, headers: Headers, body: string, { toleranceSeconds = 300, now = Date.now() } = {}) => {
  const id = headers.get('webhook-id')
  const timestamp = Number(headers.get('webhook-timestamp'))
  const given = (headers.get('webhook-signature') ?? '').split(' ')
  if (!id || !Number.isFinite(timestamp) || Math.abs(now / 1000 - timestamp) > toleranceSeconds) return false
  const expected = await signature(secret, id, timestamp, body)
  // Every given signature is compared in full, in time that doesn't depend on where they differ
  let match = false
  for (const candidate of given) if (sameText(candidate, expected)) match = true
  return match
}

/** Compares two strings in time that depends on their length only, not on where they first differ. */
const sameText = (a: string, b: string) => {
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  let difference = left.length ^ right.length
  for (let at = 0; at < Math.max(left.length, right.length); at++) difference |= (left[at] ?? 0) ^ (right[at] ?? 0)
  return difference === 0
}
