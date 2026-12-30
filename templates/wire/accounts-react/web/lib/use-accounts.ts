/** Wrap the app once, in web/main.tsx: `<AccountsProvider client={accounts}>`, with `accounts` from './accounts'. */
export { AccountsProvider, SignedIn, SignedOut, useAccounts, useSignIn, useTerms, useUser } from '../kit/browser/accounts-react'
