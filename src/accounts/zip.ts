/** A zip of a few files, stored without compression: enough for a person to open their export anywhere, with no dependency. */

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crcOf = (bytes: Uint8Array) => {
  let c = 0xffffffff
  for (const byte of bytes) c = TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
/** 1 January 1980, the format's first day: the same files always make the same bytes. */
const DATE = 0x21

/** zipOf packs files by name. @example zipOf([{ name: 'account.json', bytes }]) */
export const zipOf = (files: { name: string; bytes: Uint8Array }[]) => {
  const parts: Uint8Array[] = []
  const entries: Uint8Array[] = []
  let at = 0
  for (const { name, bytes } of files) {
    const label = new TextEncoder().encode(name)
    const crc = crcOf(bytes)
    const header = (central: boolean) => {
      const out = new Uint8Array((central ? 46 : 30) + label.length)
      const view = new DataView(out.buffer)
      view.setUint32(0, central ? 0x02014b50 : 0x04034b50, true)
      const from = central ? 6 : 4
      if (central) view.setUint16(4, 20, true)
      view.setUint16(from, 20, true)
      view.setUint16(from + 2, 0x0800, true) // names are UTF-8
      view.setUint16(from + 8, DATE, true)
      view.setUint32(from + 10, crc, true)
      view.setUint32(from + 14, bytes.length, true)
      view.setUint32(from + 18, bytes.length, true)
      view.setUint16(from + 22, label.length, true)
      if (central) view.setUint32(42, at, true)
      out.set(label, central ? 46 : 30)
      return out
    }
    const local = header(false)
    entries.push(header(true))
    parts.push(local, bytes)
    at += local.length + bytes.length
  }
  const size = entries.reduce((sum, entry) => sum + entry.length, 0)
  const end = new Uint8Array(22)
  const view = new DataView(end.buffer)
  view.setUint32(0, 0x06054b50, true)
  view.setUint16(8, files.length, true)
  view.setUint16(10, files.length, true)
  view.setUint32(12, size, true)
  view.setUint32(16, at, true)
  const out = new Uint8Array(at + size + 22)
  let to = 0
  for (const part of [...parts, ...entries, end]) { out.set(part, to); to += part.length }
  return out
}
