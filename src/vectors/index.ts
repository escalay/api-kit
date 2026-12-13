/**
 * Embeddings and vector search as apps built on the kit share them. Gemini Embedding 2 (through OpenRouter) puts text and
 * images in one 768-dimension space, so an item gets up to two vectors:
 *   look     its picture, flattened onto white at most 384 px: "looks like this", search by a pasted image
 *   meaning  its words in Gemini's document format: what it shows and is about
 * and a query, typed or pasted, is compared against either. Vectors come back unit length: a dot product is the cosine.
 *
 * A paid call is never lost: `embedMissing` appends each batch to an append-only JSONL ledger the moment it returns,
 * keyed by a hash of model, size and content, so a crash, a rerun or another machine pays only for what changed. A
 * 402/403 from OpenRouter (the key's cap or the account's credit) is a `SpendCapError` that stops the run.
 *
 * Plain fetch for texts and images alike: the AI SDK's embed() takes strings only.
 *
 * @example
 * const embedder = createEmbedder({ apiKey: process.env.OPENROUTER_API_KEY! })
 * await embedMissing({ file: 'vectors/meaning.jsonl', items: notes.map((note) => ({ key: note.id, content: documentText(note.client, [note.industry]) })), embed: embedder.documents })
 * const meaning = await readVectorSpace('vectors/meaning.jsonl')
 * standouts(meaning, await embedder.query('a fox made of triangles'), { limit: 24 })
 */
import { createHash } from 'node:crypto'
import { appendFile, open, readFile, stat, truncate, unlink } from 'node:fs/promises'

export const EMBEDDING_MODEL = 'google/gemini-embedding-2'
export const DIMENSIONS = 768
export const IMAGE_PX = 384
/** The least a row must stand out (standard deviations above the query's mean) to count as a match; see `standouts`. */
export const MIN_Z = 3.5

const ENDPOINT = 'https://openrouter.ai/api/v1/embeddings'
// Gemini's batchEmbedContents limit for texts; images are heavier per request
const TEXTS_PER_REQUEST = 100
const IMAGES_PER_REQUEST = 32
const RETRY_ON = /\b(408|429|5\d\d)\b|fetch failed|ECONNRESET|ETIMEDOUT|terminated/

/** OpenRouter refused for money: the key's own cap or the account's credit ran out. Stops a build; a search route answers 429 `spend_cap`. */
export class SpendCapError extends Error {}

/** A text, or an image as a data URL (`imageDataUrl`). */
export type EmbeddingInput = string | { image: string }
export type Embedded = { vectors: Float32Array[]; tokens: number; cost: number }
export type LedgerLine = { key: string; hash: string; vector: string }
export type VectorSpace = { keys: string[]; matrix: Float32Array; rowOf: Map<string, number> }
export type Match = { key: string; score: number }

/**
 * A document in the format Gemini Embedding 2 reads (it has no task type; it reads these prefixes). Empty parts drop.
 *
 * @example
 * documentText('Doctor with a patient', ['A consultation.', 'Category: Medical']) // 'title: Doctor with a patient | text: A consultation.. Category: Medical'
 */
export const documentText = (title: string, parts: (string | null | undefined | false)[]) => `title: ${title} | text: ${parts.filter(Boolean).join('. ')}`

/** A search in Gemini's query format. @example queryText(' dark mode ') // 'task: search result | query: dark mode' */
export const queryText = (query: string) => `task: search result | query: ${query.trim()}`

/** Changes with the content, the model or the size, so the ledger re-embeds exactly what went stale. @example hashOf(documentText(…)) */
export const hashOf = (content: string | Uint8Array) => createHash('sha256').update(`${EMBEDDING_MODEL}|${DIMENSIONS}|`).update(content).digest('hex').slice(0, 16)

/**
 * Any image → the JPEG data URL a look vector is made from: at most 384 px (258 tokens), transparency on white. Loads
 * `sharp` on first use, so an app that embeds only text never needs it.
 *
 * @example
 * await imageDataUrl(pngBuffer)
 */
export const imageDataUrl = async (input: Uint8Array | string) => {
  // Keep the optional native dependency out of text-only Worker bundles.
  const packageName: string = 'sharp'
  const { default: sharp } = await import(/* @vite-ignore */ packageName)
  const jpeg = await sharp(input).resize(IMAGE_PX, IMAGE_PX, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer()
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`
}

const toUnitVector = (values: ArrayLike<number>) => {
  const vector = Float32Array.from(values)
  let length = 0
  for (const value of vector) length += value * value
  length = Math.sqrt(length) || 1
  return vector.map((value) => value / length)
}

/** A vector as the ledger stores it, and back. @example decodeVector(encodeVector(v)) */
export const encodeVector = (vector: Float32Array) => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64')
export const decodeVector = (base64: string) => {
  const bytes = Buffer.from(base64, 'base64')
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
}

const withRetries = async <T>(attempt: () => Promise<T>, tries = 6): Promise<T> => {
  for (let n = 1; ; n++) {
    try {
      return await attempt()
    } catch (error) {
      if (error instanceof SpendCapError || n >= tries || !RETRY_ON.test(String(error))) throw error
      await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 2 ** n * 500)))
    }
  }
}

/**
 * One OpenRouter request: inputs → unit vectors in order, with what it says it cost. Retries rate limits and server
 * errors with backoff; throws `SpendCapError` on 402/403.
 *
 * @example
 * const { vectors, cost } = await embedRequest(key, [queryText('soup'), { image: await imageDataUrl(png) }])
 */
export const embedRequest = (apiKey: string, inputs: EmbeddingInput[], fetchImpl: typeof fetch = fetch): Promise<Embedded> =>
  withRetries(async () => {
    const response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: EMBEDDING_MODEL, dimensions: DIMENSIONS, input: inputs.map((input) => (typeof input === 'string' ? input : { content: [{ type: 'image_url', image_url: { url: input.image } }] })) }),
    })
    const body = (await response.json().catch(() => ({}))) as { data?: { index: number; embedding: number[] }[]; usage?: { prompt_tokens?: number; cost?: number }; error?: { message?: string } }
    if (response.status === 402 || response.status === 403) throw new SpendCapError(`OpenRouter ${response.status}: ${body.error?.message ?? 'refused'}`)
    if (!response.ok || body.data?.length !== inputs.length) throw new Error(`OpenRouter ${response.status}: ${body.error?.message ?? `${body.data?.length ?? 0} of ${inputs.length} embeddings`}`)
    return { vectors: [...body.data].sort((a, b) => a.index - b.index).map((item) => toUnitVector(item.embedding)), tokens: body.usage?.prompt_tokens ?? 0, cost: body.usage?.cost ?? 0 }
  })

const inBatches = async (apiKey: string, fetchImpl: typeof fetch, inputs: EmbeddingInput[], size: number): Promise<Embedded> => {
  const batches = await Promise.all(Array.from({ length: Math.ceil(inputs.length / size) }, (_, n) => embedRequest(apiKey, inputs.slice(n * size, (n + 1) * size), fetchImpl)))
  return { vectors: batches.flatMap((batch) => batch.vectors), tokens: batches.reduce((sum, batch) => sum + batch.tokens, 0), cost: batches.reduce((sum, batch) => sum + batch.cost, 0) }
}

/**
 * The embedder an app holds: documents and images in batches for a build, and queries (typed or a picture) for a
 * search, each cached (the last `cacheSize`) so a repeated query costs nothing.
 *
 * @example
 * const embedder = createEmbedder({ apiKey: env.OPENROUTER_API_KEY })
 * await embedder.query('a lettermark with negative space') // Float32Array(768)
 * await embedder.image(await imageDataUrl(upload))         // a picture as a query
 */
export const createEmbedder = ({ apiKey, fetchImpl = fetch, cacheSize = 500 }: { apiKey: string; fetchImpl?: typeof fetch; cacheSize?: number }) => {
  const cache = new Map<string, Float32Array>()
  const pending = new Map<string, Promise<Float32Array>>()
  const cached = async (id: string, input: EmbeddingInput) => {
    const hit = cache.get(id) ?? pending.get(id)
    if (hit) return hit
    const request = embedRequest(apiKey, [input], fetchImpl).then(({ vectors }) => {
      const vector = vectors[0]!
      if (cacheSize > 0) {
        if (cache.size >= cacheSize) cache.delete(cache.keys().next().value!)
        cache.set(id, vector)
      }
      return vector
    })
    pending.set(id, request)
    try {
      return await request
    } finally {
      pending.delete(id)
    }
  }
  return {
    /** Documents (`documentText`) → vectors in order, 100 per request. */
    documents: (texts: string[]) => inBatches(apiKey, fetchImpl, texts, TEXTS_PER_REQUEST),
    /** Image data URLs → vectors in order, 32 per request. */
    images: (dataUrls: string[]) => inBatches(apiKey, fetchImpl, dataUrls.map((image) => ({ image })), IMAGES_PER_REQUEST),
    /** A typed search in Gemini's query format; case and spacing don't make a new call. */
    query: (query: string) => cached(`q:${query.trim().toLowerCase()}`, queryText(query.trim().toLowerCase())),
    /** A picture as a query (`imageDataUrl` first). */
    image: (dataUrl: string) => cached(`i:${hashOf(dataUrl)}`, { image: dataUrl }),
  }
}

export type Embedder = ReturnType<typeof createEmbedder>

// ---- Ledgers: one JSONL per space, append-only, the last line per key wins ----

type TornLine = { line: number; at: number }

/** Scan without retaining the file. Only a malformed final line can be the result of an interrupted append. */
const scanLedger = async (file: string, visit: (entry: LedgerLine, line: number) => void): Promise<{ torn: TornLine | null; unended: boolean }> => {
  const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!handle) return { torn: null, unended: false }
  let torn: TornLine | null = null
  let at = 0
  let line = 0
  const consume = (text: string) => {
    line++
    if (text.trim()) {
      if (torn) throw new Error(`${file}: line ${torn.line} is not a ledger line. Restore the file from its copy.`)
      let parsed: LedgerLine
      try {
        parsed = JSON.parse(text)
      } catch {
        torn = { line, at }
        return
      }
      if (typeof parsed?.key !== 'string' || typeof parsed.hash !== 'string' || typeof parsed.vector !== 'string') throw new Error(`${file}: line ${line} is not a ledger line.`)
      visit(parsed, line)
    }
    at += Buffer.byteLength(text) + 1
  }
  let pending = ''
  for await (const chunk of handle.createReadStream({ encoding: 'utf8' })) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()!
    for (const text of lines) consume(text)
  }
  if (pending) consume(pending)
  return { torn, unended: Boolean(pending) }
}
const tornWarning = (file: string, torn: { line: number }) => `${file}: line ${torn.line} is torn (a write cut short) and left out; the next embedMissing drops it and embeds its item again.`

/**
 * A space's ledger by key; a missing file is an empty ledger. A torn last line is left out with a warning.
 * @example const ledger = await readLedger('vectors/look.jsonl')
 */
export const readLedger = async (file: string): Promise<Map<string, LedgerLine>> => {
  const ledger = new Map<string, LedgerLine>()
  const { torn } = await scanLedger(file, (entry) => ledger.set(entry.key, entry))
  if (torn) console.warn(tornWarning(file, torn))
  return ledger
}

/**
 * Load a space directly from a JSONL file. The first pass finds the final row per key and the second fills the matrix.
 * @example const space = await readVectorSpace('vectors/look.jsonl', (key) => catalog.has(key))
 */
export const readVectorSpace = async (file: string, keep: (key: string) => boolean = () => true): Promise<VectorSpace> => {
  const last = new Map<string, number>()
  const { torn } = await scanLedger(file, ({ key }, line) => last.set(key, line))
  if (torn) console.warn(tornWarning(file, torn))
  const keys = [...last.keys()].filter(keep)
  const rowOf = new Map(keys.map((key, row) => [key, row]))
  const matrix = new Float32Array(keys.length * DIMENSIONS)
  let filled = 0
  if (keys.length) await scanLedger(file, ({ key, vector }, line) => {
    const row = rowOf.get(key)
    if (row === undefined || last.get(key) !== line) return
    const decoded = decodeVector(vector)
    if (decoded.length !== DIMENSIONS) throw new Error(`${file}: expected ${DIMENSIONS} dimensions on line ${line}`)
    matrix.set(decoded, row * DIMENSIONS)
    filled++
  })
  if (filled !== keys.length) throw new Error(`${file}: ledger changed during loading, try again.`)
  return { keys, matrix, rowOf }
}
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it runs, as another user
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** How long a lock without a process id may be a writer that made it and has not written its id yet. */
const STARTING_MS = 10_000

/**
 * Who holds a lock: its process, or, while it holds no id and is under `STARTING_MS` old, a writer still starting.
 * `held` is false once that process is gone, or an empty lock is older.
 */
const holderOf = async (lock: string): Promise<{ pid?: number; held: boolean }> => {
  const pid = Number(await readFile(lock, 'utf8').catch(() => '')) || undefined
  if (pid) return { pid, held: isAlive(pid) }
  const madeAt = (await stat(lock).catch(() => undefined))?.mtimeMs
  return { held: madeAt !== undefined && Date.now() - madeAt < STARTING_MS }
}

/**
 * Takes `<file>.lock` (made only if missing, holding this process's id) so one writer appends to a ledger at a time;
 * a lock whose process is gone, or one left empty for `STARTING_MS`, is taken over. Returns its release.
 */
const lockLedger = async (file: string): Promise<() => Promise<void>> => {
  const lock = `${file}.lock`
  for (let attempt = 1; ; attempt++) {
    try {
      const handle = await open(lock, 'wx')
      await handle.writeFile(String(process.pid))
      await handle.close()
      return () => unlink(lock).catch(() => {})
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const holder = await holderOf(lock)
      if (attempt > 1 || holder.held) throw new Error(`${file} is being written by process ${holder.pid ?? 'unknown'} (${lock}): run one embedMissing per ledger at a time. If none runs, delete ${lock}.`)
      await unlink(lock).catch(() => {})
    }
  }
}

/** Adds lines to a ledger; never rewrites it. @example await appendLedger(file, [{ key, hash, vector: encodeVector(v) }]) */
export const appendLedger = (file: string, lines: LedgerLine[]) => appendFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''))

export type LedgerItem = {
  key: string
  /** What the vector is made from: a document's text, or an image's bytes. Its hash decides whether it is stale. */
  content: string | Uint8Array
  /** What to send, when it differs from `content` (an image's data URL); made only for stale items. */
  input?: () => EmbeddingInput | Promise<EmbeddingInput>
}

export type EmbedRun = { embedded: number; fresh: number; failed: string[]; tokens: number; cost: number; stopped?: 'budget' | 'spend cap' }

/**
 * Embeds the items whose vectors are missing or stale and appends each batch to the ledger as soon as it returns, so
 * nothing paid for is lost. With a finite budget, batches run one at a time unless strictBudget reserves maxBatchCost
 * for each in advance. Strict mode stops before charging when no reliable maximum fits. Either mode stops on a
 * `SpendCapError`; a rerun picks up where it stopped. `limit` embeds at most that many (a pilot). An item whose input
 * can't be made (a picture that won't render) is skipped and named in `failed`; the rest of its batch still goes.
 * One run writes a ledger at a time (`<file>.lock`; a second throws), and it first drops a torn last line.
 *
 * @example
 * await embedMissing({ file: 'vectors/look.jsonl', items: notes.map((l) => ({ key: l.id, content: l.svg, input: async () => ({ image: await imageDataUrl(l.png) }) })), embed: (inputs) => embedRequest(key, inputs), batchSize: 32, budget: 2, limit: 200 })
 */
export const embedMissing = async (options: EmbedMissingOptions): Promise<EmbedRun> => {
  const release = await lockLedger(options.file)
  try {
    return await embedLocked(options)
  } finally {
    await release()
  }
}

type EmbedMissingOptions = {
  file: string
  items: LedgerItem[]
  embed: (inputs: EmbeddingInput[]) => Promise<Embedded>
  batchSize?: number
  concurrency?: number
  budget?: number
  strictBudget?: boolean
  /** Reliable upper bound in USD for one call to embed, including any requests it makes internally. */
  maxBatchCost?: number
  limit?: number
  log?: (message: string) => void
}

const embedLocked = async ({ file, items, embed, batchSize = 100, concurrency = 4, budget = Infinity, strictBudget = false, maxBatchCost, limit = Infinity, log = () => {} }: EmbedMissingOptions): Promise<EmbedRun> => {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || !Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('batchSize and concurrency must be positive integers.')
  if (!(budget >= 0)) throw new RangeError('budget must be non-negative.')
  const hashes = new Map<string, string>()
  const { torn, unended } = await scanLedger(file, ({ key, hash }) => hashes.set(key, hash))
  if (torn) {
    console.warn(tornWarning(file, torn))
    await truncate(file, torn.at)
  } else if (unended) await appendFile(file, '\n')
  const outdated = items.map((item) => ({ item, hash: hashOf(item.content) })).filter(({ item, hash }) => hashes.get(item.key) !== hash)
  const stale = outdated.slice(0, limit)
  const run: EmbedRun = { embedded: 0, fresh: items.length - outdated.length, failed: [], tokens: 0, cost: 0 }
  const slots = !strictBudget && Number.isFinite(budget) ? 1 : concurrency
  const reservation = strictBudget ? maxBatchCost ?? NaN : 0
  const active = new Set<Promise<void>>()
  let writing = Promise.resolve()
  let failure: { error: unknown } | undefined
  const dispatch = async (batch: { item: LedgerItem; hash: string; input: EmbeddingInput }[]) => {
    const { vectors, tokens, cost } = await embed(batch.map(({ input }) => input))
    if (vectors.length !== batch.length) throw new Error('The embedder returned the wrong number of vectors.')
    const lines = batch.map(({ item, hash }, n) => ({ key: item.key, hash, vector: encodeVector(vectors[n]!) }))
    // A failed append can leave a torn line. Never append over it.
    writing = writing.then(() => appendLedger(file, lines))
    const invalid = !Number.isFinite(cost) || cost < 0 || (strictBudget && cost > reservation)
    if (invalid) failure ??= { error: new Error('The embedder returned an invalid cost or exceeded maxBatchCost. Check its pricing before resuming.') }
    await writing
    run.embedded += batch.length
    run.tokens += tokens
    run.cost += cost
    log(`${run.embedded}/${stale.length} embedded, ${run.tokens} tokens, $${run.cost.toFixed(4)}`)
  }
  const stopped = () => run.stopped !== undefined || failure !== undefined
  const affordable = () => run.cost + (active.size + 1) * reservation <= budget
  try {
    for (let at = 0; at < stale.length; at += batchSize) {
      // An active job owns its reservation until its cost is known and the ledger contains the result.
      while (!stopped() && active.size && (active.size >= slots || !affordable())) await Promise.race(active)
      if (stopped()) break
      if (run.cost >= budget || (strictBudget && (!Number.isFinite(budget) || !Number.isFinite(reservation) || reservation < 0 || !affordable()))) {
        run.stopped = 'budget'
        break
      }
      const made = await Promise.allSettled(stale.slice(at, at + batchSize).map(async ({ item, hash }) => {
        if (!item.input && typeof item.content !== 'string') throw new Error(`${item.key}: bytes need an input() that makes the image data URL`)
        return { item, hash, input: item.input ? await item.input() : item.content as string }
      }))
      const batch = made.flatMap((result) => {
        if (result.status === 'fulfilled') return [result.value]
        const reason = String((result.reason as Error)?.message ?? result.reason)
        run.failed.push(reason)
        log(`skipped: ${reason}`)
        return []
      })
      if (stopped()) break
      if (!batch.length) continue
      const job = dispatch(batch).catch((error) => {
        if (error instanceof SpendCapError) {
          run.stopped = 'spend cap'
          log(error.message)
        } else failure ??= { error }
      }).finally(() => active.delete(job))
      active.add(job)
    }
  } finally {
    await Promise.allSettled(active)
  }
  if (failure) throw failure.error
  return run
}
// ---- Search ----

/**
 * A ledger as a searchable matrix; `keep` drops keys no longer in the catalog.
 *
 * @example
 * const look = vectorSpace(await readLedger('vectors/look.jsonl'), (key) => catalog.has(key))
 */
export const vectorSpace = (ledger: Map<string, LedgerLine>, keep: (key: string) => boolean = () => true): VectorSpace => {
  const keys = [...ledger.keys()].filter(keep)
  const matrix = new Float32Array(keys.length * DIMENSIONS)
  keys.forEach((key, row) => matrix.set(decodeVector(ledger.get(key)!.vector), row * DIMENSIONS))
  return { keys, matrix, rowOf: new Map(keys.map((key, row) => [key, row])) }
}

/** One key's vector, or undefined. @example vectorOf(look, 'note:1') */
export const vectorOf = (space: VectorSpace, key: string) => {
  const row = space.rowOf.get(key)
  return row === undefined ? undefined : space.matrix.subarray(row * DIMENSIONS, (row + 1) * DIMENSIONS)
}

/** The normalised mean of some rows: a collection's style as one vector. @example centroid(look, pack.keys) */
export const centroid = (space: VectorSpace, keys: string[]) => {
  const sum = new Float32Array(DIMENSIONS)
  for (const key of keys) {
    const row = vectorOf(space, key)
    if (row) for (let d = 0; d < DIMENSIONS; d++) sum[d]! += row[d]!
  }
  return toUnitVector(sum)
}

const similarities = (space: VectorSpace, query: Float32Array) => {
  const scores = new Float32Array(space.keys.length)
  for (let row = 0, at = 0; row < scores.length; row++) {
    let sum = 0
    for (let d = 0; d < DIMENSIONS; d++, at++) sum += space.matrix[at]! * query[d]!
    scores[row] = sum
  }
  return scores
}

type Pick = { limit: number; keep?: (key: string) => boolean; groupOf?: (key: string) => string; perGroup?: number }

// Keep only the best page in score order. Inserting after equals preserves the ledger's tie order.
const best = (space: VectorSpace, scores: Float32Array, pass: (row: number) => boolean, { limit, keep = () => true, groupOf, perGroup = Infinity }: Pick) => {
  if (limit <= 0 || (groupOf && perGroup <= 0)) return []
  const page: { row: number; score: number; group?: string }[] = []
  const counts = new Map<string, number>()
  for (let row = 0; row < scores.length; row++) {
    const score = scores[row]!
    if ((page.length >= limit && score <= page[page.length - 1]!.score) || !pass(row)) continue
    const key = space.keys[row]!
    if (!keep(key)) continue
    const group = groupOf?.(key)
    const count = group === undefined ? 0 : counts.get(group) ?? 0
    if (group !== undefined && count >= perGroup) {
      let last = page.length - 1
      while (page[last]!.group !== group) last--
      if (score <= page[last]!.score) continue
      page.splice(last, 1)
    } else if (group !== undefined) counts.set(group, count + 1)
    let low = 0
    let high = page.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (page[mid]!.score < score) high = mid
      else low = mid + 1
    }
    page.splice(low, 0, { row, score, group })
    if (page.length > limit) {
      const dropped = page.pop()!.group
      if (dropped !== undefined) {
        const left = counts.get(dropped)! - 1
        if (left) counts.set(dropped, left)
        else counts.delete(dropped)
      }
    }
  }
  return page.map(({ row }) => row)
}
const rounded = (value: number) => Math.round(value * 1000) / 1000

/**
 * The `limit` rows most like `query` that `keep` allows, best first, at most `perGroup` per `groupOf`. For "similar to
 * this item", where there is always an answer.
 *
 * @example
 * nearest(look, vectorOf(look, 'note:1')!, { limit: 12, keep: (key) => key !== 'note:1' })
 */
export const nearest = (space: VectorSpace, query: Float32Array, pick: Pick): Match[] => {
  const scores = similarities(space, query)
  return best(space, scores, () => true, pick).map((row) => ({ key: space.keys[row]!, score: rounded(scores[row]!) }))
}

/**
 * The rows that stand out for this query, best first, with how far they stand out (`z`). Gemini's similarities sit in
 * a narrow band (a nonsense query scored 0.52–0.60 against everything, real matches 0.55–0.71), so no fixed floor
 * separates them. Scoring every row gives the query's own distribution: a match is `minZ` standard deviations above its
 * mean. Noise alone reaches about √(2 ln n) among n rows, so the default bar rises with the catalog (3.5 at 552 rows,
 * 4.12 at 42k, measured on a 42k-row catalogue). `keep` applies after, so a small filtered set can still stand out.
 * A query matching nothing returns nothing. `minScore` adds a raw-similarity floor for a corpus that is all about one
 * subject, where everything stands out a little and only the score separates a real match.
 *
 * @example
 * standouts(meaning, await embedder.query('a fox'), { limit: 24, groupOf: (key) => authorOf(key), perGroup: 3 })
 */
export const standouts = (space: VectorSpace, query: Float32Array, { minZ, minScore = -Infinity, ...pick }: Pick & { minZ?: number; minScore?: number }): (Match & { z: number })[] => {
  const scores = similarities(space, query)
  if (scores.length < 2) return best(space, scores, (row) => scores[row]! >= minScore, pick).map((row) => ({ key: space.keys[row]!, score: rounded(scores[row]!), z: 0 }))
  let mean = 0
  for (const score of scores) mean += score / scores.length
  let variance = 0
  for (const score of scores) variance += (score - mean) ** 2 / scores.length
  const deviation = Math.sqrt(variance) || 1
  const bar = minZ ?? Math.max(MIN_Z, Math.sqrt(2 * Math.log(scores.length)) - 0.5)
  const floor = Math.max(mean + bar * deviation, minScore)
  return best(space, scores, (row) => scores[row]! >= floor, pick).map((row) => ({ key: space.keys[row]!, score: rounded(scores[row]!), z: rounded((scores[row]! - mean) / deviation) }))
}
