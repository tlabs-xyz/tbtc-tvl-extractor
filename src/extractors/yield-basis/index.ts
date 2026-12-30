import { BaseExtractor } from '../base.js'
import { Chain, ExtractionResult, ExtractionSource } from '../../types/index.js'
import { createPublicClient, parseAbi, getAddress, type Address } from 'viem'
import { mainnet } from 'viem/chains'
import { TBTC_ADDRESSES } from '../../config/index.js'
import { CHAIN_CONFIGS, createEvmHttpTransport, getConfiguredRpcEndpoints } from '../../config/chains.js'
import { YIELD_BASIS_FACTORY } from './config.js'

const FACTORY_ABI = parseAbi([
  'function market_count() view returns (uint256)',
  'function markets(uint256) view returns (address asset, address cryptopool, address amm, address vault, uint256 A, uint256 fee)'
])

const CRYPTOPOOL_ABI = parseAbi([
  'function balances(uint256) view returns (uint256)',
  'function coins(uint256) view returns (address)'
])

const ERC20_ABI = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function totalSupply() view returns (uint256)'
])

type MarketTuple = readonly [Address, Address, Address, Address, bigint, bigint]
const MARKET_DISCOVERY_BATCH = 250
const MAX_MARKETS = 5000n

export class YieldBasisExtractor extends BaseExtractor {
  readonly protocolName = 'Yield Basis'
  readonly supportedChains = [Chain.ETHEREUM]
  readonly source = ExtractionSource.RPC

  async extract(chain: Chain): Promise<ExtractionResult> {
    return this.withRetry(
      () => this.extractViaRpc(chain),
      `Yield Basis extraction for ${chain}`
    )
  }

  private async extractViaRpc(chain: Chain): Promise<ExtractionResult> {
    const factoryAddress = YIELD_BASIS_FACTORY[chain]
    const tbtcAddress = TBTC_ADDRESSES[chain]
    const chainConfig = CHAIN_CONFIGS[chain]

    if (!factoryAddress) {
      throw new Error(`Yield Basis factory not configured for chain: ${chain}`)
    }

    const client = createPublicClient({
      chain: mainnet,
      transport: createEvmHttpTransport(chain, this.options.timeout ?? 10000)
    })

    const checksummedFactory = getAddress(factoryAddress)
    const checksummedTbtc = getAddress(tbtcAddress)

    const marketCount = await client.readContract({
      address: checksummedFactory,
      abi: FACTORY_ABI,
      functionName: 'market_count'
    })
    if (marketCount > MAX_MARKETS) {
      throw new Error(`Yield Basis market_count too large: ${marketCount.toString()}`)
    }
    const marketCountNum = Number(marketCount)

    // Every market must be read: an unread one could hold tBTC.
    const tbtcMarkets: { cryptopool: Address; amm: Address }[] = []
    for (let i = 0; i < marketCountNum; i += MARKET_DISCOVERY_BATCH) {
      const size = Math.min(MARKET_DISCOVERY_BATCH, marketCountNum - i)
      const contracts = Array.from({ length: size }, (_, offset) => ({
        address: checksummedFactory,
        abi: FACTORY_ABI,
        functionName: 'markets' as const,
        args: [BigInt(i + offset)] as const
      }))
      let markets: MarketTuple[]
      try {
        markets = await client.multicall({ contracts, allowFailure: false }) as unknown as MarketTuple[]
      } catch (error) {
        this.logger.warn(
          { chain, error: error instanceof Error ? error.message : String(error), batchSize: size },
          'Yield Basis market discovery multicall failed; falling back to sequential reads'
        )
        markets = []
        for (const contract of contracts) {
          markets.push(await client.readContract(contract) as unknown as MarketTuple)
        }
      }

      for (const [asset, cryptopool, amm] of markets) {
        if (getAddress(asset).toLowerCase() !== checksummedTbtc.toLowerCase()) {
          continue
        }
        tbtcMarkets.push({
          cryptopool: getAddress(cryptopool),
          amm: getAddress(amm)
        })
      }
    }

    let totalTvl = 0n

    for (const { cryptopool, amm } of tbtcMarkets) {
      const reads = await client.multicall({
        contracts: [
          {
            address: cryptopool,
            abi: ERC20_ABI,
            functionName: 'balanceOf',
            args: [amm]
          },
          {
            address: cryptopool,
            abi: ERC20_ABI,
            functionName: 'totalSupply'
          },
          {
            address: cryptopool,
            abi: CRYPTOPOOL_ABI,
            functionName: 'coins',
            args: [0n]
          },
          {
            address: cryptopool,
            abi: CRYPTOPOOL_ABI,
            functionName: 'coins',
            args: [1n]
          },
          {
            address: cryptopool,
            abi: CRYPTOPOOL_ABI,
            functionName: 'coins',
            args: [2n]
          },
          {
            address: cryptopool,
            abi: CRYPTOPOOL_ABI,
            functionName: 'balances',
            args: [0n]
          },
          {
            address: cryptopool,
            abi: CRYPTOPOOL_ABI,
            functionName: 'balances',
            args: [1n]
          },
          {
            address: cryptopool,
            abi: CRYPTOPOOL_ABI,
            functionName: 'balances',
            args: [2n]
          }
        ],
        allowFailure: true
      })

      const bal0 = reads[0]
      const bal1 = reads[1]
      if (bal0.status !== 'success' || bal1.status !== 'success') {
        throw new Error(`Yield Basis LP balance or totalSupply unavailable for ${cryptopool}`)
      }

      const ammLpBalance = bal0.result as bigint
      const lpTotalSupply = bal1.result as bigint

      if (lpTotalSupply === 0n || ammLpBalance === 0n) continue

      // coins(2) reverts on two-coin pools, so only the tBTC slot is required.
      const tbtcIdx = [0, 1, 2].find(coinIdx => {
        const coinR = reads[2 + coinIdx]
        return coinR.status === 'success' &&
          getAddress(coinR.result as Address).toLowerCase() === checksummedTbtc.toLowerCase()
      })
      const balR = tbtcIdx === undefined ? undefined : reads[5 + tbtcIdx]
      if (balR?.status !== 'success') {
        throw new Error(`Yield Basis tBTC pool balance unavailable for ${cryptopool}`)
      }

      totalTvl += (ammLpBalance * (balR.result as bigint)) / lpTotalSupply
    }

    const blockNumber = await client.getBlockNumber()

    return {
      protocol: this.protocolName,
      chain,
      tvl: totalTvl,
      timestamp: new Date(),
      blockNumber: Number(blockNumber),
      metadata: { source: this.source, endpoint: chainConfig.rpcUrl, endpoints: getConfiguredRpcEndpoints(chain) }
    }
  }
}
