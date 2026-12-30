import pino from 'pino'
import { decodeFunctionData, encodeFunctionResult, multicall3Abi, numberToHex } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Chain } from '../types/index.js'
import { AerodromeExtractor } from './aerodrome/index.js'
import { CurveExtractor } from './curve/index.js'
import { UniswapExtractor } from './uniswap/index.js'
import { VelodromeExtractor } from './velodrome/index.js'
import { VELODROME_CL_POOLS_FALLBACK } from './velodrome/config.js'

const logger = pino({ level: 'silent' })
const options = { retries: 1 }
const POOL_A = `0x${'11'.repeat(20)}`
const POOL_B = `0x${'22'.repeat(20)}`

/** A balance, or null for a reverted read */
type Read = bigint | null

interface Upstream {
  subgraph?: () => Response
  gecko?: () => Response
  curve?: (poolType: string) => Response
  /** Reads through eth_call to the token itself */
  balance?: (pool: string) => Read
  /** Reads through multicall3; defaults to `balance` */
  multicallBalance?: (pool: string) => Read
  /** Receives the block tag of every eth_call */
  onCall?: (blockTag: string) => void
}

/** balanceOf(address) calldata ends in the 20-byte pool address */
const poolOf = (calldata: string) => `0x${calldata.slice(-40)}`.toLowerCase()

function stubUpstream(upstream: Upstream) {
  const balance = upstream.balance ?? (() => 0n)
  const multicallBalance = upstream.multicallBalance ?? balance
  const reverted = { error: { code: 3, message: 'execution reverted' } }

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('thegraph.com')) return upstream.subgraph!()
      if (url.includes('geckoterminal.com')) return upstream.gecko!()
      if (url.includes('api.curve.finance')) return upstream.curve!(url.split('/').at(-1)!)

      const { id, method, params } = JSON.parse(String(init!.body))
      const reply = (body: object) => Response.json({ jsonrpc: '2.0', id, ...body })
      if (method === 'eth_blockNumber') return reply({ result: '0x7b' })

      upstream.onCall?.(params[1])
      const data: `0x${string}` = params[0].data
      // aggregate3(Call3[])
      if (data.startsWith('0x82ad56cb')) {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data })
        const calls = args![0] as readonly { callData: string }[]
        return reply({
          result: encodeFunctionResult({
            abi: multicall3Abi,
            functionName: 'aggregate3',
            result: calls.map(({ callData }) => {
              const value = multicallBalance(poolOf(callData))
              return value === null
                ? { success: false, returnData: '0x' as const }
                : { success: true, returnData: numberToHex(value, { size: 32 }) }
            })
          })
        })
      }

      const value = balance(poolOf(data))
      return reply(value === null ? reverted : { result: numberToHex(value, { size: 32 }) })
    })
  )
}

const unavailable = () => new Response('unavailable', { status: 503 })

beforeEach(() => vi.stubEnv('THEGRAPH_API_KEY', 'test'))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const subgraphPools = (...ids: string[]) => () =>
  Response.json({
    data: {
      pools: ids.map(id => ({
        id,
        token0: { id: '0x0', symbol: 'tBTC', decimals: '18' },
        token1: { id: '0x1', symbol: 'WETH', decimals: '18' },
        totalValueLockedToken0: '0',
        totalValueLockedToken1: '0',
        feeTier: '100'
      }))
    }
  })

describe('Aerodrome', () => {
  const extract = () => new AerodromeExtractor(logger, options).extract(Chain.BASE)

  it('rejects when pool discovery fails', async () => {
    stubUpstream({ subgraph: unavailable })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it('rejects a partial total when one pool balance fails', async () => {
    stubUpstream({
      subgraph: subgraphPools(POOL_A, POOL_B),
      balance: pool => (pool === POOL_A ? 5n : null)
    })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it.each([
    { pools: [] as string[] },
    { pools: [POOL_A] }
  ])('reports a true zero for pools $pools', async ({ pools }) => {
    stubUpstream({ subgraph: subgraphPools(...pools) })
    await expect(extract()).resolves.toMatchObject({ tvl: 0n })
  })
})

describe('Velodrome', () => {
  const extract = () => new VelodromeExtractor(logger, options).extract(Chain.OPTIMISM)

  const noPools = () => Response.json({ data: [] })

  it('rejects a partial total when one pool balance fails', async () => {
    const [first] = VELODROME_CL_POOLS_FALLBACK[Chain.OPTIMISM]!
    stubUpstream({
      gecko: noPools,
      balance: pool => (pool === first ? null : 5n)
    })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it.each([
    ['an HTTP error', unavailable],
    ['a missing pool list', () => Response.json({})]
  ])('rejects discovery after %s', async (_, gecko) => {
    stubUpstream({ gecko, balance: () => 1n })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it('reads the static pools when discovery lists none', async () => {
    stubUpstream({ gecko: noPools, balance: () => 1n })
    await expect(extract()).resolves.toMatchObject({
      tvl: BigInt(VELODROME_CL_POOLS_FALLBACK[Chain.OPTIMISM]!.length)
    })
  })
})

describe('Curve', () => {
  const extract = () => new CurveExtractor(logger, options).extract(Chain.BASE)
  const staticPool = '0x6e53131f68a034873b6bfa15502af094ef0c5854'
  const listing = (...addresses: string[]) =>
    Response.json({
      data: {
        poolData: addresses.map(address => ({
          address,
          coinsAddresses: ['0x236aa50979D5f3De3Bd1Eeb40E81137F22ab794b']
        }))
      }
    })

  it.each([
    ['an HTTP error', unavailable],
    ['a missing pool list', () => Response.json({ success: false })]
  ])('rejects discovery when one pool type returns %s', async (_, failure) => {
    stubUpstream({
      curve: type => (type === 'main' ? failure() : listing(POOL_A)),
      balance: () => 100n
    })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it('reads the static pools when discovery lists none', async () => {
    stubUpstream({
      curve: () => listing(),
      balance: pool => (pool === staticPool ? 7n : 100n)
    })
    await expect(extract()).resolves.toMatchObject({ tvl: 7n })
  })

  it('sums the discovered pools when every pool type answers', async () => {
    stubUpstream({
      curve: type => (type === 'main' ? listing(POOL_A, POOL_B) : listing()),
      balance: pool => (pool === POOL_A ? 3n : 0n)
    })
    await expect(extract()).resolves.toMatchObject({ tvl: 3n })
  })

  it('rejects a partial total when one pool balance fails', async () => {
    stubUpstream({
      curve: () => listing(POOL_A, POOL_B),
      balance: pool => (pool === POOL_A ? 5n : null)
    })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })

  it('recovers a failed multicall entry through direct reads', async () => {
    stubUpstream({
      curve: () => listing(POOL_A, POOL_B),
      multicallBalance: pool => (pool === POOL_A ? 5n : null),
      balance: () => 5n
    })
    await expect(extract()).resolves.toMatchObject({ tvl: 10n })
  })

  it('rejects a pool address that cannot be read', async () => {
    stubUpstream({ curve: () => listing(POOL_A, '0xnot-an-address') })
    await expect(extract()).rejects.toThrow('Failed after 1 attempts')
  })
})

describe('Uniswap', () => {
  it('reads every balance at the block the pools were discovered at', async () => {
    const blockTags: string[] = []
    let discovery = ''
    stubUpstream({
      subgraph: () =>
        Response.json({
          data: {
            _meta: { block: { number: 30_000_000 } },
            pools: [POOL_A, POOL_B].map(id => ({
              id,
              token0: { id: '0x0', symbol: 'tBTC', decimals: '18' },
              token1: { id: '0x1', symbol: 'WETH', decimals: '18' },
              totalValueLockedToken0: '0',
              totalValueLockedToken1: '0',
              liquidity: '0',
              feeTier: '100'
            }))
          }
        }),
      // a failed batch also exercises the sequential fallback
      multicallBalance: () => null,
      balance: () => 5n,
      onCall: blockTag => blockTags.push(blockTag)
    })
    const stubbed = globalThis.fetch
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      if (String(input).includes('thegraph.com')) discovery = String(init!.body)
      return stubbed(input, init)
    })

    const result = await new UniswapExtractor(logger, options).extract(Chain.BASE)

    // one discovery request returns the pools together with their block
    expect(discovery).toContain('_meta')
    // multicall, two sequential V3 reads and the V4 PoolManager
    expect(blockTags).toEqual(Array(4).fill(numberToHex(30_000_000)))
    expect(result).toMatchObject({ tvl: 15n, blockNumber: 30_000_000 })
  })
})
