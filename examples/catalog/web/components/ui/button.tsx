import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** Renders an action with a visible focus ring. @example <Button>Save</Button> */
export const Button = ({
  className,
  variant = 'primary',
  size = 'md',
  type = 'button',
  ...props
}: ComponentProps<'button'> & { variant?: string; size?: string }) => (
  <button type={type} className={cn('btn', variant, size, className)} {...props} />
)
