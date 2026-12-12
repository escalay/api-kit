import type { ComponentProps } from 'react'

/** Renders a two-state switch. @example <Switch checked={on} onCheckedChange={setOn} /> */
export const Switch = ({
  checked,
  onCheckedChange,
  ...props
}: ComponentProps<'button'> & { checked: boolean; onCheckedChange: (on: boolean) => void }) => (
  <button
    {...props}
    type="button"
    className="toggle"
    role="switch"
    aria-checked={checked}
    onClick={() => onCheckedChange(!checked)}
  >
    <span />
  </button>
)
