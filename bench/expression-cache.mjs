import { performance } from 'node:perf_hooks'
import {
  clearExpressionCache,
  compile,
  getExpressionCacheStats,
} from '../packages/core/dist/index.mjs'

const fieldCount = Number(process.argv[2] || 400)
const expressionCount = Number(process.argv[3] || 100)
const refreshCount = Number(process.argv[4] || 200)
const coldPressureCount = Number(process.argv[5] || 2100)

const expressions = Array.from(
  { length: expressionCount },
  (_, index) => `$f_${index} === "on" && $n_${index} >= ${index}`,
)
const fields = Array.from({ length: fieldCount }, (_, index) => {
  const expression = expressions[index % expressionCount]
  const token = index % expressionCount
  return {
    expression,
    tokens: {
      [`f_${token}`]: () => (index % 2 ? 'on' : 'off'),
      [`n_${token}`]: () => index,
    },
  }
})

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
}
const heapUsed = () => {
  globalThis.gc?.()
  return process.memoryUsage().heapUsed
}

function refresh() {
  const start = performance.now()
  for (const field of fields) {
    compile(field.expression).provide(() => field.tokens)()
  }
  return performance.now() - start
}

for (let i = 0; i < 20; i++) refresh()
const refreshTimes = []
for (let i = 0; i < refreshCount; i++) refreshTimes.push(refresh())

const warmCache = getExpressionCacheStats()
const warmHeap = heapUsed()
clearExpressionCache()
const coldHeap = heapUsed()
for (let i = 0; i < coldPressureCount; i++) {
  compile(`$unused_${i} === ${i}`)
}
const pressuredCache = getExpressionCacheStats()
const pressuredHeap = heapUsed()
const heapGrowth = coldHeap > 0 ? (pressuredHeap - coldHeap) / coldHeap : 0

console.log(
  JSON.stringify(
    {
      fields: fieldCount,
      uniqueExpressions: expressionCount,
      refreshes: refreshCount,
      refresh: {
        medianMs: median(refreshTimes),
        p95Ms: percentile(refreshTimes, 0.95),
        maxMs: Math.max(...refreshTimes),
        budgetMs: 8,
      },
      warmCache: { ...warmCache, heapBytes: warmHeap },
      coldPressure: {
        ...pressuredCache,
        heapBytes: pressuredHeap,
        heapGrowth,
        maxHeapGrowth: 0.15,
      },
    },
    null,
    2,
  ),
)

if (median(refreshTimes) > 8) {
  console.error('Expression refresh median exceeded the 8ms budget.')
  process.exitCode = 1
}
