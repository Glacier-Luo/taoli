// AsterDEX REST API 交易客户端
// 类 Binance 风格 API，HMAC-SHA256 签名
// 参考：docs/平台对接文档.md §1

import { createHmac } from "node:crypto"
import { ASTERDEX_BASE } from "./shared"

// ============================================================
// 类型
// ============================================================

export interface AsterdexOrderParams {
  readonly symbol: string
  readonly side: "BUY" | "SELL"
  readonly type: "MARKET" | "LIMIT"
  readonly quantity: string
  readonly price?: string           // LIMIT 单必须
  readonly timeInForce?: "GTC" | "IOC"
  readonly reduceOnly?: boolean
}

export interface AsterdexOrderResult {
  readonly orderId: number
  readonly status: string         // NEW / FILLED / PARTIALLY_FILLED / CANCELED / REJECTED
  readonly executedQty: string
  readonly avgPrice: string
  readonly cumQuote: string
  readonly side: string
  readonly type: string
}

export interface AsterdexPosition {
  readonly symbol: string
  readonly positionAmt: string     // 正=多头, 负=空头
  readonly entryPrice: string
  readonly unrealizedProfit: string
  readonly leverage: string
  readonly marginType: string
  readonly liquidationPrice: string
}

export interface AsterdexAccountInfo {
  readonly totalMarginBalance: string
  readonly availableBalance: string
  readonly totalUnrealizedProfit: string
}

// ============================================================
// 客户端
// ============================================================

export class AsterdexClient {
  private readonly apiKey: string
  private readonly secretKey: string

  constructor(apiKey: string, secretKey: string) {
    this.apiKey = apiKey
    this.secretKey = secretKey
  }

  // ── 签名 ──

  private sign(queryString: string): string {
    return createHmac("sha256", this.secretKey)
      .update(queryString)
      .digest("hex")
  }

  private buildSignedParams(params: Record<string, string | number | boolean>): string {
    const withTimestamp = { ...params, recvWindow: 10_000, timestamp: Date.now() }
    const qs = Object.entries(withTimestamp)
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join("&")
    const signature = this.sign(qs)
    return `${qs}&signature=${signature}`
  }

  // ── HTTP 请求 ──

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    params: Record<string, string | number | boolean> = {},
    signed: boolean = false,
  ): Promise<T> {
    let url: string
    let body: string | undefined
    const headers: Record<string, string> = {
      "X-MBX-APIKEY": this.apiKey,
    }

    if (signed) {
      const qs = this.buildSignedParams(params)
      if (method === "GET" || method === "DELETE") {
        url = `${ASTERDEX_BASE}${path}?${qs}`
      } else {
        // M2: POST 只调用一次 buildSignedParams，复用同一个签名
        url = `${ASTERDEX_BASE}${path}`
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        body = qs
      }
    } else {
      const qs = Object.entries(params)
        .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
        .join("&")
      url = qs ? `${ASTERDEX_BASE}${path}?${qs}` : `${ASTERDEX_BASE}${path}`
    }

    const res = await fetch(url, {
      method,
      headers,
      body,
    })

    if (!res.ok) {
      const text = await res.text()
      throw new Error(`AsterDEX ${method} ${path} failed (${res.status}): ${text}`)
    }

    return await res.json() as T
  }

  // ── 交易 ──

  async placeOrder(order: AsterdexOrderParams): Promise<AsterdexOrderResult> {
    const params: Record<string, string | number | boolean> = {
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      quantity: order.quantity,
    }
    if (order.price !== undefined) params.price = order.price
    if (order.timeInForce !== undefined) params.timeInForce = order.timeInForce
    if (order.reduceOnly !== undefined) params.reduceOnly = order.reduceOnly

    return await this.request<AsterdexOrderResult>("POST", "/fapi/v1/order", params, true)
  }

  async cancelOrder(symbol: string, orderId: number): Promise<void> {
    await this.request("DELETE", "/fapi/v1/order", { symbol, orderId }, true)
  }

  async getOrder(symbol: string, orderId: number): Promise<AsterdexOrderResult> {
    return await this.request<AsterdexOrderResult>("GET", "/fapi/v1/order", { symbol, orderId }, true)
  }

  async getOpenOrders(symbol?: string): Promise<AsterdexOrderResult[]> {
    const params: Record<string, string> = {}
    if (symbol) params.symbol = symbol
    return await this.request<AsterdexOrderResult[]>("GET", "/fapi/v1/openOrders", params, true)
  }

  // ── 账户 ──

  async getPositions(symbol?: string): Promise<AsterdexPosition[]> {
    const params: Record<string, string> = {}
    if (symbol) params.symbol = symbol
    const raw = await this.request<AsterdexPosition[]>("GET", "/fapi/v2/positionRisk", params, true)
    // 过滤无仓位的条目
    return raw.filter(p => parseFloat(p.positionAmt) !== 0)
  }

  async getAccountInfo(): Promise<AsterdexAccountInfo> {
    const raw = await this.request<Record<string, unknown>>("GET", "/fapi/v4/account", {}, true)
    return {
      totalMarginBalance: String(raw.totalMarginBalance ?? "0"),
      availableBalance: String(raw.availableBalance ?? "0"),
      totalUnrealizedProfit: String(raw.totalUnrealizedProfit ?? "0"),
    }
  }

  // ── 配置 ──

  async setLeverage(symbol: string, leverage: number): Promise<void> {
    await this.request("POST", "/fapi/v1/leverage", { symbol, leverage }, true)
  }

  async setMarginType(symbol: string, marginType: "ISOLATED" | "CROSSED"): Promise<void> {
    try {
      await this.request("POST", "/fapi/v1/marginType", { symbol, marginType }, true)
    } catch (err) {
      // 已经是目标类型时 API 会报错，忽略
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes("No need to change margin type")) throw err
    }
  }
}
