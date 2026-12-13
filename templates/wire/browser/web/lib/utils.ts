/** Join conditional class names. @example cn('grid', active && 'ring-2') */
export const cn = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' ')
