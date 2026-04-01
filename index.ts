// 链上美股/大宗商品 跨平台套利实时监控
// 平台: AsterDex, Trade.xyz (Hyperliquid), Ostium

import {
  type AssetMapping,
  type PriceData,
  type PlatformPrices,
  ALL_ASSET_MAPPINGS,
  fetchAsterdexBookTickers,
  fetchTradeXyzMeta,
  fetchTradeXyzL2Book,
  fetchOstiumPrices,
  orderBookToPriceData,
} from "./shared"

// ============================================================
// 套利检测
// ============================================================

interface ArbitrageOpportunity {
  asset: string
  category: string
  buyPlatform: string
  sellPlatform: string
  buyPrice: number
  sellPrice: number
  spread: number
  spreadPct: number
  timestamp: Date
}

function detectArbitrage(
  asset: AssetMapping,
  prices: PlatformPrices,
  minSpreadPct: number = 0.05,
): ArbitrageOpportunity[] {
  const opportunities: ArbitrageOpportunity[] = []
  const platforms: [string, PriceData][] = Object.entries(prices).filter(
    (entry): entry is [string, PriceData] =>
      entry[1] !== undefined && entry[1].bid !== entry[1].ask, // 排除 bid===ask 的 meta fallback 数据
  )

  for (let i = 0; i < platforms.length; i++) {
    for (let j = 0; j < platforms.length; j++) {
      if (i === j) continue

      const [buyPlatform, buyData] = platforms[i]!
      const [sellPlatform, sellData] = platforms[j]!

      const spread = sellData.bid - buyData.ask
      const spreadPct = (spread / buyData.ask) * 100

      if (spreadPct >= minSpreadPct) {
        opportunities.push({
          asset: asset.name,
          category: asset.category,
          buyPlatform,
          sellPlatform,
          buyPrice: buyData.ask,
          sellPrice: sellData.bid,
          spread,
          spreadPct,
          timestamp: new Date(),
        })
      }
    }
  }

  return opportunities
}

// ============================================================
// 展示
// ============================================================

function formatPrice(price: number, decimals: number = 2): string {
  return price.toFixed(decimals)
}

function printPriceTable(allPrices: Map<string, PlatformPrices>) {
  console.log("\n" + "=".repeat(120))
  console.log(`  跨平台价格监控  |  ${new Date().toLocaleString("zh-CN")}`)
  console.log("=".repeat(120))
  console.log(
    "资产".padEnd(10) +
    "类型".padEnd(12) +
    "AsterDex Bid/Ask".padEnd(28) +
    "Trade.xyz Bid/Ask".padEnd(28) +
    "Ostium Bid/Ask".padEnd(28) +
    "最大价差%",
  )
  console.log("-".repeat(120))

  for (const mapping of ALL_ASSET_MAPPINGS) {
    const prices = allPrices.get(mapping.name)
    if (!prices) continue

    const hasPrices = prices.asterdex || prices.tradexyz || prices.ostium
    if (!hasPrices) continue

    const aster = prices.asterdex
      ? `${formatPrice(prices.asterdex.bid)} / ${formatPrice(prices.asterdex.ask)}`
      : "---"
    const trade = prices.tradexyz
      ? `${formatPrice(prices.tradexyz.bid)} / ${formatPrice(prices.tradexyz.ask)}`
      : "---"
    const ostm = prices.ostium
      ? `${formatPrice(prices.ostium.bid)} / ${formatPrice(prices.ostium.ask)}`
      : "---"

    // 用 bid/ask 计算最大可执行价差，与 detectArbitrage 保持一致
    const platformData: PriceData[] = []
    if (prices.asterdex) platformData.push(prices.asterdex)
    if (prices.tradexyz) platformData.push(prices.tradexyz)
    if (prices.ostium) platformData.push(prices.ostium)

    let maxSpreadPct = 0
    for (let pi = 0; pi < platformData.length; pi++) {
      for (let pj = 0; pj < platformData.length; pj++) {
        if (pi === pj) continue
        const sellBid = platformData[pi]!.bid
        const buyAsk = platformData[pj]!.ask
        if (buyAsk > 0) {
          const pct = ((sellBid - buyAsk) / buyAsk) * 100
          if (pct > maxSpreadPct) maxSpreadPct = pct
        }
      }
    }

    const spreadColor = maxSpreadPct >= 0.1 ? "\x1b[31m" : maxSpreadPct >= 0.05 ? "\x1b[33m" : "\x1b[32m"
    const reset = "\x1b[0m"

    console.log(
      mapping.name.padEnd(10) +
      mapping.category.padEnd(12) +
      aster.padEnd(28) +
      trade.padEnd(28) +
      ostm.padEnd(28) +
      `${spreadColor}${maxSpreadPct.toFixed(4)}%${reset}`,
    )
  }
}

function printOpportunities(opportunities: ArbitrageOpportunity[]) {
  if (opportunities.length === 0) {
    console.log("\n\x1b[33m  暂无套利机会（阈值 > 0.05%）\x1b[0m\n")
    return
  }

  const sorted = [...opportunities].sort((a, b) => b.spreadPct - a.spreadPct)

  console.log("\n\x1b[31m" + "!".repeat(80))
  console.log(`  发现 ${sorted.length} 个套利机会！`)
  console.log("!".repeat(80) + "\x1b[0m\n")

  for (const opp of sorted) {
    console.log(
      `  \x1b[1m${opp.asset}\x1b[0m (${opp.category})` +
      `  |  买入@${opp.buyPlatform}: ${opp.buyPrice.toFixed(4)}` +
      `  →  卖出@${opp.sellPlatform}: ${opp.sellPrice.toFixed(4)}` +
      `  |  价差: $${opp.spread.toFixed(4)} (\x1b[31m${opp.spreadPct.toFixed(4)}%\x1b[0m)`,
    )
  }
  console.log()
}

// ============================================================
// 主循环
// ============================================================

const POLL_INTERVAL_MS = 5_000
const MIN_SPREAD_PCT = 0.05

async function fetchAllPrices(): Promise<Map<string, PlatformPrices>> {
  const allPrices = new Map<string, PlatformPrices>()

  const asterdexSymbols = ALL_ASSET_MAPPINGS
    .filter((m) => m.asterdex)
    .map((m) => m.asterdex!)

  const tradexyzCoins = ALL_ASSET_MAPPINGS
    .filter((m) => m.tradexyz)
    .map((m) => m.tradexyz!)

  // 并行: AsterDex bookTicker + Trade.xyz meta(fallback) + Trade.xyz L2Book + Ostium
  const [asterdexMap, tradexyzMeta, bookResults, ostiumMap] = await Promise.all([
    fetchAsterdexBookTickers(asterdexSymbols),
    fetchTradeXyzMeta(),
    Promise.allSettled(
      tradexyzCoins.map(async (coin) => {
        const book = await fetchTradeXyzL2Book(coin)
        return { coin, book }
      }),
    ),
    fetchOstiumPrices(),
  ])

  const tradexyzDetailedMap = new Map<string, PriceData>()
  for (const result of bookResults) {
    if (result.status === "fulfilled" && result.value.book) {
      tradexyzDetailedMap.set(
        result.value.coin,
        orderBookToPriceData(result.value.book),
      )
    }
  }

  for (const mapping of ALL_ASSET_MAPPINGS) {
    const prices: PlatformPrices = {}

    if (mapping.asterdex) {
      const p = asterdexMap.get(mapping.asterdex)
      if (p) prices.asterdex = p
    }

    if (mapping.tradexyz) {
      const detailed = tradexyzDetailedMap.get(mapping.tradexyz)
      const metaData = tradexyzMeta.get(mapping.tradexyz)
      prices.tradexyz = detailed ?? metaData?.price
    }

    if (mapping.ostium) {
      const p = ostiumMap.get(mapping.ostium)
      if (p) prices.ostium = p
    }

    allPrices.set(mapping.name, prices)
  }

  return allPrices
}

async function runMonitor() {
  console.log("\x1b[36m")
  console.log("╔══════════════════════════════════════════════════════════════╗")
  console.log("║       链上美股/大宗商品 跨平台套利监控                      ║")
  console.log("║  平台: AsterDex | Trade.xyz (Hyperliquid) | Ostium         ║")
  console.log(`║  监控 ${ALL_ASSET_MAPPINGS.length} 个重合资产 | 轮询间隔 ${POLL_INTERVAL_MS / 1000}s           ║`)
  console.log(`║  套利阈值: ${MIN_SPREAD_PCT}%                                          ║`)
  console.log("╚══════════════════════════════════════════════════════════════╝")
  console.log("\x1b[0m")

  let round = 0

  while (true) {
    round++
    const startTime = Date.now()

    try {
      const allPrices = await fetchAllPrices()

      const allOpportunities: ArbitrageOpportunity[] = []
      for (const mapping of ALL_ASSET_MAPPINGS) {
        const prices = allPrices.get(mapping.name)
        if (!prices) continue
        allOpportunities.push(...detectArbitrage(mapping, prices, MIN_SPREAD_PCT))
      }

      console.clear()
      console.log(`\x1b[90m[轮次 #${round}] 数据获取耗时: ${Date.now() - startTime}ms\x1b[0m`)

      printPriceTable(allPrices)
      printOpportunities(allOpportunities)

      let activeCount = 0
      for (const [, prices] of allPrices) {
        if (prices.asterdex || prices.tradexyz || prices.ostium) activeCount++
      }
      console.log(`\x1b[90m活跃资产: ${activeCount}/${ALL_ASSET_MAPPINGS.length} | 下次刷新: ${POLL_INTERVAL_MS / 1000}s\x1b[0m`)
    } catch (err) {
      console.error("\x1b[31m获取价格失败:\x1b[0m", err)
    }

    await Bun.sleep(POLL_INTERVAL_MS)
  }
}

runMonitor()
