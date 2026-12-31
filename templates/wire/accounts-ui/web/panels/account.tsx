import { AccountPanel, SignInForm, TermsForm } from '../kit/browser/accounts-block'
import { accounts } from '../lib/accounts'
import { AccountsProvider, SignedIn, SignedOut } from '../lib/use-accounts'

/** Signing in, then the user's account. Move AccountsProvider to web/main.tsx once other screens need it. */
export const AccountsPanel = () => (
  <AccountsProvider client={accounts}>
    <section className="mt-8 border-t border-neutral-200 pt-6" aria-label="Account">
      <SignedOut>
        <SignInForm appName="__title__" />
      </SignedOut>
      <SignedIn terms={<TermsForm />}>
        <AccountPanel />
      </SignedIn>
    </section>
  </AccountsProvider>
)
