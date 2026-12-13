import { forgery } from '../kit/processing/index.js'
export const processorOf = (env: { FORGERY_URL: string; FORGERY_TOKEN: string }) =>
  forgery({ url: env.FORGERY_URL, token: env.FORGERY_TOKEN })
