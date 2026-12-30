import pino from 'pino'
import type * as Viem from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TBTC_ADDRESSES } from '../config/index.js'
import { Chain } from '../types/index.js'
import { GearboxExtractor } from './gearbox/index.js'
import { UniswapExtractor } from './uniswap/index.js'
import { UNISWAP_V4_POOL_MANAGER } from './uniswap/config.js'
import { YieldBasisExtractor } from './yield-basis/index.js'

interface Call {
  address: string
  functionName: string
  args?: readonly unknown[]
}

const rpc = vi.hoisted(() => ({
  read: (_call: Call): unknown => 0n,
  pools: [] as { id: string }[],
}))

vi.mock('viem', async (importActual) => ({
  ...(await importActual<typeof Viem>()),
  createPublicClient: () => ({
    getBlockNumber: async () => 123n,
    readContract: async (call: Call) => rpc.read(call),
    multicall: async ({
      contracts,
      allowFailure,
    }: {
      contracts: Call[]
      allowFailure: boolean
    }) =>
      contracts.map((call) => {
        if (!allowFailure) return rpc.read(call)
        try {
          return { status: 'success', result: rpc.read(call) }
        } catch (error) {
          return { status: 'failure', error }
        }
      }),
  }),
}))

vi.mock('graphql-request', () => ({
  GraphQLClient: class {
    async request() {
      return {
        _meta: { block: { number: 123 } },
        pools: rpc.pools.map(({ id }) => ({
          id,
          token0: { id: '0x0', symbol: 'A', decimals: '18' },
          token1: { id: '0x1', symbol: 'B', decimals: '18' },
          totalValueLockedToken0: '0',
          totalValueLockedToken1: '0',
          liquidity: '0',
          feeTier: '500',
        })),
      }
    }
  },
}))

const logger = pino({ level: 'silent' })
const options = { retries: 1 }
const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`
const tbtc = TBTC_ADDRESSES[Chain.ETHEREUM]
const fail = (): never => {
  throw new Error('unavailable')
}

beforeEach(() => vi.stubEnv('THEGRAPH_API_KEY', 'test'))
afterEach(() => {
  vi.unstubAllEnvs()
  rpc.read = () => 0n
  rpc.pools = []
})

describe('Uniswap required reads', () => {
  const extract = () =>
    new UniswapExtractor(logger, options).extract(Chain.ETHEREUM)
  const v4 = UNISWAP_V4_POOL_MANAGER[Chain.ETHEREUM]

  it('rejects a partial total when one V3 pool balance fails', async () => {
    rpc.pools = [{ id: address(1) }, { id: address(2) }]
    rpc.read = ({ args }) => (args?.[0] === address(2) ? fail() : 5n)
    await expect(extract()).rejects.toThrow()
  })

  it('rejects when the V4 PoolManager balance fails', async () => {
    rpc.read = ({ args }) => (args?.[0] === v4 ? fail() : 5n)
    await expect(extract()).rejects.toThrow()
  })

  it('rejects an unreadable pool address from the subgraph', async () => {
    rpc.pools = [{ id: 'not-an-address' }]
    await expect(extract()).rejects.toThrow()
  })

  it('accepts an empty pool list and true zero balances', async () => {
    expect((await extract()).tvl).toBe(0n)
  })
})

describe('Gearbox required reads', () => {
  const extract = () =>
    new GearboxExtractor(logger, options).extract(Chain.ETHEREUM)

  it('rejects a partial total when one pool read fails', async () => {
    let reads = 0
    // fails for the second pool, in both the batch and any retry of it
    rpc.read = ({ address }) =>
      address.toLowerCase().startsWith('0xf791') ? fail() : BigInt(++reads)
    await expect(extract()).rejects.toThrow()
  })

  it('preserves true zero', async () => {
    expect((await extract()).tvl).toBe(0n)
  })
})

describe('Yield Basis required reads', () => {
  const extract = () =>
    new YieldBasisExtractor(logger, options).extract(Chain.ETHEREUM)
  const pool = address(10)

  // One tBTC market over a two-coin pool, so coins(2)/balances(2) revert.
  const market =
    (override: (call: Call) => unknown = () => undefined) =>
    (call: Call): unknown => {
      const value = override(call)
      if (value !== undefined) return value
      const { functionName, args } = call
      if (functionName === 'market_count') return 1n
      if (functionName === 'markets')
        return [tbtc, pool, address(11), address(12), 0n, 0n]
      if (functionName === 'balanceOf') return 1n
      if (functionName === 'totalSupply') return 2n
      if (args?.[0] === 2n) return fail()
      if (functionName === 'coins') return args?.[0] === 0n ? address(13) : tbtc
      return 100n
    }

  it('counts the AMM share of a two-coin pool', async () => {
    rpc.read = market()
    expect((await extract()).tvl).toBe(50n)
  })

  it.each([
    ['markets', undefined],
    ['balanceOf', undefined],
    ['totalSupply', undefined],
    ['coins', 1n],
    ['balances', 1n],
  ])('rejects when %s cannot be read', async (name, index) => {
    rpc.read = market(({ functionName, args }) =>
      functionName === name && (index === undefined || args?.[0] === index)
        ? fail()
        : undefined,
    )
    await expect(extract()).rejects.toThrow()
  })

  it('preserves a true zero AMM balance', async () => {
    rpc.read = market(({ functionName }) =>
      functionName === 'balanceOf' ? 0n : undefined,
    )
    expect((await extract()).tvl).toBe(0n)
  })

  it('accepts a factory with no markets', async () => {
    rpc.read = () => 0n
    expect((await extract()).tvl).toBe(0n)
  })
})
