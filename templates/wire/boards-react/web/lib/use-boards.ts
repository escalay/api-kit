import { useBoards as useBoardsWith, useItemBoards as useItemBoardsWith } from '../kit/browser/boards-react'
import { boards, itemRef } from './boards'

/** List and manage boards. @example const { boards, create } = useBoards() */
export const useBoards = () => useBoardsWith(boards)

/** Work with boards holding an item by ID. @example const { holding, toggle } = useItemBoards(id) */
export const useItemBoards = (id: string | null) => useItemBoardsWith(boards, id ? itemRef(id) : null)
