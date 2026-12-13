import type { __over_Singular__Schema } from '../../src/features/__over_name__/routes'
import { boardRef, createBoardsClient } from '../kit/browser/boards-client'
import { features } from './features'

/** Boards of __over_labels__ for the current session. @example await boards.list() */
export const boards = createBoardsClient<typeof __over_Singular__Schema._output>({
  fetchImpl: features.watchFetch((...args) => fetch(...args)),
})

/** A __over_label__ reference for board operations. @example await boards.save(board.id, itemRef(id)) */
export const itemRef = (id: string) => boardRef('__over_kebab_singular__', id)
