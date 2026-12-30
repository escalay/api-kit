/** What an operation is called in the log, from its `operationId`. */

const PAST: Record<string, string> = { get: 'read', put: 'saved', set: 'set', send: 'sent', make: 'made', run: 'run', undo: 'undone', begin: 'begun', leave: 'left', give: 'given', take: 'taken', withdraw: 'withdrawn', submit: 'submitted' }

const pastOf = (verb: string) => {
  if (PAST[verb]) return PAST[verb]
  if (verb.endsWith('e')) return `${verb}d`
  if (/[^aeiou]y$/.test(verb)) return `${verb.slice(0, -1)}ied`
  return `${verb}ed`
}

/**
 * actionOf turns a camelCase `operationId` into an action: the verb it starts with, in the past, after what it is about.
 *
 * @example
 * actionOf('deleteNote')       // 'note.deleted'
 * actionOf('archiveOldNote')   // 'old_note.archived'
 */
export const actionOf = (operationId: string) => {
  const [verb = '', ...noun] = operationId.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(' ')
  return noun.length ? `${noun.join('_')}.${pastOf(verb)}` : verb
}

/** The kind of thing an action is about. @example subjectOf('note.deleted') // 'note' */
export const subjectOf = (action: string) => action.split('.')[0]!
