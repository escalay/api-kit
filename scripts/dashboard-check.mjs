import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const { panels } = JSON.parse(readFileSync(new URL('../templates/runtime-portable/ops/grafana.json', import.meta.url), 'utf8'))
const tests = []
const gauge = { 'Unfinished jobs': ['pending', 3], 'Oldest overdue job': ['lag_seconds', 8], 'Unconfirmed dispatch': ['uncertain', 1], 'Retried jobs': ['retries', 2] }
const input = []
for (const runtime of ['docker', 'cloudflare']) {
  for (const [service, duration] of [['desk', 2], ['catalog', 4]]) {
    const labels = `job="${service}",runtime="${runtime}",operation="http",outcome="ok"`
    input.push({ series: `kit_operations_total{${labels}}`, values: '0+60x6' })
    input.push({ series: `kit_duration_seconds_total{${labels}}`, values: `0+${duration * 60}x6` })
    for (const [metric, value] of Object.values(gauge)) input.push({ series: `kit_jobs_${metric}{${labels}}`, values: `${value}+0x6` })
  }
}
for (const panel of panels) {
  const expr = panel.targets[0].expr
  const samples = []
  for (const runtime of ['docker', 'cloudflare']) {
    for (const [service, duration] of [['desk', 2], ['catalog', 4]]) {
      const labels = `job="${service}",runtime="${runtime}"`
      if (panel.title === 'Operations per second') samples.push({ labels: `{${labels},operation="http",outcome="ok"}`, value: 1 })
      else if (panel.title === 'Mean duration') samples.push({ labels: `{${labels},operation="http"}`, value: duration })
      else samples.push({ labels: `{${labels}}`, value: gauge[panel.title][1] })
    }
  }
  tests.push({ interval: '1m', input_series: input, promql_expr_test: [{ expr, eval_time: '5m', exp_samples: samples }] })
}
const mean = panels.find(p => p.title === 'Mean duration').targets[0].expr
for (const duration of ['0+0x6', '0+1x6']) {
  tests.push({
    interval: '1m',
    input_series: [{ series: 'kit_operations_total', values: '1+0x6' }, { series: 'kit_duration_seconds_total', values: duration }],
    promql_expr_test: [{ expr: mean, eval_time: '5m', exp_samples: [] }],
  })
}
const image = 'prom/prometheus:v3.17.0@sha256:a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c'
execFileSync('docker', ['run', '--rm', '-i', '--entrypoint', '/bin/promtool', image, 'test', 'rules', '/dev/stdin'], {
  input: JSON.stringify({ tests }), stdio: ['pipe', 'inherit', 'inherit'],
})
