import { DIMENSIONS, type VectorSpace } from '../../kit/vectors/index.js'

const words = (text: string) => new Set(text.slice(0, 8192).normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu))

/** Project a page onto the words in the query, keeping each document's full length for cosine similarity. @example wordSpace([{ id: 'a', text: 'Red fox' }], 'fox') */
export const wordSpace = (documents: { id: string; text: string }[], focus: string) => {
  const terms = [...words(focus)].slice(0, DIMENSIONS)
  const keys = documents.map(({ id }) => id)
  const matrix = new Float32Array(keys.length * DIMENSIONS)
  for (const [row, { text }] of documents.entries()) {
    const tokens = words(text)
    const weight = 1 / Math.sqrt(tokens.size || 1)
    for (const [column, term] of terms.entries()) {
      if (tokens.has(term)) matrix[row * DIMENSIONS + column] = weight
    }
  }
  const space: VectorSpace = { keys, matrix, rowOf: new Map(keys.map((id, row) => [id, row])) }
  const query = new Float32Array(DIMENSIONS)
  query.fill(1 / Math.sqrt(terms.length || 1), 0, terms.length)
  return { space, query }
}
