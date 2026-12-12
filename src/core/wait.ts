/** Long polling: a route that answers as soon as there is something, or after a few seconds with nothing. */

/** How often a wait looks again. */
export const POLL_MS = 500

/**
 * waitFor calls `look` until it finds something or `timeoutSeconds` pass, and returns what it found or undefined.
 * `0` looks once. Keep a route's wait under ~25 seconds: proxies and clients give up on longer requests.
 *
 * @example
 * const mail = await waitFor(() => repo.nextOn(addressId, { after }), timeout)
 */
export const waitFor = async <Found>(look: () => Promise<Found | undefined>, timeoutSeconds: number, pollMs = POLL_MS, options: { signal?: AbortSignal; maxPollMs?: number } = {}) => {
  const { signal, maxPollMs = pollMs } = options
  if (!Number.isFinite(pollMs) || pollMs <= 0 || !Number.isFinite(maxPollMs) || maxPollMs < pollMs) throw new RangeError('Invalid polling interval')
  const deadline = Date.now() + timeoutSeconds * 1000
  let delay = pollMs
  for (;;) {
    signal?.throwIfAborted()
    const found = await look()
    if (found !== undefined || Date.now() + pollMs > deadline) return found
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(delay, deadline - Date.now()))
      if (signal?.aborted) done()
      else signal?.addEventListener('abort', done, { once: true })
    })
    delay = Math.min(maxPollMs, delay * 2)
  }
}
