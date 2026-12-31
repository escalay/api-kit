import { useEffect, useState } from 'react'
import { AccountPanel, SignInForm, TermsForm, UsersPanel, WorkspacePanel } from '../kit/browser/accounts-block'
import { accounts } from '../lib/accounts'
import { AccountsProvider, SignedIn, SignedOut } from '../lib/use-accounts'

/** Signing in, then the user's account. Move AccountsProvider to web/main.tsx once other screens need it. */
export const AccountsPanel = () => {
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof accounts.options>>>()
  const [operator, setOperator] = useState(false)
  useEffect(() => {
    let active = true
    void accounts
      .options()
      .then((value) => {
        if (active) setSettings(value)
      })
      .catch(() => undefined)
    void fetch('/api/user-stats')
      .then((answer) => {
        if (active) setOperator(answer.ok && Boolean(answer.headers.get('content-type')?.includes('json')))
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])
  return (
    <AccountsProvider client={accounts}>
      <section className="mt-8 border-t border-neutral-200 pt-6" aria-label="Account">
        {operator ? (
          <UsersPanel />
        ) : (
          <>
            <SignedOut>
              <SignInForm appName="__title__" providers={settings?.providers} />
            </SignedOut>
            <SignedIn terms={<TermsForm />}>
              {settings?.shared && <WorkspacePanel />}
              <AccountPanel />
            </SignedIn>
          </>
        )}
      </section>
    </AccountsProvider>
  )
}
