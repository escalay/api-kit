import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** Renders a text field. @example <Input name="title" /> */
export const Input = ({ className, ...props }: ComponentProps<'input'>) => (
  <input className={cn('field', className)} {...props} />
)
