/** The app's audit log: every change a route makes, kept a year (`kit add audit --wire`). A feature adds a reason with `describe`. */
import { createAudit } from './kit/audit/index.js'
import type { Db } from './kit/index.js'

export const openAudit = (db: Db) => createAudit(db, { retainDays: 365 })
