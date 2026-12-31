/** Expo accounts with native provider sheets supplied by the app. */
import { AccountsError, createAccountsClient, type AccountsClient, type AccountsClientOptions, type SessionStorage } from './accounts-client.js'

/** Pass configured native modules to keep them out of the web bundle. @example { url, storage: SecureStore, apple: AppleAuthentication, google: GoogleSignin } */
export type ExpoAccountsOptions = AccountsClientOptions & {
  url: string
  storage: SessionStorage
  apple?: {
    AppleAuthenticationScope?: { EMAIL: number }
    signInAsync(options?: { requestedScopes?: number[] }): Promise<{ identityToken: string | null }>
  }
  google?: {
    signIn(): Promise<{ type: 'cancelled' } | { type: 'success'; data: { idToken: string | null } }>
  }
}

/**
 * Opens a native provider sheet from useSignIn and persists the app session in SecureStore.
 * @example const client = createExpoAccountsClient({ url, storage: SecureStore, google: GoogleSignin })
 */
export const createExpoAccountsClient = ({ apple, google, ...options }: ExpoAccountsOptions): AccountsClient => {
  const client = createAccountsClient(options)
  const cancelled = () => new AccountsError('cancelled', 'Sign-in cancelled.')
  return {
    ...client,
    signInWith: async (provider, input) => {
      if (input?.idToken) return client.signInWith(provider, input)
      let idToken: string | null
      try {
        if (provider === 'apple' && apple) {
          const scope = apple.AppleAuthenticationScope
          idToken = (await apple.signInAsync(scope ? { requestedScopes: [scope.EMAIL] } : undefined)).identityToken
        } else if (provider === 'google' && google) {
          const result = await google.signIn()
          if (result.type === 'cancelled') throw cancelled()
          idToken = result.data.idToken
        } else throw new AccountsError('unavailable', 'This sign-in method is unavailable. Use an email code.')
      } catch (error) {
        if (error instanceof AccountsError) throw error
        if (error && typeof error === 'object' && 'code' in error && ['ERR_REQUEST_CANCELED', 'SIGN_IN_CANCELLED'].includes(String(error.code))) throw cancelled()
        throw new AccountsError('provider', 'Sign-in failed. Try again or use an email code.')
      }
      if (!idToken) throw new AccountsError('provider', 'The provider did not return an identity token.')
      return client.signInWith(provider, { idToken })
    },
  }
}
