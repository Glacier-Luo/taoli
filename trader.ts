// 跨平台永续合约套利交易器
// AsterDEX × Trade.xyz 纯 Taker 模式
// 支持 DRY_RUN 模拟和 net_3d / spread_only 两种入场策略

import {
  type AssetMapping,
  type OrderBookData,
  type VwapPriceData,
  type FundingData,
  type AsterdexPrecision,
  type TradeXyzAssetData,
  TRACKED_ASSETS,
  fetchAsterdexDepth,
  fetchAsterdexFunding,
  fetchAsterdexOpenInterest,
  fetchAsterdexPrecision,
  fetchTradeXyzMeta,
  fetchTradeXyzL2Book,
  fetchOstiumPricesRaw,
  orderBookToVwapPriceData,
} from "./shared"
import { loadConfig, STRATEGY, type TradingConfig } from "./config"
import { AsterdexClient } from "./asterdex-client"
import { TradeXyzClient } from "./tradexyz-client"
import {
  PositionManager,
  type ExitTrigger,
  type EntryTrigger,
  type Scenario,
  type TradeDirection,
  type Position,
} from "./position-manager"
import { createLogger, type Logger } from "./logger"

let log: Logger = createLogger("trader") // 默认值，runTrader() 中根据 dryRun 重新初始化

// ============================================================
// 信号类型
// ============================================================

interface MarketSnapshot {
  readonly asset: AssetMapping
  readonly asterVwap: VwapPriceData
  readonly asterFunding: FundingData
  readonly tradeVwap: VwapPriceData
  readonly tradeFunding: FundingData
  readonly isMarketOpen: boolean  // M1: Ostium 提供的市场开放状态
}

interface ArbitrageSignal {
  readonly asset: AssetMapping
  readonly direction: TradeDirection
  readonly execSpreadPct: number          // 可执行价差（VWAP bid/ask）
  readonly dailyFr: number               // 日 FR 收入 $
  readonly scenario: Scenario
  readonly net3dTotal: number             // 3 天估算净利 $
  readonly trigger: EntryTrigger
  // 执行价格
  readonly asterBuyPrice: number          // VWAP ask
  readonly asterSellPrice: number         // VWAP bid
  readonly tradeBuyPrice: number
  readonly tradeSellPrice: number
}

// ============================================================
// 场景分类（8 种情景矩阵）
// ============================================================

export function classifyScenario(
  spreadPositive: boolean,
  asterSide: 1 | -1,
  asterFr: number,
  tradeFr: number,
): { scenario: Scenario; skip: boolean; needsFrVerify: boolean } {
  // 费率符号约定：正值 = 多头付给空头
  // 对每腿来说：side × fr > 0 表示「我在付钱」
  const asterPays = asterSide * asterFr > 0
  const tradePays = (-asterSide) * tradeFr > 0  // trade side 相反

  if (spreadPositive) {
    // 空 Aster + 多 Trade
    if (!asterPays && !tradePays) return { scenario: "①", skip: false, needsFrVerify: false }
    if (!asterPays && tradePays)  return { scenario: "②", skip: false, needsFrVerify: false }
    if (asterPays && !tradePays)  return { scenario: "③", skip: false, needsFrVerify: true }
    return { scenario: "④", skip: true, needsFrVerify: false }
  } else {
    // 多 Aster + 空 Trade
    if (!asterPays && !tradePays) return { scenario: "⑤", skip: false, needsFrVerify: false }
    if (asterPays && !tradePays)  return { scenario: "⑥", skip: false, needsFrVerify: true }
    if (!asterPays && tradePays)  return { scenario: "⑦", skip: false, needsFrVerify: false }
    return { scenario: "⑧", skip: true, needsFrVerify: false }
  }
}

/**
 * 计算 daily_fr（日费率收入，$）
 * 每腿贡献 = -fr × side × (24 / intervalHours) × notional
 * AsterDEX 结算周期因资产而异（1/4/8h），Trade.xyz 统一 1h
 */
export function computeDailyFr(
  asterFr: number,
  tradeFr: number,
  asterSide: 1 | -1,
  asterIntervalHours: number,
  tradeIntervalHours: number,
): number {
  if (asterIntervalHours <= 0 || tradeIntervalHours <= 0) return 0
  const tradeSide = -asterSide as 1 | -1
  const asterDaily = -asterFr * asterSide * (24 / asterIntervalHours)
  const tradeDaily = -tradeFr * tradeSide * (24 / tradeIntervalHours)
  return (asterDaily + tradeDaily) * STRATEGY.notional
}

// ============================================================
// 精度缓存（由 fetchMarketSnapshots 更新）
// ============================================================

// AsterDEX: symbol → { priceDp, sizeDp }
const asterPrecisionCache = new Map<string, AsterdexPrecision>()
// Trade.xyz: coin → szDecimals
const tradeSzDecimalsCache = new Map<string, number>()

/** 根据缓存获取价格小数位数，默认 2 */
function getAsterPriceDp(symbol: string): number {
  return asterPrecisionCache.get(symbol)?.priceDp ?? 2
}
/** 根据缓存获取数量小数位数，默认 4 */
function getAsterSizeDp(symbol: string): number {
  return asterPrecisionCache.get(symbol)?.sizeDp ?? 4
}
/** 根据缓存获取 Trade.xyz 数量小数位数，默认 4 */
function getTradeSzDecimals(coin: string): number {
  return tradeSzDecimalsCache.get(coin) ?? 4
}
/** Hyperliquid 价格精度：5 位有效数字 */
export function toSigFigs(price: number, sigFigs: number = 5): string {
  if (!price || !isFinite(price)) return "0"
  return Number(price.toPrecision(sigFigs)).toString()
}

// ============================================================
// 信号检测
// ============================================================

async function fetchMarketSnapshots(config: TradingConfig): Promise<MarketSnapshot[]> {
  const snapshots: MarketSnapshot[] = []

  // 筛选同时有 asterdex + tradexyz 的资产（如指定 activeAssets 则只交易这些）
  const assetSet = config.activeAssets.length > 0 ? new Set(config.activeAssets) : null
  const eligible = TRACKED_ASSETS.filter(a => a.asterdex && a.tradexyz && (!assetSet || assetSet.has(a.name)))

  // 并行获取数据（用 allSettled 防止单资产失败导致全部丢失）
  const [tradeMetaResult, ostiumResult, asterPrecisionResult, ...asterSettled] = await Promise.allSettled([
    fetchTradeXyzMeta(),
    fetchOstiumPricesRaw(),
    fetchAsterdexPrecision(),
    ...eligible.map(async asset => {
      const [book, funding, oi] = await Promise.all([
        fetchAsterdexDepth(asset.asterdex!, 20),
        fetchAsterdexFunding(asset.asterdex!),
        fetchAsterdexOpenInterest(asset.asterdex!),
      ])
      return { asset, book, funding, oi }
    }),
  ])

  // tradeMeta 失败则整轮跳过
  if (tradeMetaResult.status === "rejected") {
    log("ERROR", `Trade.xyz meta 获取失败: ${tradeMetaResult.reason instanceof Error ? tradeMetaResult.reason.message : tradeMetaResult.reason}`)
    return snapshots
  }
  const tradeMeta = tradeMetaResult.value

  // 更新精度缓存
  if (asterPrecisionResult.status === "fulfilled") {
    for (const [k, v] of asterPrecisionResult.value) asterPrecisionCache.set(k, v)
  }
  for (const [coin, data] of tradeMeta) tradeSzDecimalsCache.set(coin, data.szDecimals)

  // Ostium 市场开放状态（失败时返回空 Map，不阻塞主流程）
  const ostiumPrices = ostiumResult.status === "fulfilled"
    ? ostiumResult.value
    : new Map<string, import("./shared").OstiumPriceEntry>()

  const asterResults: { asset: AssetMapping; book: OrderBookData | null; funding: FundingData | null; oi: number }[] = []
  let asterFailCount = 0
  for (let i = 0; i < asterSettled.length; i++) {
    const r = asterSettled[i]!
    if (r.status === "fulfilled") {
      asterResults.push(r.value)
    } else {
      asterFailCount++
    }
  }
  if (asterFailCount > 0) {
    log("WARN", `AsterDEX ${asterFailCount}/${asterSettled.length} 资产数据获取失败`)
  }

  // 并行获取 Trade.xyz L2Book
  const tradeBooks = await Promise.allSettled(
    eligible.map(async asset => {
      const book = await fetchTradeXyzL2Book(`xyz:${asset.tradexyz!}`)
      return { asset, book }
    }),
  )

  const tradeBookMap = new Map<string, VwapPriceData>()
  let tradeBookFailCount = 0
  for (const result of tradeBooks) {
    if (result.status === "fulfilled" && result.value.book) {
      tradeBookMap.set(result.value.asset.name, orderBookToVwapPriceData(result.value.book))
    } else if (result.status === "rejected") {
      tradeBookFailCount++
    }
  }
  if (tradeBookFailCount > 0) {
    log("WARN", `Trade.xyz ${tradeBookFailCount}/${tradeBooks.length} 资产 L2Book 获取失败`)
  }

  const asterNoBookAssets: string[] = []
  const tradeNoBookAssets: string[] = []
  for (const asterResult of asterResults) {
    const { asset, book, funding, oi } = asterResult
    if (!book) { asterNoBookAssets.push(asset.name); continue }

    const asterVwap = orderBookToVwapPriceData(book)
    const tradeVwap = tradeBookMap.get(asset.name)
    if (!tradeVwap) { tradeNoBookAssets.push(asset.name); continue }

    const tradeFundingData = tradeMeta.get(asset.tradexyz!)
    const asterFunding: FundingData = {
      fundingRate: funding?.fundingRate ?? 0,
      fundingIntervalHours: funding?.fundingIntervalHours ?? 8, // 默认 8h（保守）
      oraclePrice: funding?.oraclePrice ?? 0,
      openInterest: oi,
    }
    const tradeFunding: FundingData = tradeFundingData?.funding ?? {
      fundingRate: 0,
      fundingIntervalHours: 1, // Trade.xyz 统一 1h
      oraclePrice: 0,
      openInterest: 0,
    }

    // M1: 从 Ostium 获取市场开放状态
    // 有 Ostium 映射的资产直接查询；无映射的商品类资产（几乎 24/7）默认开放；
    // 无映射的股票/指数类资产保守处理，默认闭市
    let isMarketOpen = true
    if (asset.ostium) {
      const ostiumEntry = ostiumPrices.get(asset.ostium)
      isMarketOpen = ostiumEntry?.isMarketOpen ?? false
    } else if (asset.category === "stock" || asset.category === "index") {
      // 无 Ostium 数据源的股票/指数，无法确认市场状态，保守默认闭市
      isMarketOpen = false
    }

    snapshots.push({ asset, asterVwap, asterFunding, tradeVwap, tradeFunding, isMarketOpen })
  }

  if (asterNoBookAssets.length > 0) {
    log("WARN", `AsterDEX orderbook 为空: [${asterNoBookAssets.join(", ")}]`)
  }
  if (tradeNoBookAssets.length > 0) {
    log("WARN", `Trade.xyz orderbook 为空: [${tradeNoBookAssets.join(", ")}]`)
  }
  if (snapshots.length === 0 && eligible.length > 0) {
    log("WARN", `无有效 snapshot | eligible=${eligible.length} asterOK=${asterResults.length} asterFail=${asterFailCount} asterNoBook=[${asterNoBookAssets}] tradeNoBook=[${tradeNoBookAssets}]`)
  }

  return snapshots
}

function detectSignals(
  snapshots: readonly MarketSnapshot[],
  config: TradingConfig,
  activeAssets: ReadonlySet<string>,
): ArbitrageSignal[] {
  const signals: ArbitrageSignal[] = []

  for (const snap of snapshots) {
    // 跳过已有持仓的资产
    if (activeAssets.has(snap.asset.name)) continue

    // M1: 闭市时跳过股票类资产（orderbook 极薄，VWAP 不可靠，可能产生虚假信号）
    if (!snap.isMarketOpen && (snap.asset.category === "stock" || snap.asset.category === "index")) continue

    const { asterVwap, tradeVwap, asterFunding, tradeFunding } = snap

    // 跳过无价格数据的资产
    if (asterVwap.mid === 0 || tradeVwap.mid === 0) continue

    // 可执行价差（VWAP bid/ask — 实际跨越 bid-ask 后的真实价差）
    const execSpreadAsterHigh = tradeVwap.vwapAsk > 0
      ? (asterVwap.vwapBid - tradeVwap.vwapAsk) / tradeVwap.vwapAsk * 100
      : 0
    const execSpreadTradeHigh = asterVwap.vwapAsk > 0
      ? (tradeVwap.vwapBid - asterVwap.vwapAsk) / asterVwap.vwapAsk * 100
      : 0

    // 确定方向和可执行价差
    let direction: TradeDirection
    let execSpreadPct: number

    if (execSpreadAsterHigh > execSpreadTradeHigh) {
      direction = "long_trade_short_aster"
      execSpreadPct = execSpreadAsterHigh
    } else {
      direction = "long_aster_short_trade"
      execSpreadPct = execSpreadTradeHigh
    }

    if (!(execSpreadPct > 0)) continue // NaN 也会被过滤

    // 场景分类
    const asterSide: 1 | -1 = direction === "long_aster_short_trade" ? 1 : -1
    const asterFr = asterFunding.fundingRate
    const tradeFr = tradeFunding.fundingRate

    // spreadPositive 应与 direction 一致：
    // long_trade_short_aster 意味着 aster 价高（spread > 0）
    // long_aster_short_trade 意味着 trade 价高（spread < 0）
    const spreadPositive = direction === "long_trade_short_aster"

    const { scenario, skip, needsFrVerify } = classifyScenario(
      spreadPositive, asterSide, asterFr, tradeFr,
    )
    if (skip) continue // ④⑧

    // daily_fr（考虑各平台不同结算周期）
    const dailyFr = computeDailyFr(
      asterFr, tradeFr, asterSide,
      asterFunding.fundingIntervalHours, tradeFunding.fundingIntervalHours,
    )

    // ③⑥ 需验证 daily_fr > 0
    if (needsFrVerify && dailyFr <= 0) continue

    // 计算 net_3d_total（用可执行价差，非 mid 价差）
    const spreadIncome = execSpreadPct / 100 * STRATEGY.notional
    const net3dTotal = spreadIncome + dailyFr * STRATEGY.frHoldDays - STRATEGY.roundTripFee

    // 入场判断
    let trigger: EntryTrigger | null = null

    if (config.entryMode === "net_3d") {
      if (net3dTotal >= STRATEGY.targetB && execSpreadPct >= STRATEGY.targetBMinSpreadPct) {
        trigger = "target_b"
      } else if (net3dTotal >= STRATEGY.targetA) {
        trigger = "target_a"
      }
    } else {
      // spread_only 模式
      if (execSpreadPct >= STRATEGY.spreadOnlyEntry) {
        trigger = "spread_only"
      }
    }

    if (!trigger) continue

    signals.push({
      asset: snap.asset,
      direction,
      execSpreadPct,
      dailyFr,
      scenario,
      net3dTotal,
      trigger,
      asterBuyPrice: asterVwap.vwapAsk,
      asterSellPrice: asterVwap.vwapBid,
      tradeBuyPrice: tradeVwap.vwapAsk,
      tradeSellPrice: tradeVwap.vwapBid,
    })
  }

  // 按 net_3d 降序，优先执行最优信号
  return signals.sort((a, b) => b.net3dTotal - a.net3dTotal)
}

// ============================================================
// 开仓执行
// ============================================================

async function executeEntry(
  signal: ArbitrageSignal,
  asterdex: AsterdexClient | null,
  tradexyz: TradeXyzClient | null,
  positions: PositionManager,
  config: TradingConfig,
): Promise<void> {
  const { asset, direction } = signal

  // M3: 余额预检 — 在下单前检查双平台可用余额，避免单腿失败触发回滚
  if (!config.dryRun) {
    try {
      const [asterAccount, tradeAccount] = await Promise.all([
        asterdex!.getAccountInfo(),
        tradexyz!.getAccountInfo(),
      ])
      const asterAvailable = parseFloat(asterAccount.availableBalance)
      const tradeAvailable = parseFloat(tradeAccount.withdrawable)
      const requiredMargin = STRATEGY.margin

      if (!Number.isFinite(asterAvailable) || !Number.isFinite(tradeAvailable)) {
        log("WARN",
          `${asset.name} 余额数据异常，跳过开仓` +
          ` | Aster: ${asterAccount.availableBalance} | Trade: ${tradeAccount.withdrawable}`,
        )
        return
      }

      if (asterAvailable < requiredMargin || tradeAvailable < requiredMargin) {
        console.log(
          `\x1b[33m[SKIP]\x1b[0m ${asset.name} 余额不足，跳过开仓` +
          ` | Aster 可用: $${asterAvailable.toFixed(2)}` +
          ` | Trade 可用: $${tradeAvailable.toFixed(2)}` +
          ` | 需要: $${requiredMargin}/腿`,
        )
        return
      }
    } catch (err) {
      log("WARN", `${asset.name} 余额查询失败，继续下单: ${err instanceof Error ? err.message : err}`)
    }
  }

  // 计算数量：$100 名义 / 当前价格（精度从平台 API 获取）
  const asterPrice = direction === "long_aster_short_trade" ? signal.asterBuyPrice : signal.asterSellPrice
  const tradePrice = direction === "long_aster_short_trade" ? signal.tradeSellPrice : signal.tradeBuyPrice
  if (!Number.isFinite(asterPrice) || asterPrice <= 0 || !Number.isFinite(tradePrice) || tradePrice <= 0) {
    log("ERROR", `${asset.name} 执行价格无效: asterPrice=${asterPrice}, tradePrice=${tradePrice}，跳过开仓`)
    return
  }
  const asterSizeDp = getAsterSizeDp(asset.asterdex!)
  const tradeSizeDp = getTradeSzDecimals(asset.tradexyz!)
  const asterQty = (STRATEGY.notional / asterPrice).toFixed(asterSizeDp)
  const tradeQty = (STRATEGY.notional / tradePrice).toFixed(tradeSizeDp)

  // 创建仓位记录
  const pos = positions.createPosition({
    asset: asset.name,
    trigger: signal.trigger,
    scenario: signal.scenario,
    direction,
    spreadPct: signal.execSpreadPct,
    dailyFr: signal.dailyFr,
    net3d: signal.net3dTotal,
    dryRun: config.dryRun,
    asterSymbol: asset.asterdex!,
    tradeSymbol: asset.tradexyz!,
  })

  log("ENTRY",
    `${config.dryRun ? "[DRY_RUN] " : ""}` +
    `${asset.name} ${signal.scenario} ${signal.trigger}` +
    ` | exec_spread: ${signal.execSpreadPct.toFixed(4)}%` +
    ` | daily_fr: $${signal.dailyFr.toFixed(4)}` +
    ` | net_3d: $${signal.net3dTotal.toFixed(4)}`,
  )

  if (config.dryRun) {
    // DRY_RUN：模拟成交
    positions.updateLegFill(pos.id, "asterdex", {
      orderId: 0,
      price: asterPrice,
      size: parseFloat(asterQty),
    })
    positions.updateLegFill(pos.id, "tradexyz", {
      orderId: 0,
      price: tradePrice,
      size: parseFloat(tradeQty),
    })
    positions.activatePosition(pos.id)
    log("ENTRY",
      `DRY_RUN: Aster ${direction === "long_aster_short_trade" ? "BUY" : "SELL"} ${asterQty} @ $${asterPrice.toFixed(2)}` +
      ` | Trade ${direction === "long_aster_short_trade" ? "SELL" : "BUY"} ${tradeQty} @ $${tradePrice.toFixed(2)}`,
    )
    return
  }

  // 实盘：并行下单（LIMIT IOC + 3% 滑点保护，避免 MARKET 单在薄 orderbook 上极端成交）
  const asterSide = direction === "long_aster_short_trade" ? "BUY" as const : "SELL" as const
  const tradeIsBuy = direction === "long_aster_short_trade" ? false : true
  const asterPriceDp = getAsterPriceDp(asset.asterdex!)
  const asterLimitPrice = (asterSide === "BUY"
    ? asterPrice * (1 + 0.03)
    : asterPrice * (1 - 0.03)
  ).toFixed(asterPriceDp)

  const [asterResult, tradeResult] = await Promise.allSettled([
    asterdex!.placeOrder({
      symbol: asset.asterdex!,
      side: asterSide,
      type: "LIMIT",
      quantity: asterQty,
      price: asterLimitPrice,
      timeInForce: "IOC",
    }),
    tradexyz!.placeOrder({
      coin: asset.tradexyz!,
      isBuy: tradeIsBuy,
      // IOC 加 3% 滑点缓冲，防止价格微动导致不成交
      price: toSigFigs(tradeIsBuy
        ? tradePrice * (1 + 0.03)
        : tradePrice * (1 - 0.03)),
      size: tradeQty,
      reduceOnly: false,
      orderType: "Ioc",
    }),
  ])

  const asterOk = asterResult.status === "fulfilled"
    && (asterResult.value.status === "FILLED" || asterResult.value.status === "PARTIALLY_FILLED")
    && parseFloat(asterResult.value.executedQty) > 0
  const tradeOk = tradeResult.status === "fulfilled" && tradeResult.value.status === "filled"

  if (asterOk && tradeOk) {
    // 双成功 — 校验关键成交字段，防止 NaN 污染仓位记录
    const asterFill = asterResult.value
    const tradeFill = tradeResult.value
    const asterFillPrice = parseFloat(asterFill.avgPrice)
    const asterFillSize = parseFloat(asterFill.executedQty)
    const tradeFillPrice = parseFloat(tradeFill.avgPrice ?? "")
    const tradeFillSize = parseFloat(tradeFill.filledSize ?? "")

    const asterDataOk = Number.isFinite(asterFillPrice) && asterFillPrice > 0
      && Number.isFinite(asterFillSize) && asterFillSize > 0
    const tradeDataOk = tradeFill.oid != null
      && Number.isFinite(tradeFillPrice) && tradeFillPrice > 0
      && Number.isFinite(tradeFillSize) && tradeFillSize > 0

    if (!asterDataOk || !tradeDataOk) {
      log("CRITICAL",
        `${asset.name} 双腿已在交易所成交但数据解析异常，存在孤儿仓位需手动平仓！` +
        ` Aster(price=${asterFill.avgPrice}, qty=${asterFill.executedQty})` +
        ` Trade(oid=${tradeFill.oid}, price=${tradeFill.avgPrice}, size=${tradeFill.filledSize})`,
      )
      positions.markFailed(pos.id, `Fill data invalid (orphan positions on exchange!): asterDataOk=${asterDataOk}, tradeDataOk=${tradeDataOk}`)
      return
    }

    positions.updateLegFill(pos.id, "asterdex", {
      orderId: asterFill.orderId,
      price: asterFillPrice,
      size: asterFillSize,
    })
    positions.updateLegFill(pos.id, "tradexyz", {
      orderId: tradeFill.oid,
      price: tradeFillPrice,
      size: tradeFillSize,
    })
    positions.activatePosition(pos.id)
    log("ENTRY", `✓ 双腿成交 Aster @ $${asterFill.avgPrice} | Trade @ $${tradeFill.avgPrice}`)
  } else if (asterOk && !tradeOk) {
    // Aster 成功，Trade 失败 → 回滚 Aster
    log("ERROR", `✗ Trade 腿失败，回滚 Aster`)
    const reason = tradeResult.status === "rejected"
      ? tradeResult.reason?.message ?? "rejected"
      : tradeResult.value.error ?? "not filled"
    let rollbackStatus = "unknown"
    try {
      const rollbackSide = asterSide === "BUY" ? "SELL" as const : "BUY" as const
      // M4: 使用实际成交价计算回滚限价，无效时 fallback 到信号价格
      const parsedAsterPrice = parseFloat(asterResult.value.avgPrice)
      const actualAsterPrice = Number.isFinite(parsedAsterPrice) && parsedAsterPrice > 0
        ? parsedAsterPrice : asterPrice
      const rollbackPrice = (rollbackSide === "SELL"
        ? actualAsterPrice * (1 - 0.03)
        : actualAsterPrice * (1 + 0.03)
      ).toFixed(asterPriceDp)
      const rollbackResult = await asterdex!.placeOrder({
        symbol: asset.asterdex!,
        side: rollbackSide,
        type: "LIMIT",
        quantity: asterResult.value.executedQty,
        price: rollbackPrice,
        timeInForce: "IOC",
        reduceOnly: true,
      })
      const rollbackQty = parseFloat(rollbackResult.executedQty)
      const originalQty = parseFloat(asterResult.value.executedQty)
      if (rollbackResult.status === "FILLED" && rollbackQty > 0 && Math.abs(rollbackQty - originalQty) / originalQty < 0.01) {
        rollbackStatus = "ok"
      } else if (rollbackResult.status === "FILLED" && rollbackQty > 0) {
        rollbackStatus = `partial(rolled=${rollbackQty}, original=${originalQty})`
        log("CRITICAL", `✗✗ Aster 回滚部分成交！rolled=${rollbackQty} vs original=${originalQty} — 需手动处理`)
      } else {
        rollbackStatus = `incomplete(status=${rollbackResult.status}, qty=${rollbackResult.executedQty})`
        log("CRITICAL", `✗✗ Aster 回滚未完全成交！status=${rollbackResult.status} qty=${rollbackResult.executedQty} — 需手动处理`)
      }
    } catch (rollbackErr) {
      rollbackStatus = `error(${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr})`
      log("CRITICAL", `✗✗ Aster 回滚也失败！需要手动处理 ${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr}`)
    }
    positions.markFailed(pos.id, `Trade leg failed: ${reason} | Aster rollback: ${rollbackStatus}`)
  } else if (!asterOk && tradeOk) {
    // Trade 成功，Aster 失败 → 回滚 Trade
    log("ERROR", `✗ Aster 腿失败，回滚 Trade`)
    const reason = asterResult.status === "rejected"
      ? asterResult.reason?.message ?? "rejected"
      : "not filled"
    let rollbackStatus = "unknown"
    try {
      // M4: 使用实际成交价计算回滚限价，无效时 fallback 到信号价格
      const rollbackIsBuy = !tradeIsBuy
      const parsedTradePrice = parseFloat(tradeResult.value.avgPrice ?? "")
      const actualTradePrice = Number.isFinite(parsedTradePrice) && parsedTradePrice > 0
        ? parsedTradePrice : tradePrice
      const rollbackPrice = toSigFigs(rollbackIsBuy
        ? actualTradePrice * (1 + 0.03)
        : actualTradePrice * (1 - 0.03))
      const rollbackResult = await tradexyz!.placeOrder({
        coin: asset.tradexyz!,
        isBuy: rollbackIsBuy,
        price: rollbackPrice,
        size: tradeResult.value.filledSize!,
        reduceOnly: true,
        orderType: "Ioc",
      })
      const rollbackQty = parseFloat(rollbackResult.filledSize ?? "0")
      const originalQty = parseFloat(tradeResult.value.filledSize ?? "0")
      if (rollbackResult.status === "filled" && rollbackQty > 0 && Math.abs(rollbackQty - originalQty) / originalQty < 0.01) {
        rollbackStatus = "ok"
      } else if (rollbackResult.status === "filled" && rollbackQty > 0) {
        rollbackStatus = `partial(rolled=${rollbackQty}, original=${originalQty})`
        log("CRITICAL", `✗✗ Trade 回滚部分成交！rolled=${rollbackQty} vs original=${originalQty} — 需手动处理`)
      } else {
        rollbackStatus = `incomplete(status=${rollbackResult.status}, error=${rollbackResult.error})`
        log("CRITICAL", `✗✗ Trade 回滚未完全成交！status=${rollbackResult.status} — 需手动处理`)
      }
    } catch (rollbackErr) {
      rollbackStatus = `error(${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr})`
      log("CRITICAL", `✗✗ Trade 回滚也失败！需要手动处理 ${rollbackErr instanceof Error ? rollbackErr.message : rollbackErr}`)
    }
    positions.markFailed(pos.id, `Aster leg failed: ${reason} | Trade rollback: ${rollbackStatus}`)
  } else {
    // 双失败
    const asterReason = asterResult.status === "rejected" ? asterResult.reason?.message : "not filled"
    const tradeReason = tradeResult.status === "rejected" ? tradeResult.reason?.message : "not filled"
    positions.markFailed(pos.id, `Both legs failed: Aster=${asterReason}, Trade=${tradeReason}`)
    log("ERROR", `✗ 双腿均失败`)
  }
}

// ============================================================
// PnL 计算
// ============================================================

/**
 * 根据入场和出场实际成交价计算 PnL
 * 如果 exitPrice 不可用（部分平仓失败），使用入场价估算（PnL=0）
 */
export function computeClosePnl(
  pos: Position,
  asterExitPrice?: number,
  tradeExitPrice?: number,
): { spreadIncome: number; frIncomeActual: number; feePaid: number; netActual: number } {
  const asterEntry = pos.legs.asterdex.fillPrice ?? 0
  const tradeEntry = pos.legs.tradexyz.fillPrice ?? 0
  const asterExit = asterExitPrice ?? asterEntry
  const tradeExit = tradeExitPrice ?? tradeEntry

  // 每腿 PnL = notional × (exit/entry - 1) × side
  const asterPnl = asterEntry > 0
    ? STRATEGY.notional * (asterExit / asterEntry - 1) * pos.legs.asterdex.side
    : 0
  const tradePnl = tradeEntry > 0
    ? STRATEGY.notional * (tradeExit / tradeEntry - 1) * pos.legs.tradexyz.side
    : 0

  const spreadIncome = asterPnl + tradePnl

  // 使用实际时间差计权（首条用开仓时间到首快照的间隔）
  const frIncomeActual = pos.frHistory.reduce((sum, snap, i, arr) => {
    const dtSec = i > 0
      ? Math.max(0, (snap.timestamp - arr[i - 1]!.timestamp) / 1000)
      : Math.max(0, (snap.timestamp - pos.openStartTimestamp) / 1000)
    return sum + snap.dailyFr / 24 / 3600 * dtSec
  }, 0)

  return {
    spreadIncome,
    frIncomeActual,
    feePaid: STRATEGY.roundTripFee,
    netActual: spreadIncome + frIncomeActual - STRATEGY.roundTripFee,
  }
}

// ============================================================
// 平仓执行
// ============================================================

async function executeExit(
  pos: Position,
  trigger: ExitTrigger,
  asterdex: AsterdexClient | null,
  tradexyz: TradeXyzClient | null,
  positions: PositionManager,
  config: TradingConfig,
  snapshot?: MarketSnapshot,
): Promise<void> {
  positions.markClosing(pos.id, trigger)

  log("EXIT",
    `${config.dryRun ? "[DRY_RUN] " : ""}` +
    `${pos.asset} | trigger: ${trigger}` +
    ` | held: ${((Date.now() - pos.openStartTimestamp) / 3_600_000).toFixed(1)}h`,
  )

  if (config.dryRun) {
    // DRY_RUN：用 VWAP 价格模拟平仓（多头卖 vwapBid，空头买 vwapAsk）
    const asterExitPrice = snapshot
      ? (pos.legs.asterdex.side === 1 ? snapshot.asterVwap.vwapBid : snapshot.asterVwap.vwapAsk)
      : undefined
    const tradeExitPrice = snapshot
      ? (pos.legs.tradexyz.side === 1 ? snapshot.tradeVwap.vwapBid : snapshot.tradeVwap.vwapAsk)
      : undefined
    const pnl = computeClosePnl(pos, asterExitPrice, tradeExitPrice)
    positions.closePosition(pos.id, pnl)
    log("EXIT", `DRY_RUN: 模拟平仓完成 | net: $${pnl.netActual.toFixed(4)}`)
    return
  }

  // 实盘：反向平仓
  // M4: 查询平台实际持仓量，防止部分强平后 remainingSize 偏大导致无限重试
  const localAsterSize = pos.legs.asterdex.fillSize
  const localTradeSize = pos.legs.tradexyz.fillSize
  if (!localAsterSize || !localTradeSize) {
    positions.markFailed(pos.id, "Missing fill size for close")
    return
  }

  let asterTotalSize = localAsterSize
  let tradeTotalSize = localTradeSize
  try {
    const [asterPositions, tradePositions] = await Promise.all([
      asterdex!.getPositions(pos.legs.asterdex.symbol),
      tradexyz!.getPositions(),
    ])
    const asterPos = asterPositions.find(p => p.symbol === pos.legs.asterdex.symbol)
    const tradePos = tradePositions.find(p => p.coin === pos.legs.tradexyz.symbol)
    if (asterPos) {
      const actualSize = Math.abs(parseFloat(asterPos.positionAmt))
      if (actualSize === 0) {
        log("WARN", `${pos.asset} Aster 持仓已被完全强平（size=0），跳过平仓`)
        asterTotalSize = 0
      } else if (actualSize < asterTotalSize) {
        log("WARN", `${pos.asset} Aster 实际持仓 ${actualSize} < 本地记录 ${asterTotalSize}，使用实际值`)
        asterTotalSize = actualSize
      }
    } else {
      log("WARN", `${pos.asset} Aster 查无持仓（可能已被完全强平），跳过平仓`)
      asterTotalSize = 0
    }
    if (tradePos) {
      const actualSize = Math.abs(parseFloat(tradePos.size))
      if (actualSize === 0) {
        log("WARN", `${pos.asset} Trade 持仓已被完全强平（size=0），跳过平仓`)
        tradeTotalSize = 0
      } else if (actualSize < tradeTotalSize) {
        log("WARN", `${pos.asset} Trade 实际持仓 ${actualSize} < 本地记录 ${tradeTotalSize}，使用实际值`)
        tradeTotalSize = actualSize
      }
    } else {
      log("WARN", `${pos.asset} Trade 查无持仓（可能已被完全强平），跳过平仓`)
      tradeTotalSize = 0
    }
  } catch (err) {
    log("WARN", `${pos.asset} 平仓前持仓查询失败，使用本地记录: ${err instanceof Error ? err.message : err}`)
  }

  // 双腿都被强平：无需下单，标记为 failed（无法计算准确 PnL）
  if (asterTotalSize === 0 && tradeTotalSize === 0) {
    log("WARN", `${pos.asset} 双腿均已被强平，标记为 failed`)
    positions.markFailed(pos.id, "Both legs liquidated")
    return
  }

  const asterCloseSide = pos.legs.asterdex.side === 1 ? "SELL" as const : "BUY" as const
  const tradeCloseIsBuy = pos.legs.tradexyz.side === -1 // 空头平仓 = 买回
  const closePriceDp = getAsterPriceDp(pos.legs.asterdex.symbol)
  const closeSizeDpAster = getAsterSizeDp(pos.legs.asterdex.symbol)
  const closeSizeDpTrade = getTradeSzDecimals(pos.legs.tradexyz.symbol)

  const SLIPPAGE = 0.03
  const asterCloseEpsilon = 10 ** (-closeSizeDpAster) * 2  // 2 个最小单位
  const tradeCloseEpsilon = 10 ** (-closeSizeDpTrade) * 2
  let asterClosed = asterTotalSize === 0  // 单腿被强平：视为已平仓
  let tradeClosed = tradeTotalSize === 0
  let asterRemainingSize = asterTotalSize
  let tradeRemainingSize = tradeTotalSize
  let asterCloseFillPrice: number | undefined
  let tradeCloseFillPrice: number | undefined
  // 加权平均：累计 notional 和 qty，用于多次部分成交的均价计算
  let asterFillNotional = 0
  let asterFillQty = 0
  let tradeFillNotional = 0
  let tradeFillQty = 0

  for (let attempt = 0; attempt < STRATEGY.maxRetries; attempt++) {
    // H2: 每次重试刷新限价（获取最新 orderbook）
    let asterClosePrice: string
    let tradeClosePrice: string
    if (attempt === 0 && snapshot) {
      // 首次用已有快照
      const tradeRef = tradeCloseIsBuy ? snapshot.tradeVwap.vwapAsk : snapshot.tradeVwap.vwapBid
      tradeClosePrice = toSigFigs(tradeCloseIsBuy ? tradeRef * (1 + SLIPPAGE) : tradeRef * (1 - SLIPPAGE))
      const asterRef = asterCloseSide === "BUY" ? snapshot.asterVwap.vwapAsk : snapshot.asterVwap.vwapBid
      asterClosePrice = (asterCloseSide === "BUY" ? asterRef * (1 + SLIPPAGE) : asterRef * (1 - SLIPPAGE)).toFixed(closePriceDp)
    } else {
      // 重试或无快照：获取最新 orderbook
      const [freshAsterBook, freshTradeBook] = await Promise.allSettled([
        !asterClosed ? fetchAsterdexDepth(pos.legs.asterdex.symbol, 20) : Promise.resolve(null),
        !tradeClosed ? fetchTradeXyzL2Book(`xyz:${pos.legs.tradexyz.symbol}`) : Promise.resolve(null),
      ])
      const asterBook = freshAsterBook.status === "fulfilled" ? freshAsterBook.value : null
      const tradeBook = freshTradeBook.status === "fulfilled" ? freshTradeBook.value : null
      if (asterBook && !asterClosed) {
        const freshVwap = orderBookToVwapPriceData(asterBook)
        const asterRef = asterCloseSide === "BUY" ? freshVwap.vwapAsk : freshVwap.vwapBid
        asterClosePrice = (asterCloseSide === "BUY" ? asterRef * (1 + SLIPPAGE) : asterRef * (1 - SLIPPAGE)).toFixed(closePriceDp)
      } else {
        const fallback = pos.legs.asterdex.fillPrice ?? 0
        asterClosePrice = (asterCloseSide === "BUY" ? fallback * (1 + SLIPPAGE) : fallback * (1 - SLIPPAGE)).toFixed(closePriceDp)
      }
      if (tradeBook && !tradeClosed) {
        const freshVwap = orderBookToVwapPriceData(tradeBook)
        const tradeRef = tradeCloseIsBuy ? freshVwap.vwapAsk : freshVwap.vwapBid
        tradeClosePrice = toSigFigs(tradeCloseIsBuy ? tradeRef * (1 + SLIPPAGE) : tradeRef * (1 - SLIPPAGE))
      } else {
        const fallback = pos.legs.tradexyz.fillPrice ?? 0
        tradeClosePrice = toSigFigs(tradeCloseIsBuy ? fallback * (1 + SLIPPAGE) : fallback * (1 - SLIPPAGE))
      }
    }

    const promises: Promise<unknown>[] = []
    const promiseLabels: string[] = []

    if (!asterClosed) {
      promises.push(
        asterdex!.placeOrder({
          symbol: pos.legs.asterdex.symbol,
          side: asterCloseSide,
          type: "LIMIT",
          quantity: asterRemainingSize.toFixed(closeSizeDpAster),
          price: asterClosePrice,
          timeInForce: "IOC",
          reduceOnly: true,
        }),
      )
      promiseLabels.push("asterdex")
    }

    if (!tradeClosed) {
      promises.push(
        tradexyz!.placeOrder({
          coin: pos.legs.tradexyz.symbol,
          isBuy: tradeCloseIsBuy,
          price: tradeClosePrice,
          size: tradeRemainingSize.toFixed(closeSizeDpTrade),
          reduceOnly: true,
          orderType: "Ioc",
        }),
      )
      promiseLabels.push("tradexyz")
    }

    const results = await Promise.allSettled(promises)

    for (let i = 0; i < results.length; i++) {
      const label = promiseLabels[i]!
      const result = results[i]!
      if (label === "asterdex") {
        if (result.status === "fulfilled") {
          const val = result.value as { status: string; executedQty: string; avgPrice: string }
          const filled = parseFloat(val.executedQty)
          if ((val.status === "FILLED" || val.status === "PARTIALLY_FILLED") && filled > 0) {
            const avgPrice = parseFloat(val.avgPrice)
            if (Number.isFinite(avgPrice) && avgPrice > 0) {
              asterFillNotional += filled * avgPrice
              asterFillQty += filled
            } else {
              log("WARN", `${pos.asset} Aster 平仓成交缺失有效均价 (avgPrice=${val.avgPrice})，不计入均价`)
            }
            asterRemainingSize = Math.max(0, asterRemainingSize - filled)
            // C2: 只有全部平完才标记 closed（容忍精度误差）
            if (asterRemainingSize < asterCloseEpsilon) {
              asterClosed = true
              asterCloseFillPrice = asterFillQty > 0 ? asterFillNotional / asterFillQty : undefined
            }
          }
        }
      } else {
        if (result.status === "fulfilled" && (result.value as { status: string }).status === "filled") {
          const val = result.value as { filledSize?: string; avgPrice?: string }
          const filled = parseFloat(val.filledSize ?? "0")
          if (filled > 0) {
            const avgPrice = parseFloat(val.avgPrice ?? "")
            if (Number.isFinite(avgPrice) && avgPrice > 0) {
              tradeFillNotional += filled * avgPrice
              tradeFillQty += filled
            } else {
              log("WARN", `${pos.asset} Trade 平仓成交缺失有效均价 (avgPrice=${val.avgPrice})，不计入均价`)
            }
            tradeRemainingSize = Math.max(0, tradeRemainingSize - filled)
            if (tradeRemainingSize < tradeCloseEpsilon) {
              tradeClosed = true
              tradeCloseFillPrice = tradeFillQty > 0 ? tradeFillNotional / tradeFillQty : undefined
            }
          }
        }
      }
    }

    if (asterClosed && tradeClosed) {
      const pnl = computeClosePnl(pos, asterCloseFillPrice, tradeCloseFillPrice)
      positions.closePosition(pos.id, pnl)
      log("EXIT", `✓ ${pos.asset} 双腿平仓完成`)
      return
    }

    log("ERROR",
      `✗ 平仓尝试 ${attempt + 1}/${STRATEGY.maxRetries}` +
      ` Aster: ${asterClosed ? "ok" : `remaining ${asterRemainingSize.toFixed(4)}`}` +
      ` | Trade: ${tradeClosed ? "ok" : `remaining ${tradeRemainingSize.toFixed(4)}`}`,
    )

    if (attempt < STRATEGY.maxRetries - 1) {
      await Bun.sleep(STRATEGY.retryDelaysMs[Math.min(attempt, STRATEGY.retryDelaysMs.length - 1)]!)
    }
  }

  // 平仓不完整：回退为 active 状态，下一轮自动重试
  positions.revertToActive(pos.id)
  log("CRITICAL",
    `${pos.asset} 平仓 ${STRATEGY.maxRetries} 次重试后仍不完整，回退 active 下轮重试。` +
    `Aster: ${asterClosed ? "ok" : `剩余 ${asterRemainingSize.toFixed(4)}`} | ` +
    `Trade: ${tradeClosed ? "ok" : `剩余 ${tradeRemainingSize.toFixed(4)}`}`,
  )
}

// ============================================================
// 持仓监控
// ============================================================

async function monitorPositions(
  snapshots: readonly MarketSnapshot[],
  positions: PositionManager,
  asterdex: AsterdexClient | null,
  tradexyz: TradeXyzClient | null,
  config: TradingConfig,
): Promise<void> {
  const activePositions = positions.getActive()
  if (activePositions.length === 0) return

  const snapshotMap = new Map(snapshots.map(s => [s.asset.name, s]))

  for (const pos of activePositions) {
    try {
      const snap = snapshotMap.get(pos.asset)
      if (!snap) {
        console.warn(`\x1b[33m[WARN] ${pos.asset} 本轮无快照数据，跳过监控\x1b[0m`)
        continue
      }

      // H1: 按仓位入场方向计算当前价差（不取 max，确保价差穿越零点时触发收敛退出）
      // long_trade_short_aster 入场时 Aster 价高（asterHigh > 0），收敛时 asterHigh → 0 或变负
      // long_aster_short_trade 入场时 Trade 价高（tradeHigh > 0），收敛时 tradeHigh → 0 或变负
      let currentExecSpreadPct: number
      if (pos.direction === "long_trade_short_aster") {
        currentExecSpreadPct = snap.tradeVwap.vwapAsk > 0
          ? (snap.asterVwap.vwapBid - snap.tradeVwap.vwapAsk) / snap.tradeVwap.vwapAsk * 100
          : 0
      } else {
        currentExecSpreadPct = snap.asterVwap.vwapAsk > 0
          ? (snap.tradeVwap.vwapBid - snap.asterVwap.vwapAsk) / snap.asterVwap.vwapAsk * 100
          : 0
      }

      // 当前 daily_fr（考虑各平台不同结算周期）
      const asterSide = pos.legs.asterdex.side
      const currentDailyFr = computeDailyFr(
        snap.asterFunding.fundingRate,
        snap.tradeFunding.fundingRate,
        asterSide,
        snap.asterFunding.fundingIntervalHours,
        snap.tradeFunding.fundingIntervalHours,
      )

      // 记录 FR 快照 + 更新浮亏（事务批量写入，减少 fsync 次数）
      let asterPnl = 0
      let tradePnl = 0

      if (pos.legs.asterdex.fillPrice && pos.legs.tradexyz.fillPrice) {
        const asterEntry = pos.legs.asterdex.fillPrice
        const tradeEntry = pos.legs.tradexyz.fillPrice
        // 平仓时：多头用 vwapBid（卖出），空头用 vwapAsk（买回）
        const asterExitPrice = pos.legs.asterdex.side === 1 ? snap.asterVwap.vwapBid : snap.asterVwap.vwapAsk
        const tradeExitPrice = pos.legs.tradexyz.side === 1 ? snap.tradeVwap.vwapBid : snap.tradeVwap.vwapAsk
        asterPnl = STRATEGY.notional * (asterExitPrice / asterEntry - 1) * pos.legs.asterdex.side
        tradePnl = STRATEGY.notional * (tradeExitPrice / tradeEntry - 1) * pos.legs.tradexyz.side
      }

      positions.transaction(() => {
        positions.addFrSnapshot(pos.id, { timestamp: Date.now(), dailyFr: currentDailyFr })
        positions.updateLegPnl(pos.id, "asterdex", asterPnl)
        positions.updateLegPnl(pos.id, "tradexyz", tradePnl)
      })

      // 检查出场条件（M4: 重新获取 pos，确保包含最新 FR 快照）
      const freshPos = positions.getById(pos.id) ?? pos
      const exitTrigger = positions.checkExitConditions(
        freshPos,
        currentExecSpreadPct,
        currentDailyFr,
        { asterdex: asterPnl, tradexyz: tradePnl },
      )

      if (exitTrigger) {
        await executeExit(freshPos, exitTrigger, asterdex, tradexyz, positions, config, snap)
      }
    } catch (err) {
      log("ERROR", `${pos.asset} 监控异常，跳过本轮: ${err instanceof Error ? err.message : err}`)
    }
  }

  // FR 快照和 PnL 已在 transaction() 中即时持久化，无需额外 save
}

// ============================================================
// 持仓校验（轻量告警）
// ============================================================

const RECONCILE_INTERVAL = 60 // 每 60 轮校验一次（约 5 分钟）

async function reconcilePositions(
  positions: PositionManager,
  asterdex: AsterdexClient | null,
  tradexyz: TradeXyzClient | null,
  config: TradingConfig,
): Promise<void> {
  if (config.dryRun) return

  const active = positions.getActive()
  try {
    const [asterPositions, tradePositions] = await Promise.all([
      asterdex!.getPositions(),
      tradexyz!.getPositions(),
    ])

    // 构建平台持仓 symbol 集合
    const asterSymbols = new Set(asterPositions.map(p => p.symbol))
    const tradeCoins = new Set(tradePositions.map(p => p.coin))

    // 检查：本地有记录但平台无仓位（可能被强平）
    for (const pos of active) {
      const asterMissing = !asterSymbols.has(pos.legs.asterdex.symbol)
      const tradeMissing = !tradeCoins.has(pos.legs.tradexyz.symbol)
      if (asterMissing || tradeMissing) {
        log("CRITICAL",
          `持仓不一致: ${pos.asset}` +
          ` | Aster ${pos.legs.asterdex.symbol}: ${asterMissing ? "平台无仓位" : "OK"}` +
          ` | Trade ${pos.legs.tradexyz.symbol}: ${tradeMissing ? "平台无仓位" : "OK"}` +
          ` | 可能被强平，需手动检查`,
        )
      }
    }

    // 检查：平台有仓位但本地无记录（孤儿仓位）
    const localAsterSymbols = new Set(active.map(p => p.legs.asterdex.symbol))
    const localTradeCoins = new Set(active.map(p => p.legs.tradexyz.symbol))

    for (const p of asterPositions) {
      if (!localAsterSymbols.has(p.symbol)) {
        log("CRITICAL",
          `孤儿仓位: Aster ${p.symbol}` +
          ` | 数量: ${p.positionAmt} | 本地无记录，需手动处理`,
        )
      }
    }
    for (const p of tradePositions) {
      if (!localTradeCoins.has(p.coin)) {
        log("CRITICAL",
          `孤儿仓位: Trade ${p.coin}` +
          ` | 数量: ${p.size} | 本地无记录，需手动处理`,
        )
      }
    }
  } catch (err) {
    log("WARN", `持仓校验失败: ${err instanceof Error ? err.message : err}`)
  }
}

// ============================================================
// 主循环
// ============================================================

async function runTrader(): Promise<void> {
  const config = loadConfig()
  log = createLogger(config.dryRun ? `trader-dry-${config.entryMode}` : `trader-live-${config.entryMode}`)

  // M3: 校验 ACTIVE_ASSETS 中的资产名是否都存在于 TRACKED_ASSETS
  const knownNames = new Set(TRACKED_ASSETS.map(a => a.name))
  const invalid = config.activeAssets.filter(name => !knownNames.has(name))
  if (invalid.length > 0) {
    throw new Error(
      `ACTIVE_ASSETS 含无效资产名: [${invalid.join(", ")}]。` +
      `可用资产: [${[...knownNames].join(", ")}]`
    )
  }

  const positions = new PositionManager(config.dbPath)

  console.log("\x1b[36m")
  console.log("╔══════════════════════════════════════════════════════════════╗")
  console.log("║         跨平台套利交易器 v1.0                               ║")
  console.log("║  平台: AsterDEX × Trade.xyz | 纯 Taker 模式                ║")
  console.log(`║  模式: ${config.dryRun ? "DRY_RUN（模拟）" : "LIVE（实盘）  "}  ` +
    `入场: ${config.entryMode.padEnd(12)}              ║`)
  console.log(`║  轮询: ${STRATEGY.pollIntervalMs / 1000}s | ` +
    `名义: $${STRATEGY.notional}/腿 | ` +
    `资产: ${config.activeAssets.length > 0 ? config.activeAssets.join(",") : "全部"}        ║`)
  console.log("╚══════════════════════════════════════════════════════════════╝")
  console.log("\x1b[0m")

  if (!config.dryRun) {
    console.log("\x1b[31m⚠️  实盘模式！真实资金将被使用。\x1b[0m")
  }

  // 初始化交易客户端（DRY_RUN 模式下为 null，不需要 API Key）
  let asterdex: AsterdexClient | null = null
  let tradexyz: TradeXyzClient | null = null

  if (!config.dryRun) {
    asterdex = new AsterdexClient(config.asterdex.apiKey, config.asterdex.secretKey)
    tradexyz = new TradeXyzClient(config.tradexyz.privateKey)
    await tradexyz.initialize()
  }

  // C3: 设置杠杆和保证金模式（防止平台默认高杠杆导致爆仓距离过近）
  if (!config.dryRun) {
    const assetSet = config.activeAssets.length > 0 ? new Set(config.activeAssets) : null
    const eligible = TRACKED_ASSETS.filter(a => a.asterdex && a.tradexyz && (!assetSet || assetSet.has(a.name)))
    console.log(`\x1b[90m设置杠杆 ${STRATEGY.leverage}x + ISOLATED 模式 (${eligible.map(a => a.name).join(",")})...\x1b[0m`)
    for (const asset of eligible) {
      try {
        await asterdex!.setLeverage(asset.asterdex!, STRATEGY.leverage)
        await asterdex!.setMarginType(asset.asterdex!, "ISOLATED")
      } catch (err) {
        log("ERROR", `Aster ${asset.name} 杠杆设置失败: ${err instanceof Error ? err.message : err}`)
      }
      try {
        await tradexyz!.setLeverage(asset.tradexyz!, STRATEGY.leverage, false)
      } catch (err) {
        log("ERROR", `Trade ${asset.name} 杠杆设置失败: ${err instanceof Error ? err.message : err}`)
      }
    }
    console.log(`\x1b[90m杠杆设置完成\x1b[0m`)
  }

  // 检查孤儿仓位（崩溃恢复）
  const orphanOpening = positions.getOpening()
  if (orphanOpening.length > 0) {
    log("WARN", `发现 ${orphanOpening.length} 个 "opening" 状态的孤儿仓位（可能是上次崩溃遗留）:`)
    for (const p of orphanOpening) {
      log("WARN", `  ${p.asset} ${p.scenario} — 标记为 failed`)
      positions.markFailed(p.id, "Orphan position from previous crash — marked failed on restart")
    }
  }
  const orphanClosing = positions.getAll().filter(p => p.status === "closing")
  if (orphanClosing.length > 0) {
    log("WARN", `发现 ${orphanClosing.length} 个 "closing" 状态的仓位，自动回退为 active 重试平仓:`)
    for (const p of orphanClosing) {
      positions.revertToActive(p.id)
      log("WARN", `${p.asset} → active（需检查平台实际持仓）`)
    }
  }

  // 显示已有持仓
  const existingActive = positions.getActive()
  if (existingActive.length > 0) {
    console.log(`\n已有 ${existingActive.length} 个活跃仓位:`)
    for (const p of existingActive) {
      console.log(`  ${p.asset} ${p.scenario} ${p.direction} | exec_spread: ${p.spreadPctAtEntry.toFixed(4)}%`)
    }
    console.log()
  }

  // L3: 优雅退出 — 设置标志后等待当前轮次自然结束，不立刻 process.exit
  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    console.log("\n\x1b[33m[SHUTDOWN]\x1b[0m 收到退出信号，等待当前轮次完成后退出...")
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  // 主循环
  let round = 0

  while (!shuttingDown) {
    round++
    const startTime = Date.now()

    try {
      // 获取市场数据
      const snapshots = await fetchMarketSnapshots(config)

      // 监控已有仓位
      await monitorPositions(snapshots, positions, asterdex, tradexyz, config)

      // 定期持仓校验（每 60 轮 ≈ 5 分钟）
      if (round % RECONCILE_INTERVAL === 0) {
        await reconcilePositions(positions, asterdex, tradexyz, config)
      }

      // 检测新信号（有活跃仓位时仍检测，但同资产不重复开仓）
      // C2: 包含 closing 仓位，防止平仓未完成时同资产被重复开仓
      const activeAssets = new Set(
        positions.getAll().filter(p => p.status === "active" || p.status === "closing").map(p => p.asset),
      )
      const signals = detectSignals(snapshots, config, activeAssets)

      // 执行最优信号（每轮最多开 1 个新仓）
      if (signals.length > 0 && !shuttingDown) {
        await executeEntry(signals[0]!, asterdex, tradexyz, positions, config)
      }

      const elapsed = Date.now() - startTime
      const activeCount = positions.getActive().length

      // 状态行
      if (signals.length > 0) {
        const best = signals[0]!
        console.log(
          `\x1b[90m[#${round}]\x1b[0m` +
          ` ${snapshots.length} 资产 | ${activeCount} 持仓` +
          ` | 最优信号: ${best.asset.name} ${best.scenario} exec=${best.execSpreadPct.toFixed(3)}% net3d=$${best.net3dTotal.toFixed(3)}` +
          ` | ${elapsed}ms`,
        )
      } else {
        console.log(
          `\x1b[90m[#${round}] ${snapshots.length} 资产 | ${activeCount} 持仓 | 无信号 | ${elapsed}ms\x1b[0m`,
        )
      }
    } catch (err) {
      log("ERROR", `[#${round}] 主循环错误: ${err instanceof Error ? err.message : err}`)
    }

    if (!shuttingDown) {
      await Bun.sleep(STRATEGY.pollIntervalMs)
    }
  }

  // 循环结束，关闭数据库
  const activeCount = positions.getActive().length
  positions.close()
  console.log(`\x1b[33m[SHUTDOWN]\x1b[0m 完成。活跃仓位 ${activeCount} 个（已保留，下次启动继续监控）。`)
}

if (import.meta.main) runTrader()
