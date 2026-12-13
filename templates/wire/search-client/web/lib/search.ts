import type { __over_Singular__Schema } from '../../src/features/__over_name__/routes'
import { createSearchClient } from '../kit/browser/search-client'
import { features } from './features'

/** Search __over_labels__ with the browser's session. @example await search.byWords('sample') */
export const search = createSearchClient<typeof __over_Singular__Schema._output>({
  path: '/api/search',
  similarPath: '/api/__over_name__/{id}/similar',
  fetchImpl: features.watchFetch((...args) => fetch(...args)),
})
