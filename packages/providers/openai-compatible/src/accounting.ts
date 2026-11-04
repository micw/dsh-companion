/** TensorX metadata prices are USD per token; SDK input already excludes cache tokens. */
import type { Usage } from '@earendil-works/pi-ai'
import type { ModelCallAccounting } from '@deepseek-ai/dsh-llm'

export interface TensorXModelPricing {
  readonly source: 'tensorx-model-info'
  readonly currency: 'USD'
  readonly input?: number
  readonly output?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
}

/** Sum exact decimal rates, then round the full call once to canonical USD nanos. */
export function estimateTensorXAccounting(usage: Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>, pricing: TensorXModelPricing | undefined): ModelCallAccounting | undefined {
  if (pricing?.source !== 'tensorx-model-info' || pricing.currency !== 'USD') return undefined
  const terms: { numerator: bigint; scale: number }[] = []
  for (const category of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const tokens = usage[category]
    if (!Number.isSafeInteger(tokens) || tokens < 0) return undefined
    if (tokens === 0) continue
    const rate = pricing[category]
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return undefined
    const [coefficient, exponent = '0'] = rate.toString().split('e')
    const [whole, fraction = ''] = coefficient!.split('.')
    const scale = fraction.length - Number(exponent)
    terms.push({ numerator: BigInt(whole! + fraction) * BigInt(tokens), scale })
  }
  const scale = Math.max(9, ...terms.map(term => term.scale))
  const sum = terms.reduce((total, term) => total + term.numerator * 10n ** BigInt(scale - term.scale), 0n)
  const divisor = 10n ** BigInt(scale - 9)
  const nanos = (sum * 2n + divisor) / (divisor * 2n)
  if (nanos > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return { scope: 'call', costs: [{ kind: 'estimated', amount: { currency: 'USD', nanos: Number(nanos) }, source: pricing.source }] }
}
