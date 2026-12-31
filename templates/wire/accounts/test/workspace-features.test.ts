import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { FEATURES } from '../src/features/index.js'
import { guideFiles } from '../src/kit/index.js'
import { featureGaps } from '../src/kit/accounts/testing.js'

it('covers workspace tables and tools in the privacy list and playbooks', () => {
  expect(featureGaps(FEATURES, guideFiles(fileURLToPath(new URL('../guide', import.meta.url))))).toEqual([])
})
