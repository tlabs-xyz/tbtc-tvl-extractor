import { BaseExtractor } from '../base.js'
import { Chain, ExtractionResult, ExtractionSource } from '../../types/index.js'
import { createPublicClient, parseAbi, getAddress } from 'viem'
import { mainnet } from 'viem/chains'
import { CHAIN_CONFIGS, createEvmHttpTransport, getConfiguredRpcEndpoints } from '../../config/chains.js'
import { GEARBOX_TBTC_POOLS } from './config.js'

const POOL_V3_ABI = parseAbi([
  'function totalAssets() view returns (uint256)',
  'function asset() view returns (address)'
])

export class GearboxExtractor extends BaseExtractor {
  readonly protocolName = 'Gearbox'
  readonly supportedChains = [Chain.ETHEREUM]
  readonly source = ExtractionSource.RPC

  async extract(chain: Chain): Promise<ExtractionResult> {
    return this.withRetry(
      () => this.extractViaRpc(chain),
      `Gearbox extraction for ${chain}`
    )
  }

  private async extractViaRpc(chain: Chain): Promise<ExtractionResult> {
    const pools = GEARBOX_TBTC_POOLS[chain]
    const chainConfig = CHAIN_CONFIGS[chain]

    if (!pools || pools.length === 0) {
      throw new Error(`Gearbox not configured for chain: ${chain}`)
    }

    const client = createPublicClient({
      chain: mainnet,
      transport: createEvmHttpTransport(chain, this.options.timeout ?? 10000)
    })

    // Every configured pool is required: an invalid address or a failed read throws.
    const addresses = pools.map(p => getAddress(p.address))

    let totalTvl = 0n

    try {
      const results = await client.multicall({
        contracts: addresses.map(addr => ({
          address: addr,
          abi: POOL_V3_ABI,
          functionName: 'totalAssets'
        })),
        allowFailure: false
      })
      for (const totalAssets of results) {
        totalTvl += totalAssets as bigint
      }
    } catch (error) {
      this.logger.warn(
        { chain, error: error instanceof Error ? error.message : String(error) },
        'Gearbox multicall failed; falling back to sequential reads'
      )
      for (const addr of addresses) {
        totalTvl += await client.readContract({
          address: addr,
          abi: POOL_V3_ABI,
          functionName: 'totalAssets'
        })
      }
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
