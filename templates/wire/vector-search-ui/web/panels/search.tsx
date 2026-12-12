import { VectorSearch } from '../kit/browser/vector-search-block'
import { search } from '../lib/search'

/** Search __over_labels__ by their words. @example <SearchPanel /> */
export const SearchPanel = () => (
  <section className="mt-8 grid gap-3 border-t border-neutral-200 pt-6" aria-label="Search __over_labels__">
    <h2 className="text-lg font-semibold">Search __over_labels__</h2>
    <VectorSearch
      client={search}
      textOnly
      placeholder="Search __over_labels__"
      getKey={(item) => item.id}
      renderResult={({ item }) => (
        <a
          className="block rounded-md border border-neutral-200 p-3 text-sm font-medium wrap-anywhere hover:underline"
          href={`/api/__over_name__/${encodeURIComponent(item.id)}`}
        >
          {String(item.__over_first__ ?? item.id)}
        </a>
      )}
    />
  </section>
)
