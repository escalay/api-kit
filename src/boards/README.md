# boards

Boards collect catalog items and a note per item. The same operations work over HTTP and MCP.

## Use it when

- The app has a catalog (recipes, logos, episodes) and its owner, their keys and agents keep named collections of it.
- A feature of your own needs a model to copy: schema, repo, routes, handlers, tools, index.

## Don't use it when

- Each board needs a membership list and roles. Keep a membership table and your own feature for that policy.
- The boards also list other things (curated collections beside the owner's): keep your own feature, in this shape.

## Add it

```bash
npx @escalay/kit add boards
```

Needs `db`, `mcp` and `pagination` (and through them `core`). Imported from `./kit/index.js`, like `people` and `setup`. The browser side is
`boards-client` and `boards-react` (browser README).

## Wire it

```ts
import { boardTools, registerBoards } from './kit/index.js'

await registerBoards(app, { db, item: RecipeCardSchema, refExample: 'recipe:soup', itemOf: (ref, origin) => cardOfRef(ref, origin), suggestions })
const tools = boardTools({ noun: 'recipes', label: (recipe) => recipe.title, refExample: 'recipe:soup', suggestions: true })
```

### Separate boards by owner

Give `ownerOf` a stable mapping from each authenticated caller to the account that owns its boards. A person
and their agent can share the same ID. Return `null` to deny access. The API never accepts an owner ID in a request.
For an existing deployment, pause board writes and assign each existing board before enabling the mapping.
An assignment succeeds only once. The shared collection sees only unassigned rows.

```ts
await migrate(db, 'boards', BOARDS_MIGRATIONS)
const shared = boardsRepo(db)
for (const { boardId, ownerId } of assignments) await shared.assignOwner(boardId, ownerId)

await registerBoards(app, {
  db, item: RecipeCardSchema, refExample: 'recipe:soup', itemOf: cardOfRef, pageSize: 50,
  ownerOf: (caller) => accountIdFor(caller),
})
```

### Request a page

Use `GET /api/boards?limit=20` to page boards and `GET /api/boards/{id}?limit=20` to page the entries
on one board. Follow `_links.next.href` until it disappears. A board's `items` counts all its entries.
The `list_boards` and `get_board` tools accept `limit` and `cursor`. Repeat the call with the same
filter and the cursor in the reply. The browser client collects the pages for `list` and `get`.

### In an app made by `kit init`

`pnpm exec kit add boards --wire --items recipes` connects boards to a generated collection. The recipe follows
its feature switch, checks each item through the caller's own GET route and pages 50 items at a time.
If you already wired boards, keep your ownership rules and check the same permissions in `itemOf`.
Here is the equivalent feature for a collection made with `kit feature recipes --fields "name:string"`.

```ts
// src/features/boards/index.ts, listed in src/features/index.ts
import { BOARDS_MIGRATIONS, boardTools, parseBoardRef, registerBoards } from '../../kit/index.js'
import type { Feature } from '../index.js'
import { feature as recipes } from '../recipes/index.js'
import { PATH, RecipeSchema } from '../recipes/routes.js'

export const feature: Feature = {
  name: 'boards',
  switch: recipes.switch,
  tag: { name: 'Boards', description: 'Your boards of recipes, each with a note.' },
  migrations: BOARDS_MIGRATIONS,
  register: (app, { db }) =>
    registerBoards(app, { db, item: RecipeSchema, pageSize: 50, refExample: 'recipe:soup', itemOf: async (ref, origin, c) => {
      const item = parseBoardRef(ref)
      if (!item || item.type !== 'recipe' || item.id === '.' || item.id === '..') return null
      const headers = new Headers()
      for (const name of ['authorization', 'cookie', 'cf-access-jwt-assertion']) {
        const value = c.req.header(name)
        if (value) headers.set(name, value)
      }
      const response = await app.request(origin + PATH + '/' + encodeURIComponent(item.id), { headers, signal: c.req.raw.signal }, c.env)
      return response.ok ? response.json() : null
    } }),
  tools: boardTools({ noun: 'recipes', label: (recipe) => recipe.name, refExample: 'recipe:soup' }),
  samples: async (request) => {
    const made = async (path: string, body: object) => ((await (await request(path, { method: 'POST', body: JSON.stringify(body) })).json()) as { id: string }).id
    const [id, ref] = [await made('/api/boards', { name: 'A sample' }), `recipe:${await made('/api/recipes', { name: 'Soup' })}`]
    return { list_boards: {}, create_board: { name: 'Made by a tool' }, get_board: { id }, save_to_board: { id, ref }, remove_from_board: { id, ref } }
  },
}
```

Routes, and what each answers:

```
GET|POST /api/boards                   { count, _embedded: { boards } } (?item=<ref>: the boards holding it) · { name } → 201, the board
GET|PATCH|DELETE /api/boards/{id}      the board, with _embedded.items (each { ref, note, item: the card or null }) · 204
PUT|DELETE /api/boards/{id}/items/{ref}  { note? } or no body → the board: 201 added, 200 already on it · 204
GET /api/boards/{id}/suggestions       { count, _embedded: { items } }
```

Writes need `write`. A PUT with no body, whatever its `content-type`, is `{}`: the item added, its note kept.

## Options

`registerBoards(app, config)`:

| Option | Type | Default | What it does |
|---|---|---|---|
| `db` | `Db` | required | the app's database; the boards tables are migrated into it |
| `ownerOf` | `(caller: Caller) => string \| null`, or a promise of it | shared collection | resolves a stable owner ID for every request |
| `pageSize` | integer from 1 to 200 | all | default number of boards or items per page when the request omits `limit` |
| `item` | zod schema | required | the OpenAPI schema of an item's card |
| `itemOf` | `(ref, origin, context) => card \| null`, or a promise of it | required | a ref → the app's card, or null when it left the catalog (a save of it is a 404); awaited, so it may look the ref up in the database |
| `refExample` | string | required | the app's own ref (`recipe:soup`), shown in the routes' parameters |
| `refPattern` | RegExp | `BOARD_REF` (`<type>:<id>`) | what a ref looks like; another is a 400 |
| `suggestions` | `(refs, limit, origin) => cards` | none | cards like those on a board, best first, without what is on it; set, the suggestions route exists |
| `path` | string | `/api/boards` | where the routes live |
| `tag` | string | `Boards` | the routes' OpenAPI tag |

`boardTools(options)`:

| Option | Type | Default | What it does |
|---|---|---|---|
| `noun` | string | required | what the items are called (`recipes`) |
| `label` | `(card) => string` | required | an item's card → its line |
| `refExample` | string | none | the app's own ref, as given to `registerBoards`: the tools' `ref` argument says `<type>:<id>, e.g. recipe:soup`, so an agent sends a whole ref and not a bare id; left out, they name the shape alone |
| `suggestions` | boolean | false | add `board_suggestions` |
| `path` | string | `/api/boards` | the routes the tools call |

## Exports

The feature shape (copy it for your own features):

| File | What |
|---|---|
| `schema.ts` | the Drizzle tables (`boards`, `boardItems`) and `BOARDS_MIGRATIONS` (step 1 = its tables) |
| `repo.ts` | `boardsRepo(db, ownerId?)` scopes queries to one owner or the shared collection. `boardsRepo(db).assignOwner(id, ownerId)` assigns an unowned board and returns whether it changed |
| `routes.ts` | `boardRoutes(config)`: the `createRoute` contracts and their schemas |
| `handlers.ts` | `boardHandlers(config, repo)`: request → repo → HAL; a missing board or item is a `ProblemError` |
| `tools.ts` | `boardTools`: `list_boards`, `create_board`, `get_board`, `save_to_board`, `remove_from_board`, `board_suggestions`; on the command line `board list`, `board create`, `board view`, `board save`, `board remove`, `board suggestions`; `toolset` puts them in an MCP toolset (`{ toolset: 'admin' }`), else they stay in `core` |
| `refs.ts` | `boardRef(type, id)`, `parseBoardRef(ref)`, `BOARD_REF`: also copied with `boards-client` |
| `index.ts` | `registerBoards`: migrate, then wire routes to handlers |

## Flows

`PUT /api/boards/{id}/items/{ref}` with a note:

```mermaid
sequenceDiagram
  participant Caller
  participant Route as PUT items/{ref}
  participant Repo
  Caller->>Route: { note } (left out, null, or text)
  Route->>Repo: the board (404 if none)
  Route->>Route: itemOf(ref) (404 if not in the catalog)
  Route->>Repo: insert the item, on conflict do nothing
  alt inserted
    Route-->>Caller: 201, the board
  else already there (also when two PUTs race)
    Repo->>Repo: text sets the note, null clears it, left out keeps it
    Route-->>Caller: 200, the board
  end
```

## Rules

- A ref is `<type>:<id>`; the id may hold colons (`segment:episode:intro:2`). Build and read refs with
  `boardRef` / `parseBoardRef`, never by hand.
- By default every caller with `read` sees the shared boards and every caller with `write` can change them.
  With `ownerOf`, only callers mapped to the same owner can see, suggest or change that owner's boards.
- `PUT …/items/{ref}` adds the item or changes its note, idempotent also when two arrive together (the insert
  decides: one is 201, the other 200). Its note: left out (or blank) keeps the one it has, `null` clears it, text sets
  it. `save_to_board` and the browser client's `save(id, ref, note)` take the same three.
- Standard: `docs/STANDARD.md` §17

## Failure modes

| The caller sees | Why |
|---|---|
| 404 "No board …" | the board is absent or belongs to someone else |
| 403 on a board request | `ownerOf` returned no owner for this caller |
| `registerBoards` reports unassigned boards | assign all existing boards before enabling `ownerOf` |
| 404 "No item … in the catalog" | `itemOf` gave null for the ref: add items by the ref their search results and links give |
| 400 on `ref` | the ref doesn't match `refPattern` (`<type>:<id>`): a bare id, say |
| 403 `insufficient_scope` | a write with a `read` token |

## Limits

- A page holds 1 to 200 entries. A cursor belongs to one path, owner, sort and item filter.
- A board's items are references: deleting a board leaves the catalog as it was, and an item that left the catalog shows
  with `item: null`.
- Node and Workers, on any database `openDb` opens.

## Tests

- `toolsRun` (testing part) runs the board tools: make a board first, put deleting tools last.
- `test/boards-owners.test.ts` checks assignment, isolation and paging.
- `test/boards.test.ts` (routes, racing PUTs, notes), `test/boards-ui.test.tsx` (the browser client and hooks), and
  `test/db.test.ts` (a state file from before Drizzle adopted).

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#boards](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#boards).
