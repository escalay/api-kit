# pagination

Cursor pages and sorting for lists of any size, so every list pages the same way: HAL with its items under `_embedded.<name>`, `count` on the page, `total` only when it is cheap, and `_links.next` until there is no more.

## Use it when

- A route answers a list that can grow past one page, or that can change between two calls.
- A list sorts by fields an agent picks (`sortBy`, `order`).

## Don't use it when

- The list is small and held in memory: STANDARD §4 lets it page by `page`/`perPage` with `first`/`prev`/`next`/`last`
  links and the same item shape. The kit has no helper for that; build the links with core's `linksOf` and `pathWith`.

## Add it

```bash
npx @escalay/kit add pagination
```

Needs `core`, which comes with it.

## Wire it

```ts
import { cursorQuery, decodeCursor, limitQuery, pageOf, pageSchema, sortQuery } from './kit/index.js'

request: { query: z.object({ limit: limitQuery({ fallback: 50 }), cursor: cursorQuery }) },
responses: { 200: { content: { [HAL_JSON]: { schema: pageSchema('RecipePage', 'recipes', RecipeSchema, 'Recipes by id.') } }, description: 'Recipes.' } },

const { limit } = query
const scope = { path: c.req.path, sortBy: 'id', order: 'asc' } as const
const after = decodeCursor(query.cursor, z.object({ id: z.string() }), scope)
const rows = await repo.after(after?.id ?? '', limit + 1)                         // one extra row says there is more
return c.json(pageOf({ origin, path: c.req.path, scope, query, name: 'recipes', items: rows.slice(0, limit).map(card),
  next: rows.length > limit ? { id: rows[limit - 1]!.id } : null }), 200)
```

### A cursor that pages right under any sort

Under a sort, the cursor holds the last row's sort value and its id (`{ sortValue, id }`): rows that tie on the value
are told apart by the id, so no row is skipped or shown twice. It also holds the sort it was made under, so a cursor
from another sort is a 400. `test/pagination.test.ts` runs this example.

```ts
// repo.ts: the rows after a cursor, under any sort
const SORTS = {
  newest: { column: recipes.createdAt, natural: 'desc', valueOf: (row: Recipe) => row.createdAt },
  name: { column: recipes.name, natural: 'asc', valueOf: (row: Recipe) => row.name },
} as const

export const recipesAfter = (db: Db, { sortBy, order, after, limit }: { sortBy: keyof typeof SORTS; order?: 'asc' | 'desc'; after?: { sortValue: string; id: string }; limit: number }) => {
  const { column, natural } = SORTS[sortBy]
  const [past, by] = (order ?? natural) === 'desc' ? [lt, desc] : [gt, asc]
  return db.select().from(recipes)
    .where(after ? or(past(column, after.sortValue), and(eq(column, after.sortValue), past(recipes.id, after.id))) : undefined)
    .orderBy(by(column), by(recipes.id))
    .limit(limit + 1)
}

// handlers.ts
const scope = { path: c.req.path, sortBy: query.sortBy, order: query.order ?? SORTS[query.sortBy].natural }
const after = decodeCursor(query.cursor, z.object({ sortValue: z.string(), id: z.string() }), scope)
const rows = await recipesAfter(db, { sortBy: query.sortBy, order: query.order, after, limit: query.limit })
const last = rows[query.limit - 1]
return c.json(pageOf({ origin, path: c.req.path, scope, query, name: 'recipes', items: rows.slice(0, query.limit).map(card),
  next: rows.length > query.limit && last ? { sortValue: SORTS[query.sortBy].valueOf(last), id: last.id } : null }), 200)
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `limitQuery({ fallback })` | number | 20 | a page's size when `limit` is left out |
| `limitQuery({ max })` | number | 200 | the largest `limit` accepted (more is a 400) |
| `sortQuery(fields, fallback)` | string[], string | required | the fields `sortBy` takes, and the one used when it is left out; `order` is `asc` or `desc`, each field's natural order when left out |
| `pageOf({ scope })` | `CursorScope` | omitted | binds the next position to the same scope passed to `decodeCursor` |
| `pageOf({ total })` | number | left out | the whole list's size: give it only when it is cheap to count |

## Exports

| Export | What |
|---|---|
| `limitQuery({ fallback, max })`, `cursorQuery`, `sortQuery(fields, fallback)` | the query parameters, described (`sortQuery` gives `sortBy` + `order`) |
| `pageOf({ origin, path, query, name, items, next, total })` | the page, with `_links.next` carrying the encoded cursor |
| `pageSchema(component, name, item, description, example?)` | the page's OpenAPI schema; with `example` (`{ path, items }`), the page's example too |
| `CursorScope` | `path` and `sortBy` plus optional `order`, `filter` and `owner`. Use a stable string for each filter combination |
| `encodeCursor(position, scope?)` / `decodeCursor(cursor, schema, scope?)` | opaque cursors (base64url JSON), validated on the way in |

## Flows

```mermaid
sequenceDiagram
  participant Agent
  participant Route
  Agent->>Route: GET /api/recipes?limit=50
  Route-->>Agent: 200, 50 items, _links.next (cursor of the 50th)
  Agent->>Route: GET _links.next.href
  Route->>Route: decodeCursor (400 if not one it made)
  Route-->>Agent: 200, the next items, _links.next until no more
```

## Rules

- Cursors, not page numbers, when the data can change between calls: rows inserted mid-read never shift a page.
- An agent follows `_links.next.href` until it is absent; it never builds a cursor itself.
- Fetch one row more than the page (`limit + 1`): it says there is a next page without counting.
- For a scoped list, pass the same scope to the encoder and decoder. A cursor from a different scope or an
  unscoped list gets a 400. Existing routes that omit the scope keep their original cursor format.
- Standard: `docs/STANDARD.md` §4

## Failure modes

| The caller sees | Why |
|---|---|
| 400 `bad_request` on `cursor` ("The cursor is not one this API issued (or it belongs to another list)") | the cursor isn't base64url JSON, or fails the route's schema: made by hand, cut short, or from another list or sort |
| 400 on `limit` | below 1 or over `max` |
| 400 on `sortBy` or `order` | a field the route doesn't list, or an order other than `asc`/`desc` |

## Limits

- A cursor is base64url JSON the route chooses, at most 2048 characters (`cursorQuery`): keep it to a sort value and an
  id.
- The scope digest prevents accidental cursor reuse. Always enforce access to the rows in the query.
- `total` costs a count of the whole list: leave it out when that is not cheap.
- Runs wherever core runs: Node and Workers.

## Tests

- `lintOpenApi` (testing part) checks every documented parameter has a description.
- `test/pagination.test.ts` pages the keyset example above through every sort; `test/kit.test.ts` pages a sample API.

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#pagination](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#pagination).
