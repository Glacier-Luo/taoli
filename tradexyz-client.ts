// Trade.xyz (Hyperliquid L1) 交易客户端
// 封装 @nktkas/hyperliquid SDK
// 参考：docs/平台对接文档.md §2

import { ExchangeClient, InfoClient, HttpTransport } from "@nktkas/hyperliquid"
import { privateKeyToAccount } from "viem/accounts"

// ============================================================
// 类型
// ============================================================

export interface TradeXyzOrderParams {
  readonly coin: string        // Hyperliquid universe name，如 "CL"
  readonly isBuy: boolean
  readonly price: string       // 限价
  readonly size: string        // 数量
  readonly reduceOnly: boolean
  readonly orderType: "Gtc" | "Ioc"
}

export interface TradeXyzOrderResult {
  readonly status: "filled" | "resting" | "error"
  readonly oid?: number
  readonly filledSize?: string
  readonly avgPrice?: string
  readonly error?: string
}

export interface TradeXyzPosition {
  readonly coin: string
  readonly size: string         // 正=多头, 负=空头
  readonly entryPrice: string
  readonly unrealizedPnl: string
  readonly leverage: number
  readonly leverageType: "isolated" | "cross"
}

export interface TradeXyzAccountInfo {
  readonly accountValue: string
  readonly withdrawable: string
}

// ============================================================
// 客户端
// ============================================================

export class TradeXyzClient {
  private readonly exchange: ExchangeClient
  private readonly info: InfoClient
  private readonly walletAddress: string
  private assetIndexMap: Map<string, number> = new Map()
  private initialized = false

  constructor(privateKey: `0x${string}`) {
    const wallet = privateKeyToAccount(privateKey)
    const transport = new HttpTransport()

    this.info = new InfoClient({ transport })
    this.exchange = new ExchangeClient({ transport, wallet })
    this.walletAddress = wallet.address
  }

  // ── 初始化：加载 XYZ asset index 映射 ──

  async initialize(): Promise<void> {
    const meta = await this.info.meta({ dex: "xyz" })
    this.assetIndexMap = new Map()
    for (let i = 0; i < meta.universe.length; i++) {
      const asset = meta.universe[i]!
      this.assetIndexMap.set(asset.name, i)
    }
    this.initialized = true
  }

  private getAssetIndex(coin: string): number {
    if (!this.initialized) throw new Error("TradeXyzClient not initialized — call initialize() first")
    const idx = this.assetIndexMap.get(coin)
    if (idx === undefined) throw new Error(`Unknown XYZ asset: ${coin} — not in universe`)
    return idx
  }

  // ── 交易 ──

  async placeOrder(params: TradeXyzOrderParams): Promise<TradeXyzOrderResult> {
    const assetIndex = this.getAssetIndex(params.coin)

    const result = await this.exchange.order({
      orders: [{
        a: assetIndex,
        b: params.isBuy,
        p: params.price,
        s: params.size,
        r: params.reduceOnly,
        t: { limit: { tif: params.orderType } },
      }],
      grouping: "na",
    })

    const status = result.response.data.statuses[0]
    if (!status) return { status: "error", error: "No status returned" }

    if (typeof status === "string") {
      // "waitingForFill" | "waitingForTrigger"
      return { status: "resting" }
    }

    if ("filled" in status) {
      return {
        status: "filled",
        oid: status.filled.oid,
        filledSize: status.filled.totalSz,
        avgPrice: status.filled.avgPx,
      }
    }

    if ("resting" in status) {
      return {
        status: "resting",
        oid: status.resting.oid,
      }
    }

    // error case
    return { status: "error", error: "error" in status ? (status as { error: string }).error : "Unknown" }
  }

  async cancelOrder(coin: string, orderId: number): Promise<void> {
    const assetIndex = this.getAssetIndex(coin)
    await this.exchange.cancel({
      cancels: [{ a: assetIndex, o: orderId }],
    })
  }

  // ── 账户 ──

  async getPositions(): Promise<TradeXyzPosition[]> {
    const state = await this.info.clearinghouseState({
      user: this.walletAddress,
      dex: "xyz",
    })

    return state.assetPositions
      .filter(ap => parseFloat(ap.position.szi) !== 0)
      .map(ap => ({
        coin: ap.position.coin,
        size: ap.position.szi,
        entryPrice: ap.position.entryPx,
        unrealizedPnl: ap.position.unrealizedPnl,
        leverage: Number(ap.position.leverage.value),
        leverageType: ap.position.leverage.type,
      }))
  }

  async getAccountInfo(): Promise<TradeXyzAccountInfo> {
    const state = await this.info.clearinghouseState({
      user: this.walletAddress,
      dex: "xyz",
    })

    return {
      accountValue: state.marginSummary.accountValue,
      withdrawable: state.withdrawable,
    }
  }

  // ── 配置 ──

  async setLeverage(coin: string, leverage: number, isCross: boolean = false): Promise<void> {
    const assetIndex = this.getAssetIndex(coin)
    await this.exchange.updateLeverage({
      asset: assetIndex,
      isCross,
      leverage,
    })
  }

  // ── 辅助 ──

  getWalletAddress(): string {
    return this.walletAddress
  }
}
