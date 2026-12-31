import { createAccountsClient } from '../kit/browser/accounts-client'

/** Who is signed in to this app, and its `fetch`: calls to the app's own API go through `accounts.fetch`. */
export const accounts = createAccountsClient()
