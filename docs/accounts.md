# Customer accounts

An account belongs to a customer of your app. A workspace owns the rows they create. Connecting a CLI or MCP client gives it access to one workspace under that customer's identity.

## What customers can do

| Job | Entry point | Parts involved |
|---|---|---|
| Sign up or return | Open `/sign-in`, enter an email code or choose an enabled provider | `accounts` uses Better Auth for sign-in and sessions |
| Pick up work on a phone | Sign in with a native sheet or an email code and reopen the app | `accounts-expo`, `accounts-react` and the app's SecureStore |
| Work with a team | Create a workspace, invite a colleague, change roles or hand over ownership | `accounts` in shared mode, `WorkspacePanel` |
| Let an assistant work on one workspace | Connect to `/mcp`, sign in, review the workspace and access, then call `whoami` | `oauth`, `accounts`, `mcp` and the same feature routes used over HTTP |
| Work from a terminal | Run `studio auth login https://studio.example` or add `--device`. Check `studio account view` | Generated CLI, OAuth, MCP |
| Run a recurring script | Create a personal key on the account screen. Choose a workspace, scopes and expiry. Store the key when shown | `accounts` issues personal keys. The separate `keys` part manages deployment keys |
| Stop access | Sign out a device, disconnect an app or revoke a personal key | Sessions, grants and keys are separate. Check all three when offboarding |
| Get a copy or leave | Request a ZIP, review deletion, transfer or explicitly delete owned shared workspaces, then confirm | `personalData`, scheduled maintenance and `audit` |

## What operators can do

| Job | How it works |
|---|---|
| Run the service | Wire `people` and `setup` for the owner's passkey. Customer sign-up never assigns an operator role |
| Investigate a support request | Use `list_users`, `get_user` and `list_audit`. Opening a customer's details records `user.viewed` |
| Handle abuse | Suspend a user with a reason. After 20 suspensions or deletions in an hour by keys and agents, later requests wait for a signed-in operator. Inspect `list_user_requests` before acting again |
| Pause new accounts | Turn off `sign-up` with `switch_feature`. Turning it on respects the deployment's `SIGN_UP` policy |
| Start with a few people | Set `SIGN_UP=invite` and list their addresses in `SIGN_UP_EMAILS`. They can invite others to shared workspaces |
| Share a single item | Use `sharing` when a guest needs one resource. Workspace membership is a separate decision |
| Publish activity | With `events` wired, audit changes emit an action and audit reference to a private feed. Define the audience and payload explicitly before sending webhooks |

## Start a new app

Use the release containing accounts. The 1.50.1 CLI predates these parts.

```sh
npm create escalay@latest studio -- --preset app
cd studio
pnpm exec kit add accounts-ui --wire --install
pnpm exec kit feature recipes --per-workspace --fields "title:string body:text?"
pnpm exec kit env --write
pnpm format
pnpm migrations
pnpm gate
pnpm dev
```

Open `/sign-in`. A local server prints the code. Visit `/app/` for the account screen and `/docs` for Scalar.
For an API-only starter, wire `accounts` instead. Set `workspaces` in `src/accounts.ts` to `shared` for invitations.
The starter's original notes stay under their original access rules.

## Bring an existing app forward

1. Make a branch. Pin the target kit version. Check `pnpm exec kit doctor --json`, `pnpm exec kit upgrading` and `pnpm exec kit diff --patch` before taking the [update](upgrading.md).
2. Wire accounts. If the CLI reports a conflict, review the printed edits. Preserve custom auth, scheduled work, migrations and app-owned SDK methods. Rebuild the guide and SDK if present.
3. Inventory the rows and files owned by each customer. Map each old owner to one workspace. On a disposable copy, add nullable workspace and author columns, backfill, compare counts and stop on unmapped rows. Enforce required columns only after that check. The generator creates new features and leaves existing data where it is.
4. Scope every query, including lookups by ID. Register each table in `personalData`, including file export and removal callbacks. Declare customer paths and test two customers with distinct data.
5. Test the migration and a restore before switching over. Reapply deletions made since the backup before reopening access. Review schedules, then run `pnpm gate`. Keep a tested rollback path for the app and its database.

## How an agent connects

1. Point an HTTP MCP client at the deployment's `/mcp`. The client discovers the issuer through the protected resource metadata. An installed product skill supplies instructions only.
2. The customer signs in on the app's origin and approves the client for one workspace. Access starts read-only. Changes require explicit approval. The agent never needs the customer's email code, passkey or browser cookie.
3. The kit exchanges the authorization code using PKCE. The OAuth server binds the grant to the selected resource. The API resolves the customer and membership again on each request. Selecting `?tools=core,admin` changes the listing only.
4. Use a separate named CLI profile for each workspace. Run `studio auth login https://studio.example --profile studio`, then `studio auth switch studio`. Check `studio account view` before writing. Run `studio auth logout` to disconnect.

## An Expo development build

Install the `accounts-expo` part in the native project. Use the same HTTPS origin as the browser.
Keep the web client ID for Google in public configuration. The server alone holds the provider secrets.

```sh
pnpm exec kit add accounts-expo --dir src/kit
npx expo install expo-secure-store expo-apple-authentication @react-native-google-signin/google-signin
```

Configure the Apple entitlement and the Google native project settings before building. This minimal screen
uses the native modules directly. Omit a provider and its button on platforms where you do not offer it.

```tsx
import * as Apple from 'expo-apple-authentication'
import * as SecureStore from 'expo-secure-store'
import { GoogleSignin } from '@react-native-google-signin/google-signin'
import { Button, Platform, Text, View } from 'react-native'
import { createExpoAccountsClient } from './src/kit/browser/accounts-expo'
import { AccountsProvider, useSignIn, useUser } from './src/kit/browser/accounts-react'

GoogleSignin.configure({ webClientId: process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID })
const client = createExpoAccountsClient({
  url: process.env.EXPO_PUBLIC_ORIGIN!,
  storage: SecureStore,
  apple: Apple,
  google: GoogleSignin,
})

function Account() {
  const { status, user, signOut, reload } = useUser()
  const { signInWith, busy, error } = useSignIn()
  if (status === 'loading') return <Text>Checking your account…</Text>
  if (status === 'offline') return <Button title="Try again" onPress={() => void reload()} />
  if (status === 'terms') return <Text>Review the terms in the app before continuing.</Text>
  if (user) return <View><Text>{user.email}</Text><Button title="Sign out" onPress={() => void signOut()} /></View>
  return (
    <View>
      {Platform.OS === 'ios' && <Apple.AppleAuthenticationButton
        buttonType={Apple.AppleAuthenticationButtonType.SIGN_IN}
        buttonStyle={Apple.AppleAuthenticationButtonStyle.BLACK}
        style={{ height: 48, width: 240 }}
        onPress={() => { if (!busy) void signInWith('apple') }}
      />}
      <Button title="Continue with Google" disabled={busy} onPress={() => void signInWith('google')} />
      {error && error.reason !== 'cancelled' && <Text>{error.message}</Text>}
    </View>
  )
}

export default function App() {
  return <AccountsProvider client={client}><Account /></AccountsProvider>
}
```

Add your own terms screen with `useTerms`, an email fallback with `useSignIn` and an account screen with
`useExport` and `useDeleteAccount`. Keep the confirmation separate from the preview.

## Deployment acceptance

- Set one HTTPS origin, stable independent session and OAuth signing material, and the trusted address source for the runtime. Keep mail and provider credentials on the server. Configure `MAIL_FROM`, `MAIL_KEY` and optionally a Resend-compatible `MAIL_URL`. Verify delivery to an outside inbox.
- Register each enabled web provider's callback at `/auth/callback/apple` or `/auth/callback/google`. Check sign-up policy, cancellation, reauthentication, account linking and provider revocation on a test account. Connect external cleanup through `onDelete`. Make retries safe.
- In Scalar, verify the displayed origin and `/docs` redirect. Check both personal Bearer access and OAuth. Create a record over REST, read it over MCP and revoke the connection. Confirm the next request requires sign-in.
- Run `accountsWork(app)` every five minutes. Alert on failed exports, delayed mail, pending deletions and lost audit entries. Check the contents of an actual download. Confirm a second request cannot start a second active export.
- Check the [browser and Expo setup](../src/browser/README.md) with a long address, empty lists and two users. On both mobile platforms, test cancellation, restart, workspace selection, export, sign-out and deletion in a development build.

## Authentication boundaries

Keep Better Auth responsible for human sessions and the kit's OAuth server responsible for delegated clients. The [Better Auth MCP plugin](https://better-auth.com/docs/plugins/mcp) also implements an authorization server. Installing it beside the kit would introduce a second client registry and token lifecycle.

Follow [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) for discovery, resource binding and scope requests. Prefer client metadata documents for compatible clients. Enable metadata resolution only with a reviewed fetch policy. Keep dynamic registration for clients that need it.

Review [Better Auth session management](https://better-auth.com/docs/concepts/session-management), [rate limits](https://better-auth.com/docs/concepts/rate-limit) and [origin checks](https://better-auth.com/docs/reference/security) when changing providers, proxies or hostnames. For 1.51.0, use one issuer and customer-delegated access. Existing approvals keep their scopes.

## Optional Agent Auth plan

Evaluate [Agent Auth](https://better-auth.com/docs/plugins/agent-auth) in a separate opt-in part after 1.51.0.
The existing agent claim flow is a distinct protocol. Keep existing clients working without new tables or scopes.

1. Map each capability to a real operation, workspace and approving person. Start with read-only operations.
2. Require an explicit decision before a write. Show what changes, who requested it and when approval expires.
   Leave autonomous access disabled until its ownership, cost limits and revocation rules are agreed.
3. Exercise discovery, approval, denial, expiry and revocation through an independent client. Test a service restart
   between approval and execution and verify one outcome per operation in the audit history.
4. Rehearse database and configuration rollback with the optional part disabled. Confirm the original browser,
   device, MCP, personal key and Scalar workflows still pass before offering the part to other apps.
