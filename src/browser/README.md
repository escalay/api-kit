# browser

The browser side, for the app's frontend (not the API): typed clients for the search, board, feature-switch and owner's sharing routes, headless React hooks over them, and optional shadcn blocks; logic only, each app draws its own UI.

## Use it when

- A browser app (React, or none) calls a server part's routes: `vector-search`, `boards`, `switches` or `sharing`
  (the owner's side: invites and members).
- The app wants the state handled (debounce, cancel, refresh on focus, a 403 `feature_disabled` heard once) and its own
  markup.

## Don't use it when

- On the server: these go into the frontend, and are not the front door (`web`), which serves the frontend's files.
- The app wants another look than the blocks give: use the clients and hooks alone, the blocks are a suggestion.

## Add it

| Part | Files | What |
|---|---|---|
| `search-client` | `search-client.ts` | `createSearchClient`, `createSearchController` (debounce, cancel, picture paste and drop), `pictureFrom` (the first picture in a paste or drop) and `listenForPictures` (both, on any target) |
| `search-react` | `search-react.ts` | `useVectorSearch`, `usePictureInput`, `useSimilar` |
| `vector-search-ui` | `vector-search-block.tsx` | an optional search block (shadcn `button` + `input`) |
| `boards-client` | `boards-client.ts` + `../boards/refs.ts` | `createBoardsClient`: list, create, save, unsave, suggestions; `BoardsError` carries the problem; `boardRef`, `parseBoardRef`, `BOARD_REF` |
| `boards-react` | `boards-react.ts` | `useBoards`, `useItemBoards` |
| `switches-client` | `switches-client.ts` | `createFeaturesClient`: the features for the person signed in (`isOn`, refresh on focus, `switch` with `dryRun`, `onDisabled` and `watchFetch` for every 403 `feature_disabled`); `FeaturesError` carries the problem; `isFeatureDisabled`, `whyOff` |
| `switches-react` | `switches-react.tsx` | `FeaturesProvider`, `useFeature`, `<Feature>`, `useFeatures`, `useSwitchFeature`, `useFeatureDisabled`, `featureHooks<Key>()` |
| `switches-ui` | `switches-block.tsx` | `FeatureSwitches` (the owner's panel) and `FeatureDisabledNotice` (shadcn `button` + `switch`) |
| `sharing-client` | `sharing-client.ts` | `createSharingClient`: a space's sharing, invites (make, list a page at a time, read, revoke), members (list a page at a time, read, invite again, remove); `SharingError` carries the problem, `ShownOnceError` is a retried invite's 409 `shown_once` |
| `sharing-react` | `sharing-react.ts` | `useSharing`: one space as its owner sees it, more by cursor, each change then a reload |
| `sharing-ui` | `sharing-block.tsx` | `SharePanel`, `InvitesOut`, `Members` (shadcn `button` + `input` + `switch`); `OwnerSharing`, the hook's answer they share |

| `accounts-client` | `accounts-client.ts` | `createAccountsClient`: signing in and out, the account, workspaces, members, the admin's users, and `fetch` for the app's own API, in a browser or on a phone; `AccountsError` has a `reason` and a `message` |
| `accounts-react` | `accounts-react.tsx` | `AccountsProvider`, `SignedIn`, `SignedOut` and the hooks below, for React and Expo |
| `accounts-expo` | `accounts-expo.ts` | `createExpoAccountsClient` and `ExpoAccountsOptions` use the configured native provider modules |
| `accounts-ui` | `accounts-block.tsx` | `SignInForm`, `TermsForm`, `AccountPanel`, `WorkspacePanel`, `UsersPanel` (shadcn `button` + `input`) |

```bash
npx @escalay/kit add search-client search-react vector-search-ui --dir apps/web/src/kit
npx @escalay/kit add boards-client boards-react --dir apps/web/src/kit
npx @escalay/kit add switches-client switches-react switches-ui --dir apps/web/src/kit
npx @escalay/kit add sharing-client sharing-react sharing-ui --dir apps/web/src/kit
npx @escalay/kit add accounts-client accounts-react accounts-ui --dir apps/web/src/kit
npx @escalay/kit add accounts-expo --dir apps/mobile/src/kit
# into the frontend, tracked by the API's kit.json
npx @escalay/kit add boards-react --dir apps/api/src/kit --web-dir ../../web/src/kit
# or one part with the shadcn CLI, into src/kit
npx shadcn add escalay/api-kit/boards-react
```

Each part brings the one under it (`search-react` brings `search-client`). The React layers need `react` (a peer);
the blocks need the app's shadcn components. No server part is needed in the frontend.

## Wire it

In a new `--preset app`, `switches-client` and `switches-react` already connect the page to the server.
Run any of these commands with `pnpm exec` before `kit`. Replace `notes` with a top-level feature from `kit feature`.

| What the app needs | Command |
|---|---|
| Search by words | `kit add search-client search-react vector-search-ui --wire --items notes` |
| Feature controls | `kit add switches-ui --wire` |
| Invitations and members | `kit add sharing-client sharing-react sharing-ui --wire --spaces notes` |
| Users: signing in and their account | `kit add accounts-client accounts-react accounts-ui --wire` |
| Native sign-in | `kit add accounts-expo --wire` |
| Save items to boards | `kit add boards-client boards-react --wire --items notes` |

Name just the highest layer you want. The CLI wires the matching server routes and browser dependencies.
Clients and hooks in `web/lib/` work with your own screens. UI blocks add panels under `web/panels/` and mount
them on the home page. The starter provides the `@/` alias for `web/`. Wiring adds missing button, input,
switch and `cn` files and keeps existing components.

Run `pnpm migrations`, then `pnpm gate`. Open `/app/` with the app's sign-in. Sharing also needs the server
settings listed by the CLI. Choose a recent space you can see or enter its ID to manage invitations. Search uses the local
text index. The boards hooks take an item ID and build its reference for you.

For a separate frontend or a custom layout, omit `--wire` and pass your own client to each hook.

```ts
const boards = createBoardsClient<RecipeCard>()
const saved = (await boards.list()).find((b) => b.name === 'Saved') ?? (await boards.create('Saved'))
await boards.save(saved.id, boardRef('recipe', slug), 'the sun')
```

Feature switches in a React app, typed by the API's catalog (`src/features/catalog.ts`):

```tsx
export type FeatureKey = keyof typeof CATALOG
export const features = createFeaturesClient<FeatureKey>()
export const { useFeature, Feature, useSwitchFeature } = featureHooks<FeatureKey>()
const api = features.watchFetch(fetch)                       // the app's calls: a 403 feature_disabled refreshes the list

<FeaturesProvider client={features}>
  <Feature name="digest" off={<FeatureDisabledNotice name="digest" action={<UpgradeButton />} />}><Digest /></Feature>
  <FeatureSwitches canSwitch={me.role === 'owner'} />         // Settings
</FeaturesProvider>
useFeatureDisabled((problem) => toast.error(problem.detail)) // one alert for every switched-off call
```

The owner's sharing of one space (the routes `registerSharing` serves; no asking to join, nor an invite's link):

```tsx
const sharing = useMemo(() => createSharingClient({ path: '/api/shelves' }), [])
const { status, invites, members, moreInvites, loadMoreInvites, createInvite, revokeInvite, inviteAgain, removeMember } = useSharing(sharing, 'soups')
const invite = await createInvite({ label: 'Sam', scope: 'read', lifetime: '30d' }, { idempotencyKey: crypto.randomUUID() })
setShown(invite.message)                                     // the address and code: shown once, never kept by the hook

<SharePanel client={sharing} space="soups" limit={20} />          // or all of it, drawn: the block
```

Search with the block:

```tsx
const search = createSearchClient<RecipeCard>({ path: '/api/search', similarPath: '/api/recipes/{slug}/similar' })
<VectorSearch client={search} getKey={(recipe) => recipe.slug} renderResult={(result) => <RecipeCard recipe={result.item} />} />
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `createSearchClient({ path })` | string | required | vector-search's `path` |
| `createSearchClient({ similarPath })` | string | none | its `similarPath`, for `similar` |
| `createSearchClient({ headers, fetchImpl })` | object, `fetch` | none, `fetch` | extra headers, and the fetch (tests) |
| `createSearchController(client, { debounceMs })` | number | 250 | the wait after typing before a search |
| `createSearchController(client, { minLength })` | number | 2 | fewer characters search nothing |
| `createSearchController(client, { limit, by, filters })` | | the route's, `both`, none | each search's size, a fixed space, the first filters |
| `usePictureInput({ paste })` | `'window'` \| `'scope'` \| false | `'window'` | where a pasted picture is heard |
| `useSimilar(client, id, { by, limit, filters })` | | `look` | likeness for one id |
| `createBoardsClient({ path, headers, fetchImpl })` | string | `/api/boards` | where the board routes live |
| `createSharingClient({ path, headers, fetchImpl })` | string | `/api/spaces` | the sharing part's `path` |
| `createInvite(…, { idempotencyKey })`, `inviteAgain(…, { idempotencyKey })` | string | none | sent as Idempotency-Key: a retry is a `ShownOnceError`, never a second invite |
| `useSharing(client, space, { limit })` | number | the route's (50) | each page's size; without `space` it stays `idle` |
| `SharePanel` `client`, `space`, `limit` | | required, required, the route's | the sharing client, the space (none: nothing shown), each list's page |
| `InvitesOut`, `Members` `sharing`, `onShown` | | required | `useSharing`'s answer, and where a new invite goes to be shown once |
| `createFeaturesClient({ path })` | string | `/api/features` | where the switch routes live |
| `createFeaturesClient({ fetch })` | `fetch` | the window's | the fetch that carries the page's own sign-in |
| `createFeaturesClient({ refreshOnFocus })` | boolean | true | refresh when the page comes back into view |
| `FeatureSwitches` `canSwitch` | boolean | false | switches the owner can use; read-only for members |
| `FeatureSwitches` `groups`, `keys`, `iconOf`, `describe` | | every feature, one card | features in titled cards (nesting what needs another), or one plain card of `keys`; each feature's icon tile; its own line |
| `FeatureDisabledNotice` `name`, `action` | string, node | required, none | the feature, and the app's own action (an upgrade button) |
| `VectorSearch` `client`, `renderResult`, `getKey` | | required | the search client, the app's card for a result, a result's key |
| `VectorSearch` `placeholder`, `limit` | string, number | `'Describe it, or paste a picture'`, the route's | the field's text, the results' size |
| `VectorSearch` `textOnly` | boolean | false | search by meaning, hide picture and comparison controls, ignore picture pastes and drops |

## Exports

The parts above, by file. `FeatureSwitches` shows everyone's switch per feature, confirming what else stops; paid
features carry their plan as a badge and a card opens with where to get them; a status line shows only when the
switch can't say it, such as who switched it off; a quiet line shows when a person or key has its own switch.
`FeatureDisabledNotice` says "This feature is disabled.", why, and the app's own action. `useSharing` answers
`status` (`idle`, `loading`, `ready`, `error`), `error`, `sharing`, `invites`, `members`, `moreInvites` and
`moreMembers`, `loadMoreInvites` and `loadMoreMembers`, `reload`, and the four changes; `createInvite` and
`inviteAgain` answer the new invite with its code. Only the newest reload's answer applies, and a page asked for
before a reload that started since is dropped, so an older answer landing last never shows a revoked invite as open. `SharePanel` is one space's whole panel: the invite form, a new
invite's message shown once (gone on Done, or at another space), `InvitesOut` and `Members`. The form offers what the
owner page offers: read for 30 days, with Allow changes and Until revoked, not 30 days, to switch on (7 days only
through the hook). Only an open invite has Revoke; each member has Invite again and Remove, which asks first. A
member's app name and return are its own claim, shown as text.

The generated panel reads `accounts.options()` to show enabled providers and shared workspaces. An operator sees `UsersPanel`.
The accounts hooks answer what a screen shows and the changes it makes: `useSignIn` (`step`, `busy`, `error`, `resendIn`),
`useUser`, `useTerms`, `useAccounts` (the client, for its `fetch`), `useWorkspaces`, `useMembers`, `useSessions`,
`useConnectedApps`, `useApiKeys`, `useConsents`, `useExport`, `useDeleteAccount`, and for whoever runs the app
`useAdminUsers`, `useUserRequests` and `useAudit`. A list reloads after a change made through it; a change throws
`AccountsError`. On a phone the session is a token in the `storage` given (Expo's SecureStore fits as it is):

```tsx
import { createExpoAccountsClient } from './kit/browser/accounts-expo'
import * as SecureStore from 'expo-secure-store'
import * as AppleAuthentication from 'expo-apple-authentication'
import { GoogleSignin } from '@react-native-google-signin/google-signin'

const accounts = createExpoAccountsClient({ url: 'https://notes.example', storage: SecureStore, apple: AppleAuthentication, google: GoogleSignin })
```

## Flows

A search controller's `status`:

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> loading: setWords (minLength or more, after debounceMs), setPicture, similarTo
  loading --> loading: a new input, setBy or setFilters aborts the search in flight
  loading --> done: results, or closest when nothing stands out
  loading --> error: a SearchError with the API's detail, or network
  error --> loading: retry
  done --> loading: a new input
  done --> idle: clear, or words under minLength
  error --> idle: clear
```

The features list in the browser:

```mermaid
sequenceDiagram
  participant Page
  participant Client as createFeaturesClient
  participant API as /api/features
  Page->>Client: refresh, and on focus
  Client->>API: GET (the page's own sign-in)
  API-->>Client: every feature for this person
  Client-->>Page: subscribe: useFeature is off until ready, then the list
  Page->>API: the app's own calls, through watchFetch
  API-->>Page: 403 feature_disabled
  Client->>Client: onDisabled listeners, then refresh the list
```

## Rules

- The clients use the page's own sign-in (same-origin cookies); a failure is a typed error with the API's `detail`.
- `useFeatures().canSwitch` stays false until a successful refresh confirms the caller can make changes.
  The generated panel becomes read-only on a failed refresh or with an older server.
- Typechecked with bundler resolution (`tsconfig.web.json`).
- `useFeature` says `on: false` until the list arrived (`ready`), so a switchable screen never flashes in and out.
- `createBoardsClient` collects every page for `list` and `get`, following only the cursor on the original route.
  A repeated cursor stops the read with `BoardsError`.
- Build and read board refs with `boardRef` / `parseBoardRef` (copied with `boards-client`).
- An invite's code is in the answer that made it and nowhere else: the hook keeps it in no state, a list never
  carries it, and a retry with the same Idempotency-Key is a `ShownOnceError` saying which invite was made.
- `SharePanel` keeps a code in no storage. Its form keeps an invite's Idempotency-Key until an answer comes: a retry
  after a lost answer is the same invite, said to be shown already, never a second. Invite again sends a fresh key.
- A list follows only the cursor of its `next` link, on the client's own path and headers, never a host an answer
  names. `useSharing` drops an answer for a space it has left.
- In a browser the session is a cookie no script can read: the client never holds a token there, and keeps only which
  workspace the device is in. Put `useUser().workspace.id` in the key of anything cached.
- `UsersPanel` and the admin's hooks need the owner's own session (the `people` part's passkey) or an admin key, never a
  user's: put them on a page of the owner's, outside `SignedIn`. One browser can hold both sessions.
- Standard: `docs/STANDARD.md` §16, §17, §21, §23, §27

## Failure modes

| The caller sees | Why |
|---|---|
| a search state with `status: 'error'` and the API's `detail` | the route answered a problem (no key 503, spend cap 429, a bad picture 400) |
| `BoardsError` with the problem | a board route answered an error (a missing board, a bad ref) |
| `SharingError` 404 `not_found` | no such space, or the caller may not share it (the same answer for both) |
| `SharingError` 409 `conflict` | revoking a used invite (remove its member), or a space with 100 open invites |
| `ShownOnceError` (409 `shown_once`) | a retry with an Idempotency-Key that already made an invite: revoke it and make another |
| "That invite was made, but its code cannot be shown again" | `SharePanel`'s retry found its invite made: revoke it and make another |
| `useSharing` with `status: 'error'` | its last load failed (it keeps the lists it had); a change's own failure is thrown to its caller |
| a features state with `status: 'error'` | the first `GET /api/features` failed (the page is not signed in, the API is down); a later failed refresh keeps the list and sets `error` |
| a feature off while it loads | `useFeature` is `on: false` until the list is `ready` |
| an import of `@/components/ui/…` that doesn't resolve | the block needs the app's shadcn components: `npx shadcn add button input switch` |

## Limits

- Same-origin only: the clients send the page's cookies, not a key; another origin needs the API's `corsOrigins` and
  its own credentials (`headers`).
- The blocks use only `button`, `input` and `switch`, so Radix and Base UI styles both work.

## Tests

- `test/search-client.test.ts` (the client and controller), `test/search-ui.test.tsx` (the hooks and block in
  happy-dom), `test/boards-ui.test.tsx`, `test/switches-ui.test.tsx`, `test/sharing-client.test.ts` and `test/sharing-ui.test.tsx`
  (against the real routes; the Share panel too). The blocks' shadcn
  imports resolve to `test/shadcn/` stand-ins.

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#browser](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#browser).
