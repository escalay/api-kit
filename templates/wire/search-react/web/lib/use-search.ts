import { useSimilar as useSimilarWith, useVectorSearch } from '../kit/browser/search-react'
import { search } from './search'

/** Search the local word index. @example const { setWords, results } = useSearch() */
export const useSearch = (limit?: number) => useVectorSearch(search, { by: 'meaning', limit })

/** Find related items. @example const { results } = useSimilar(id) */
export const useSimilar = (id: string | null, limit?: number) => useSimilarWith(search, id, { by: 'meaning', limit })
