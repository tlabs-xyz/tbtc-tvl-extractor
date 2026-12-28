import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Chain } from '../types/index.js'
import { BucketExtractor } from './bucket/index.js'
import { CompoundExtractor } from './compound/index.js'
import { EmberExtractor } from './ember/index.js'
import { EMBER_TBTC_VAULT_ID } from './ember/config.js'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('graphql-request', () => ({
  GraphQLClient: class {
    request = request
  }
}))

const logger = pino({ level: 'silent' })

afterEach(() => {
  request.mockReset()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('Compound collateral balance reads', () => {
  const collateral = (id: string) => ({
    id,
    token: { address: '0xtbtc', symbol: 'tBTC', decimals: 18 },
    market: { id: 'market', configuration: { baseToken: { token: { symbol: 'USDC' } } } }
  })
  const balance = (value: string) => ({
    marketCollateralBalance: { id: 'bal', balance: value, balanceUsd: '0', lastUpdateBlockNumber: '1' }
  })
  const extract = () => new CompoundExtractor(logger, { retries: 1 }).extract(Chain.ETHEREUM)
  const listMarkets = (...ids: string[]) => {
    vi.stubEnv('THEGRAPH_API_KEY', 'test-key')
    request.mockResolvedValueOnce({ collateralTokens: ids.map(collateral) })
  }

  it.each([
    ['a failed request', () => request.mockRejectedValueOnce(new Error('gateway timeout'))],
    ['a malformed response', () => request.mockResolvedValueOnce({})]
  ])('rejects instead of reporting a partial total after %s', async (_name, failSecondRead) => {
    listMarkets('a', 'b')
    request.mockResolvedValueOnce(balance('5'))
    failSecondRead()

    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it('counts a market without a recorded balance as zero', async () => {
    listMarkets('a', 'b')
    request.mockResolvedValueOnce(balance('5'))
    request.mockResolvedValueOnce({ marketCollateralBalance: null })

    await expect(extract()).resolves.toMatchObject({ tvl: 5n })
  })
})

describe('Bucket required collateral fields', () => {
  it.each([
    ['collateral_vault', { bottle_table: { fields: { total_collateral_snapshot: '3' } } }],
    ['total_collateral_snapshot', { collateral_vault: '3', bottle_table: { fields: {} } }],
    ['bottle_table', { collateral_vault: '0' }]
  ])('rejects an object missing %s', async (_name, fields) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      result: { data: { content: { fields } } }
    })))

    await expect(new BucketExtractor(logger, { retries: 1 }).extract(Chain.SUI))
      .rejects.toThrow('Failed after 1 attempts')
  })
})

describe('Ember vault deposits', () => {
  const extract = (totalDeposits?: string) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([{
      id: EMBER_TBTC_VAULT_ID,
      name: 'tBTC vault',
      depositCoin: { address: '0x1::TBTC::TBTC', decimals: 8, symbol: 'TBTC' },
      totalDeposits
    }])))
    return new EmberExtractor(logger, { retries: 1 }).extract(Chain.SUI)
  }

  it('rejects a tBTC vault without totalDeposits', async () => {
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it('reports a zero deposit total as zero', async () => {
    await expect(extract('0')).resolves.toMatchObject({ tvl: 0n })
  })
})
