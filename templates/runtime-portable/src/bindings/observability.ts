import { otlp } from '../kit/observability/index.js'
export const observerOf = (
  service: string,
  runtime: 'docker' | 'cloudflare',
  env: { OTEL_EXPORTER_OTLP_ENDPOINT?: string; OTEL_AUTHORIZATION?: string },
) =>
  env.OTEL_EXPORTER_OTLP_ENDPOINT
    ? otlp({ service, runtime, endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT, authorization: env.OTEL_AUTHORIZATION })
    : undefined
