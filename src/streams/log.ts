/**
 * An append-only log addressed by byte offset: what a long job writes, read later from any offset, by any number of
 * readers, while it is still being written. The newest bytes stay in memory (a ring); an optional `LogFile` keeps
 * the rest, so an old offset is still readable. Offsets never move: re-reading one gives the same bytes.
 *
 * @example
 * const log = createLog({ ringBytes: 256 * 1024 })
 * child.stdout.on('data', (chunk) => log.append(chunk))
 * child.on('close', () => log.end())
 */

/** Where a log keeps the bytes that leave the ring: `nodeLogFile(path)` on Node, or anything with these three. */
export interface LogFile {
  append(bytes: Uint8Array): void
  read(position: number, length: number): Promise<Uint8Array>
  /** Bytes it holds: the file stops growing at its cap, the ring goes on. */
  readonly size: number
}

export interface LogOptions {
  /** Bytes kept in memory (default 1 MiB). */
  ringBytes?: number
  file?: LogFile
  /** Bytes the file may hold (default 50 MiB); past it, only the ring keeps the newest. */
  fileCapBytes?: number
}

export interface LogSlice {
  bytes: Uint8Array
  /** Where these bytes start: the asked offset, or later when the bytes there are no longer kept. */
  offset: number
  /** Where the next read starts. */
  nextOffset: number
  /** Bytes between the asked offset and `offset` that are no longer kept. */
  skipped: number
  /** Everything has been read and the log is closed. */
  eof: boolean
}

export interface Log {
  /** Bytes written so far: the offset the next byte will have. */
  readonly size: number
  readonly ended: boolean
  append(bytes: Uint8Array): void
  /** Closes the log: no more bytes come, and every waiter wakes. */
  end(): void
  read(offset: number, limit: number): Promise<LogSlice>
  /** Resolves once there are bytes past `offset`, the log ends, the time is up, or `signal` aborts. */
  waitPast(offset: number, timeoutMs: number, signal?: AbortSignal): Promise<void>
}

const MIB = 1024 * 1024

/**
 * A log that grows as a job writes: the newest `ringBytes` in memory, the rest in `file` (up to `fileCapBytes`) when
 * one is given. Without a file, bytes older than the ring are gone, and a read says how many (`skipped`).
 *
 * @example
 * const log = createLog({ file: nodeLogFile(`data/logs/${build.id}.log`) })
 * log.append(new TextEncoder().encode('compiling…\n'))
 * log.end()
 */
export const createLog = ({ ringBytes = MIB, file, fileCapBytes = 50 * MIB }: LogOptions = {}): Log => {
  const ring = new Uint8Array(ringBytes)
  let size = 0
  let ended = false
  let waiters: Array<() => void> = []

  const wake = () => {
    const woken = waiters
    waiters = []
    for (const resolve of woken) resolve()
  }
  /** The oldest offset the ring still holds. */
  const ringStart = () => Math.max(0, size - ringBytes)

  const append = (bytes: Uint8Array) => {
    if (ended) throw new Error('append after end: the log is closed')
    if (!bytes.length) return
    if (file && file.size === size && size < fileCapBytes) file.append(bytes.subarray(0, fileCapBytes - size))
    const tail = bytes.length > ringBytes ? bytes.subarray(bytes.length - ringBytes) : bytes
    let at = (size + bytes.length - tail.length) % ringBytes
    for (let i = 0; i < tail.length;) {
      const n = Math.min(tail.length - i, ringBytes - at)
      ring.set(tail.subarray(i, i + n), at)
      i += n
      at = (at + n) % ringBytes
    }
    size += bytes.length
    wake()
  }

  const fromRing = (offset: number, length: number) => {
    const out = new Uint8Array(length)
    let at = offset % ringBytes
    for (let i = 0; i < length;) {
      const n = Math.min(length - i, ringBytes - at)
      out.set(ring.subarray(at, at + n), i)
      i += n
      at = (at + n) % ringBytes
    }
    return out
  }

  const read = async (asked: number, limit: number): Promise<LogSlice> => {
    const want = Math.max(0, Math.min(asked, size))
    const fileEnd = file ? file.size : 0
    // Kept: [0, fileEnd) in the file and [ringStart, size) in the ring; anything between is gone
    const offset = want < fileEnd || want >= ringStart() ? want : ringStart()
    const length = Math.max(0, Math.min(limit, size - offset, offset < fileEnd ? fileEnd - offset : Infinity))
    const bytes = !length
      ? new Uint8Array(0)
      : offset >= ringStart()
        ? fromRing(offset, length)
        : await file!.read(offset, length)
    const nextOffset = offset + bytes.length
    return { bytes, offset, nextOffset, skipped: offset - want, eof: ended && nextOffset >= size }
  }

  const waitPast = (offset: number, timeoutMs: number, signal?: AbortSignal) =>
    size > offset || ended || timeoutMs <= 0 || signal?.aborted
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', done)
            waiters = waiters.filter((w) => w !== done)
            resolve()
          }
          const timer = setTimeout(done, timeoutMs)
          signal?.addEventListener('abort', done, { once: true })
          waiters.push(done)
        })

  return {
    get size() {
      return size
    },
    get ended() {
      return ended
    },
    append,
    end: () => {
      ended = true
      wake()
    },
    read,
    waitPast,
  }
}

/**
 * A closed log over bytes kept elsewhere (a file left by a job before a restart): every offset reads from `file`.
 *
 * @example
 * const log = live.get(id) ?? storedLog(nodeLogFileReader(`data/logs/${id}.log`))
 */
export const storedLog = (file: LogFile): Log => {
  const read = async (asked: number, limit: number): Promise<LogSlice> => {
    const offset = Math.max(0, Math.min(asked, file.size))
    const bytes = await file.read(offset, Math.max(0, Math.min(limit, file.size - offset)))
    const nextOffset = offset + bytes.length
    return { bytes, offset, nextOffset, skipped: 0, eof: nextOffset >= file.size }
  }
  return {
    get size() {
      return file.size
    },
    ended: true,
    append: () => {
      throw new Error('append to a stored log: it is closed')
    },
    end: () => {},
    read,
    waitPast: async () => {},
  }
}

/**
 * Where `bytes` can be cut without splitting a UTF-8 character: the length of its complete characters.
 *
 * @example
 * utf8Boundary(new TextEncoder().encode('ab€').subarray(0, 4)) // 2: the € is cut, so it waits for the next read
 */
export const utf8Boundary = (bytes: Uint8Array) => {
  // A character is at most 4 bytes: look back over at most 3 for a lead byte whose sequence runs past the end
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!
    if ((byte & 0xc0) === 0x80) continue // a continuation byte: keep looking for its lead
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
    return need > back ? bytes.length - back : bytes.length
  }
  return bytes.length
}
