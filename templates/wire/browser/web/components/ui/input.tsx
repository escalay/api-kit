import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** Text input for a panel or form. @example <Input name="title" /> */
export const Input = ({ className, ...props }: ComponentProps<'input'>) => (
  <input
    className={cn(
      'h-10 w-full min-w-0 rounded-md border border-neutral-300 bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring',
      className,
    )}
    {...props}
  />
)
