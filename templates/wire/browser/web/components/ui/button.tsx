import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

const variants = {
  default: 'bg-neutral-900 text-white hover:bg-neutral-700',
  destructive: 'bg-destructive text-white hover:bg-red-800',
  secondary: 'bg-neutral-200 text-neutral-950 hover:bg-neutral-300',
  outline: 'border border-neutral-300 hover:bg-muted',
  ghost: 'hover:bg-muted',
  link: 'text-primary underline-offset-4 hover:underline',
}

/** An action inside a panel or form. @example <Button type="submit">Save</Button> */
export const Button = ({
  type = 'button',
  variant = 'default',
  size = 'default',
  className,
  ...props
}: ComponentProps<'button'> & { variant?: keyof typeof variants; size?: 'sm' | 'default' }) => (
  <button
    type={type}
    className={cn(
      'inline-flex cursor-pointer items-center justify-center rounded-md text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50',
      size === 'sm' ? 'h-8 px-3' : 'h-10 px-4',
      variants[variant],
      className,
    )}
    {...props}
  />
)
