import { dbOAuthStore, testDb } from '../../src/index.js'
import { taskStoreContract } from '../a2a-store-contract.js'

taskStoreContract('D1', async () => dbOAuthStore(await testDb()))
