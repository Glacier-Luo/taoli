// 共享类型、映射表、API 调用函数
// 被 index.ts（监控）和 recorder.ts（记录）共同使用

// ============================================================
// 类型定义
// ============================================================

export interface AssetMapping {
  name: string
  category: "stock" | "commodity" | "index" | "forex" | "crypto"
  tier?: 1 | 2 | 3  // 套利优先级
  asterdex?: string
  tradexyz?: string       // Hyperliquid universe name（如 "AAPL"、"GOOGL"、"PLATINUM"），REST API 需加 "xyz:" 前缀
  ostium?: string
}

export interface PriceData {
  bid: number
  ask: number
  mid: number
  timestamp: number
}

export interface PlatformPrices {
  asterdex?: PriceData
  tradexyz?: PriceData
  ostium?: PriceData
}

export interface OrderBookLevel {
  price: number
  quantity: number
}

export interface OrderBookData {
  bids: OrderBookLevel[]
  asks: OrderBookLevel[]
  timestamp: number
}

export interface VwapPriceData extends PriceData {
  vwapBid: number
  vwapAsk: number
  bidDepthQty: number
  askDepthQty: number
}

export interface FundingData {
  fundingRate: number           // 当前 funding rate（per interval）
  fundingIntervalHours: number  // 结算周期（小时），AsterDEX 因资产而异（1/2/4/8h），Trade.xyz 统一 1h
  oraclePrice: number           // 预言机价格
  openInterest: number          // 未平仓合约量
}

export type Platform = "asterdex" | "tradexyz" | "ostium"

// ============================================================
// 重合市场映射表
// ============================================================

export const ALL_ASSET_MAPPINGS: readonly AssetMapping[] = [
  // === 三方重合: AsterDex + Trade.xyz + Ostium ===
  { name: "AAPL",   category: "stock",     asterdex: "AAPLUSDT",   tradexyz: "AAPL",      ostium: "AAPL" },
  { name: "AMZN",   category: "stock",     asterdex: "AMZNUSDT",   tradexyz: "AMZN",      ostium: "AMZN" },
  { name: "GOOG",   category: "stock",     tier: 2, asterdex: "GOOGLUSDT",  tradexyz: "GOOGL",     ostium: "GOOG" },
  { name: "MSFT",   category: "stock",     asterdex: "MSFTUSDT",   tradexyz: "MSFT",      ostium: "MSFT" },
  { name: "MSTR",   category: "stock",     tier: 3, asterdex: "MSTRUSDT",   tradexyz: "MSTR",      ostium: "MSTR" },
  { name: "TSLA",   category: "stock",     asterdex: "TSLAUSDT",   tradexyz: "TSLA",      ostium: "TSLA" },
  { name: "NVDA",   category: "stock",     tier: 3, asterdex: "NVDAUSDT",   tradexyz: "NVDA",      ostium: "NVDA" },
  { name: "HOOD",   category: "stock",     tier: 3, asterdex: "HOODUSDT",   tradexyz: "HOOD",      ostium: "HOOD" },
  { name: "GOLD",   category: "commodity", asterdex: "XAUUSDT",    tradexyz: "GOLD",      ostium: "XAU" },
  { name: "SILVER", category: "commodity", tier: 3, asterdex: "XAGUSDT",    tradexyz: "SILVER",    ostium: "XAG" },
  { name: "PLAT",   category: "commodity", tier: 3, asterdex: "XPTUSDT",    tradexyz: "PLATINUM",  ostium: "XPT" },
  { name: "PALL",   category: "commodity", tier: 2, asterdex: "XPDUSDT",    tradexyz: "PALLADIUM", ostium: "XPD" },
  { name: "COPPER", category: "commodity", asterdex: "XCUUSDT",    tradexyz: "COPPER",    ostium: "HG" },
  { name: "CL",     category: "commodity", tier: 1, asterdex: "CLUSDT",     tradexyz: "CL",        ostium: "CL" },
  { name: "SPX",    category: "index",                             tradexyz: "SP500",     ostium: "SPX" },

  // === AsterDex + Trade.xyz 重合 ===
  { name: "INTC",   category: "stock",     asterdex: "INTCUSDT",   tradexyz: "INTC" },
  { name: "EWY",    category: "index",     asterdex: "EWYUSDT",    tradexyz: "EWY" },
  { name: "NATGAS", category: "commodity", tier: 2, asterdex: "NATGASUSDT", tradexyz: "NATGAS" },

  // === Trade.xyz + Ostium 重合 ===
  { name: "AMD",    category: "stock",                             tradexyz: "AMD",       ostium: "AMD" },
  { name: "BABA",   category: "stock",                             tradexyz: "BABA",      ostium: "BABA" },
  { name: "COIN",   category: "stock",                             tradexyz: "COIN",      ostium: "COIN" },
  { name: "COST",   category: "stock",                             tradexyz: "COST",      ostium: "COST" },
  { name: "CRCL",   category: "stock",                             tradexyz: "CRCL",      ostium: "CRCL" },
  { name: "META",   category: "stock",                             tradexyz: "META",      ostium: "META" },
  { name: "NFLX",   category: "stock",                             tradexyz: "NFLX",      ostium: "NFLX" },
  { name: "ORCL",   category: "stock",                             tradexyz: "ORCL",      ostium: "ORCL" },
  { name: "PLTR",   category: "stock",                             tradexyz: "PLTR",      ostium: "PLTR" },
  { name: "RIVN",   category: "stock",                             tradexyz: "RIVN",      ostium: "RIVN" },
  { name: "BRENT",  category: "commodity",                         tradexyz: "BRENTOIL",  ostium: "BRENT" },
] as const

// 一二三级套利资产
export const TRACKED_ASSETS = ALL_ASSET_MAPPINGS.filter((m) => m.tier != null) as readonly AssetMapping[]

// ============================================================
// API 端点
// ============================================================

export const ASTERDEX_BASE = "https://fapi.asterdex.com"
export const HYPERLIQUID_API = "https://api.hyperliquid.xyz/info"
export const OSTIUM_API = "https://metadata-backend.ostium.io/PricePublish/latest-prices"

// ============================================================
// AsterDex API
// ============================================================

export interface AsterdexPrecision {
  readonly tickSize: number    // 价格最小变动单位（如 0.01）
  readonly stepSize: number    // 数量最小变动单位（如 0.0001）
  readonly priceDp: number     // 价格小数位数
  readonly sizeDp: number      // 数量小数位数
}

let _asterdexPrecisionCache: Map<string, AsterdexPrecision> | null = null
let _asterdexPrecisionCacheTime = 0
const PRECISION_CACHE_TTL_MS = 3_600_000 // 1 小时过期

export function decimalPlaces(x: number): number {
  if (!x || !isFinite(x)) return 0
  const s = x.toString()
  if (s.includes("e-")) {
    return parseInt(s.split("e-")[1]!)
  }
  const dot = s.indexOf(".")
  return dot < 0 ? 0 : s.length - dot - 1
}

export async function fetchAsterdexPrecision(): Promise<Map<string, AsterdexPrecision>> {
  if (_asterdexPrecisionCache && _asterdexPrecisionCache.size > 0
    && Date.now() - _asterdexPrecisionCacheTime < PRECISION_CACHE_TTL_MS) {
    return _asterdexPrecisionCache
  }

  const cache = new Map<string, AsterdexPrecision>()
  try {
    const res = await fetch(`${ASTERDEX_BASE}/fapi/v1/exchangeInfo`)
    if (res.ok) {
      const data = await res.json() as {
        symbols: Array<{
          symbol: string
          filters: Array<{ filterType: string; tickSize?: string; stepSize?: string }>
        }>
      }
      for (const sym of data.symbols) {
        const priceFilter = sym.filters.find(f => f.filterType === "PRICE_FILTER")
        const lotFilter = sym.filters.find(f => f.filterType === "LOT_SIZE")
        const tickSize = parseFloat(priceFilter?.tickSize ?? "0.01")
        const stepSize = parseFloat(lotFilter?.stepSize ?? "0.0001")
        cache.set(sym.symbol, {
          tickSize,
          stepSize,
          priceDp: decimalPlaces(tickSize),
          sizeDp: decimalPlaces(stepSize),
        })
      }
    }
  } catch { /* 获取失败不更新缓存 */ }

  if (cache.size > 0) {
    _asterdexPrecisionCache = cache
    _asterdexPrecisionCacheTime = Date.now()
  }
  return _asterdexPrecisionCache ?? cache
}

export async function fetchAsterdexBookTickers(symbols: string[]): Promise<Map<string, PriceData>> {
  const results = new Map<string, PriceData>()

  const responses = await Promise.allSettled(
    symbols.map(async (symbol) => {
      const res = await fetch(`${ASTERDEX_BASE}/fapi/v1/ticker/bookTicker?symbol=${symbol}`)
      if (!res.ok) return null
      const data = await res.json()
      return { symbol, data }
    })
  )

  for (const result of responses) {
    if (result.status === "fulfilled" && result.value) {
      const { symbol, data } = result.value
      const d = data as { bidPrice: string; askPrice: string; time?: number }
      const bid = parseFloat(d.bidPrice)
      const ask = parseFloat(d.askPrice)
      if (!isNaN(bid) && !isNaN(ask) && bid > 0 && ask > 0) {
        results.set(symbol, {
          bid,
          ask,
          mid: (bid + ask) / 2,
          timestamp: d.time ?? Date.now(),
        })
      }
    }
  }

  return results
}

export async function fetchAsterdexDepth(symbol: string, limit: number = 20): Promise<OrderBookData | null> {
  try {
    const res = await fetch(`${ASTERDEX_BASE}/fapi/v1/depth?symbol=${symbol}&limit=${limit}`)
    if (!res.ok) return null

    const data = await res.json() as {
      bids: [string, string][]
      asks: [string, string][]
      E: number
    }

    return {
      bids: data.bids.map(([px, qty]) => ({ price: parseFloat(px), quantity: parseFloat(qty) })),
      asks: data.asks.map(([px, qty]) => ({ price: parseFloat(px), quantity: parseFloat(qty) })),
      timestamp: data.E ?? Date.now(),
    }
  } catch { return null }
}

/**
 * AsterDEX 资金费率结算周期缓存
 * 从 /bapi/ 端点批量获取，因为 premiumIndex 不含 fundingIntervalHours
 * AsterDEX 的结算周期因资产而异：CL/EWY/NATGAS=1h, XAU/XAG=4h, 股票类=8h
 */
let _asterFundingIntervalCache: Map<string, number> | null = null
let _asterFundingIntervalCacheTime = 0
const FUNDING_INTERVAL_CACHE_TTL_MS = 3_600_000 // 1 小时过期

export async function fetchAsterdexFundingIntervals(): Promise<Map<string, number>> {
  // 缓存有效且有内容时直接返回
  if (_asterFundingIntervalCache && _asterFundingIntervalCache.size > 0
    && Date.now() - _asterFundingIntervalCacheTime < FUNDING_INTERVAL_CACHE_TTL_MS) {
    return _asterFundingIntervalCache
  }

  const cache = new Map<string, number>()
  try {
    const res = await fetch("https://www.asterdex.com/bapi/futures/v1/public/future/common/real-time-funding-rate")
    if (res.ok) {
      const data = await res.json() as { data: Array<{ symbol: string; fundingIntervalHours: number }> }
      for (const item of (data.data ?? data as unknown as Array<{ symbol: string; fundingIntervalHours: number }>)) {
        if (item.symbol && item.fundingIntervalHours) {
          cache.set(item.symbol, item.fundingIntervalHours)
        }
      }
    }
  } catch {
    // 获取失败：不更新缓存，下次重试
  }
  // 只有成功获取到数据才更新缓存
  if (cache.size > 0) {
    _asterFundingIntervalCache = cache
    _asterFundingIntervalCacheTime = Date.now()
  }
  // 返回新数据或旧缓存（旧缓存可能过期但总比空好）
  return _asterFundingIntervalCache ?? cache
}

/** 清除缓存（用于测试） */
export function clearAsterdexFundingIntervalCache(): void {
  _asterFundingIntervalCache = null
  _asterFundingIntervalCacheTime = 0
}

export async function fetchAsterdexFunding(symbol: string): Promise<FundingData | null> {
  try {
    const res = await fetch(`${ASTERDEX_BASE}/fapi/v1/premiumIndex?symbol=${symbol}`)
    if (!res.ok) return null

    const data = await res.json() as {
      symbol: string
      lastFundingRate: string
      markPrice: string
      indexPrice: string
      interestRate: string
    }

    // 获取该资产的结算周期，默认 8h（保守，不高估 FR 收入）
    const intervals = await fetchAsterdexFundingIntervals()
    const intervalHours = intervals.get(symbol) ?? 8

    return {
      fundingRate: parseFloat(data.lastFundingRate),
      fundingIntervalHours: intervalHours,
      oraclePrice: parseFloat(data.indexPrice),
      openInterest: 0, // premiumIndex 不含 OI，另取
    }
  } catch { return null }
}

export async function fetchAsterdexOpenInterest(symbol: string): Promise<number> {
  try {
    const res = await fetch(`${ASTERDEX_BASE}/fapi/v1/openInterest?symbol=${symbol}`)
    if (!res.ok) return 0
    const data = await res.json() as { openInterest: string }
    return parseFloat(data.openInterest)
  } catch { return 0 }
}

// ============================================================
// Trade.xyz (Hyperliquid) API
// ============================================================

export interface TradeXyzAssetData {
  price: PriceData
  funding: FundingData
  szDecimals: number  // 数量精度（小数位数）
}

export async function fetchTradeXyzMeta(): Promise<Map<string, TradeXyzAssetData>> {
  const results = new Map<string, TradeXyzAssetData>()
  try {
    const res = await fetch(HYPERLIQUID_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs", dex: "xyz" }),
    })

    if (!res.ok) return results

    const [meta, assetCtxs] = await res.json() as [
      { universe: Array<{ name: string; szDecimals: number }> },
      Array<{
        markPx: string
        midPx: string | null
        oraclePx: string
        funding: string
        openInterest: string
      }>
    ]

    for (let i = 0; i < meta.universe.length; i++) {
      const asset = meta.universe[i]!
      const ctx = assetCtxs[i]
      if (!ctx) continue
      const mid = ctx.midPx ? parseFloat(ctx.midPx) : parseFloat(ctx.markPx)

      if (!isNaN(mid) && mid > 0) {
        results.set(asset.name, {
          price: { bid: mid, ask: mid, mid, timestamp: Date.now() },
          funding: {
            fundingRate: parseFloat(ctx.funding),
            fundingIntervalHours: 1, // Trade.xyz (Hyperliquid) 统一 1h 结算
            oraclePrice: parseFloat(ctx.oraclePx),
            openInterest: parseFloat(ctx.openInterest),
          },
          szDecimals: asset.szDecimals,
        })
      }
    }
  } catch { /* JSON 解析失败等 — 返回空 Map */ }
  return results
}

export async function fetchTradeXyzL2Book(coin: string): Promise<OrderBookData | null> {
  try {
    const res = await fetch(HYPERLIQUID_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "l2Book", coin }),
    })

    if (!res.ok) return null

    const data = await res.json() as {
      levels: Array<Array<{ px: string; sz: string; n: number }>>
    }

    const rawBids = data.levels[0] ?? []
    const rawAsks = data.levels[1] ?? []

    if (!rawBids.length || !rawAsks.length) return null

    return {
      bids: rawBids.map((l) => ({ price: parseFloat(l.px), quantity: parseFloat(l.sz) })),
      asks: rawAsks.map((l) => ({ price: parseFloat(l.px), quantity: parseFloat(l.sz) })),
      timestamp: Date.now(),
    }
  } catch { return null }
}

export function orderBookToPriceData(book: OrderBookData): PriceData {
  const bid = book.bids[0]?.price ?? 0
  const ask = book.asks[0]?.price ?? 0
  return { bid, ask, mid: (bid + ask) / 2, timestamp: book.timestamp }
}

// ============================================================
// Ostium API
// ============================================================

export interface OstiumPriceEntry {
  bid: number
  ask: number
  mid: number
  timestamp: number
  isMarketOpen: boolean
}

export async function fetchOstiumPrices(): Promise<Map<string, PriceData>> {
  const all = await fetchOstiumPricesRaw()
  const results = new Map<string, PriceData>()
  for (const [key, entry] of all) {
    if (!entry.isMarketOpen) continue
    results.set(key, {
      bid: entry.bid,
      ask: entry.ask,
      mid: entry.mid,
      timestamp: entry.timestamp,
    })
  }
  return results
}

/** 返回所有 Ostium 价格（包含市场关闭状态） */
export async function fetchOstiumPricesRaw(): Promise<Map<string, OstiumPriceEntry>> {
  const results = new Map<string, OstiumPriceEntry>()
  try {
    const res = await fetch(OSTIUM_API)
    if (!res.ok) return results

    const data = await res.json() as Array<{
      from: string
      to: string
      bid: number
      mid: number
      ask: number
      isMarketOpen: boolean
      timestampSeconds: number
    }>

    for (const item of data) {
      results.set(item.from, {
        bid: item.bid,
        ask: item.ask,
        mid: item.mid,
        timestamp: item.timestampSeconds * 1000,
        isMarketOpen: item.isMarketOpen,
      })
    }
  } catch { /* JSON 解析失败等 — 返回空 Map */ }
  return results
}

// ============================================================
// VWAP 计算
// ============================================================

const DEFAULT_MIN_NOTIONAL_USD = 5000 // 默认最小有效名义价值

/**
 * 根据资产价格自适应计算最小名义价值阈值
 * 低价资产（如 NATGAS ~$2.87）用 20 档可能凑不到 $5000，降低阈值
 */
function adaptiveMinNotional(topPrice: number): number {
  if (topPrice < 10) return 500       // NATGAS 等低价品种
  if (topPrice < 100) return 2000     // 中低价品种
  return DEFAULT_MIN_NOTIONAL_USD     // 默认 $5000
}

/**
 * 从订单簿计算 VWAP，如果 top-of-book 数量不够，则累加更深层级
 */
export function computeVwap(
  levels: OrderBookLevel[],
  minNotional?: number,
): { vwap: number; totalQty: number } {
  if (levels.length === 0) return { vwap: 0, totalQty: 0 }
  if (minNotional === undefined) {
    minNotional = adaptiveMinNotional(levels[0]!.price)
  }

  let totalNotional = 0
  let totalQty = 0

  for (const level of levels) {
    const notional = level.price * level.quantity
    totalNotional += notional
    totalQty += level.quantity

    if (totalNotional >= minNotional) break
  }

  const vwap = totalQty > 0 ? totalNotional / totalQty : levels[0]!.price
  return { vwap, totalQty }
}

export function orderBookToVwapPriceData(book: OrderBookData): VwapPriceData {
  const bestBid = book.bids[0]?.price ?? 0
  const bestAsk = book.asks[0]?.price ?? 0
  const bidVwap = computeVwap(book.bids)
  const askVwap = computeVwap(book.asks)

  return {
    bid: bestBid,
    ask: bestAsk,
    mid: (bestBid + bestAsk) / 2,
    timestamp: book.timestamp,
    vwapBid: bidVwap.vwap,
    vwapAsk: askVwap.vwap,
    bidDepthQty: bidVwap.totalQty,
    askDepthQty: askVwap.totalQty,
  }
}
