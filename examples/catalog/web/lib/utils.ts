/** Combines optional classes used by the browser blocks. @example cn('input', active && 'ring') */
export const cn = (...classes: Array<string | false | undefined | null>) => classes.filter(Boolean).join(' ')
