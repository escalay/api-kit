import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** Toggle a setting. @example <Switch aria-label="Enabled" checked={on} onCheckedChange={setOn} /> */
export const Switch = ({
  checked,
  onCheckedChange,
  className,
  ...props
}: ComponentProps<'button'> & { checked: boolean; onCheckedChange: (on: boolean) => void }) => (
  <button
    {...props}
    type="button"
    role="switch"
    aria-checked={checked}
    onClick={() => onCheckedChange(!checked)}
    className={cn(
      'flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full p-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50',
      checked ? 'bg-primary' : 'bg-neutral-500',
      className,
    )}
  >
    <span className={cn('size-4 rounded-full bg-white', checked && 'translate-x-4')} />
  </button>
)
