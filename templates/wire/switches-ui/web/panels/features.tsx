import { FeatureSwitches } from '../kit/browser/switches-block'
import { useFeatures } from '../lib/features'

/** Let owners change available features. @example <SwitchesPanel /> */
export const SwitchesPanel = () => {
  const { canSwitch, error, features, status } = useFeatures()
  return (
    <section className="mt-8 grid gap-3 border-t border-neutral-200 pt-6" aria-label="Feature controls">
      <h2 className="text-lg font-semibold">Features</h2>
      {error?.status === 401 ? (
        <p className="text-sm text-muted-foreground">Sign in to see available features.</p>
      ) : status === 'ready' && !Object.keys(features).length ? (
        <p className="text-sm text-muted-foreground">No switches configured.</p>
      ) : (
        <FeatureSwitches canSwitch={canSwitch} />
      )}
    </section>
  )
}
