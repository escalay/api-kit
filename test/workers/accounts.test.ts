/** Accounts inside workerd, over D1. */
import { testDb } from '../../src/index.js'
import { accountsContract } from '../accounts-contract.js'

accountsContract('D1', testDb)
