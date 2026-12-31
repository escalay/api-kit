/**
 * What the app holds about a user, in one list each feature adds to: an export reads it, deleting an account empties it,
 * so nothing is in one and missing from the other.
 */
import { and, count, eq, ne, or, type SQL } from 'drizzle-orm'
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core'
import type { Audit } from '../audit/index.js'
import type { Db } from '../db/index.js'
import type { AccountMail } from './mail.js'
import { exportMail } from './mail.js'
import { personalWorkspaceOf, type AccountsRepo } from './repo.js'
import type { UserExportRow } from './schema.js'
import { zipOf } from './zip.js'

/**
 * A table with something of a user's in it. Its rows belong to a `workspace`; `author` is who wrote each. Rows of a
 * personal workspace go with its user; in a shared one the work stays and its author becomes `deleted`.
 *
 * @example
 * personalData: [{ name: 'notes', about: 'Notes you wrote', table: notes, workspace: notes.workspaceId, author: notes.createdBy, omit: ['searchText'] }]
 */
export type PersonalData = {
  /** The file it becomes in an export: `notes` → `notes.json`. */
  name: string
  /** What it is, for the person reading the export and the app's privacy page. */
  about: string
  table: SQLiteTable
  workspace: SQLiteColumn
  author?: SQLiteColumn
  /** Columns that are the app's own workings, left out of the export. */
  omit?: string[]
  /** A row's own file (a picture): put in the export beside the rows. */
  file?: (row: Record<string, unknown>) => Promise<{ name: string; bytes: Uint8Array } | null>
  /** Removes the files of rows about to go. Called before they do; a throw stops the deletion, to be tried again. */
  removeFiles?: (rows: Record<string, unknown>[]) => Promise<void>
}

/** Where export files are kept: the object-store part's shape. */
export type FileStore = { put: (key: string, value: Uint8Array, contentType: string) => Promise<void>; get: (key: string, maxBytes: number) => Promise<Uint8Array | null>; remove: (key: string) => Promise<void> }

const KEEP_DAYS = 7
/** An export in the database is read whole into memory: past this, give accounts a file store. */
const MAX_BYTES = 64 * 1024 * 1024
/** Base64 of this many bytes stays under D1's 2 MB a row. */
const PART = 1024 * 1024
const DELETED = 'deleted'

const base64 = (bytes: Uint8Array) => {
  let text = ''
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(text)
}
const json = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`)
/** The name a column has on a row, which is not its name in SQL. */
const propertyOf = (table: SQLiteTable, column: SQLiteColumn) => Object.entries(table).find(([, value]) => value === column)![0]

export const createPrivacy = ({ db, repo, name, origin, personalData, files, sendMail, audit }: { audit?: Audit; db: Db; repo: AccountsRepo; name: string; origin: string; personalData: () => PersonalData[]; files?: FileStore; sendMail: (mail: AccountMail) => Promise<void> }) => {
  const rowsOf = (data: PersonalData, where: SQL | undefined) => db.select().from(data.table).where(where) as Promise<Record<string, unknown>[]>
  const keyOf = (id: string) => `account-exports/${id}.zip`

  /** Everything held about a user, as files. */
  const collect = async (userId: string) => {
    const user = await repo.user(userId)
    if (!user) return null
    const personal = personalWorkspaceOf(userId)
    const [logins, sessions, memberships, apps, keys, consents] = await Promise.all([repo.logins(userId), repo.sessions(userId), repo.workspacesOf(userId), repo.apps(userId), repo.keys(userId), repo.consents(userId)])
    const out: { name: string; bytes: Uint8Array }[] = [{ name: 'account.json', bytes: json({
      profile: { id: user.id, email: user.email, name: user.name, image: user.image, joinedAt: user.createdAt, suspendedAt: user.suspendedAt, suspendedReason: user.suspendedReason },
      logins, sessions,
      workspaces: memberships.map(({ workspace, role }) => ({ id: workspace.id, name: workspace.name, personal: workspace.personal, role })),
      connectedApps: apps.map(({ app, workspace }) => ({ name: app.name, workspace, scopes: app.scopes, connectedAt: app.createdAt, lastUsedAt: app.lastUsedAt })),
      keys: keys.map(({ key, workspace }) => ({ name: key.name, workspace, scopes: key.scopes, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt })),
      consents: consents.map(({ kind, granted, version, at }) => ({ kind, granted, version, at })),
    }) }]
    const contents = [`account.json: your profile, logins, devices, workspaces, connected apps, keys and consents`]
    for (const data of personalData()) {
      const rows = await rowsOf(data, data.author ? or(eq(data.workspace, personal), eq(data.author, userId)) : eq(data.workspace, personal))
      out.push({ name: `${data.name}.json`, bytes: json(rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !data.omit?.includes(column))))) })
      contents.push(`${data.name}.json: ${data.about} (${rows.length})`)
      for (const row of data.file ? rows : []) {
        const file = await data.file!(row)
        // The name is the app's data: kept inside its folder
        if (file) out.push({ name: `${data.name}/${file.name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '_')}`, bytes: file.bytes })
      }
    }
    return [{ name: 'README.txt', bytes: new TextEncoder().encode(`What ${name} holds about ${user.email}, on ${new Date().toISOString().slice(0, 10)}.\n\n${contents.join('\n')}\n`) }, ...out]
  }

  const removeFile = async (row: Pick<UserExportRow, 'id'>) => { if (files) await files.remove(keyOf(row.id)) }

  /** Makes one waiting export, if there is any; whether it did. */
  const buildNext = async () => {
    const row = await repo.claimExport()
    if (!row) return false
    try {
      const parts = await collect(row.userId)
      if (!parts) return true
      const zip = zipOf(parts)
      if (files) await files.put(keyOf(row.id), zip, 'application/zip')
      else {
        if (zip.length > MAX_BYTES) throw new Error(`the export is ${zip.length} bytes: give accounts a file store (\`files\`)`)
        // A run that died part way left parts behind
        await repo.removeExportParts(row.id)
        for (let at = 0, part = 0; at < zip.length; at += PART, part++) await repo.addExportPart(row.id, part, base64(zip.subarray(at, at + PART)))
      }
      const at = new Date()
      const finished = await repo.finishExport(row, { state: 'ready', notifyAfter: new Date(0).toISOString(), readyAt: at.toISOString(), expiresAt: new Date(at.getTime() + KEEP_DAYS * 86_400_000).toISOString(), bytes: zip.length })
      // Deleted while it was made: the row went with them, so its file must too
      if (!(await repo.export(row.id))) { await removeFile(row); return true }
      if (finished) await audit?.record({ action: 'export.ready', subject: { type: 'user', id: row.userId } })
    } catch (error) {
      console.error(`export ${row.id} failed: ${error instanceof Error ? error.message : String(error)}`)
      await repo.finishExport(row, { state: 'failed' })
    }
    return true
  }

  /** Retry delivery independently of archive creation, with a lease in case a worker stops. */
  const notifyReady = async () => {
    for (const row of await repo.pendingMail()) {
      const lease = new Date(Date.now() + 15 * 60_000).toISOString()
      if (!(await repo.moveMail(row.id, row.notifyAfter!, lease))) continue
      const user = await repo.user(row.userId)
      if (!user) continue
      try {
        await sendMail(exportMail(name, user.email, `${origin}/account-exports/${row.id}`))
      } catch {
        await repo.moveMail(row.id, lease, new Date(0).toISOString())
        console.error(`Export notification ${row.id} will retry on the next maintenance pass`)
        continue
      }
      await repo.moveMail(row.id, lease, null)
    }
  }

  const readExport = async (row: UserExportRow) => {
    if (row.state !== 'ready' || !row.expiresAt || row.expiresAt <= new Date().toISOString()) return null
    if (files) return files.get(keyOf(row.id), 2 * 1024 * 1024 * 1024 - 1)
    const parts = await repo.exportParts(row.id)
    const chunks = parts.map(({ data }) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0)))
    const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
    let at = 0
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length }
    return out
  }

  /** Removes everything the app keeps in a workspace. Running it again finishes what a failure left. */
  const eraseWorkspace = async (workspaceId: string) => {
    for (const data of personalData()) {
      const where = eq(data.workspace, workspaceId)
      if (data.removeFiles) await data.removeFiles(await rowsOf(data, where))
      await db.delete(data.table).where(where)
    }
    await repo.removeWorkspace(workspaceId)
  }

  /** Takes a user's name off what they wrote in workspaces that stay. */
  const unsign = async (userId: string) => {
    for (const data of personalData()) if (data.author) await db.update(data.table).set({ [propertyOf(data.table, data.author)]: DELETED } as never).where(eq(data.author, userId))
  }

  /** How many rows deleting a user would remove, and how many would stay without their name. */
  const countOf = async (userId: string) => {
    const personal = personalWorkspaceOf(userId)
    const n = async (data: PersonalData, where: SQL | undefined) => Number((await db.select({ n: count() }).from(data.table).where(where))[0]!.n)
    return Promise.all(personalData().map(async (data) => ({ name: data.name, removed: await n(data, eq(data.workspace, personal)), unsigned: data.author ? await n(data, and(eq(data.author, userId), ne(data.workspace, personal))) : 0 })))
  }

  const dropExpired = async () => {
    for (const row of await repo.expiredExports()) { await removeFile(row); await repo.removeExport(row.id) }
  }

  return { buildNext, notifyReady, readExport, removeFile, eraseWorkspace, unsign, countOf, dropExpired, tables: () => personalData().map((data) => getTableConfig(data.table).name) }
}

export type Privacy = ReturnType<typeof createPrivacy>
