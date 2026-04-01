// CL 价差分析脚本
// 问题1：价差最大多少？
// 问题2：价差归一（收敛到接近0）需要多久？

import { parquetRead } from "hyparquet"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const DATA_DIR = "./data"
const TARGET_ASSET = "CL"
const CONVERGENCE_THRESHOLD = 0.02 // 价差收敛阈值 0.02%

// ============================================================
// 数据加载
// ============================================================

interface PriceSnapshot {
  timestamp: number // ms
  platform: string
  mid: number
  bestBid: number
  bestAsk: number
  vwapBid: number
  vwapAsk: number
}

async function loadParquetFile(filePath: string): Promise<PriceSnapshot[]> {
  const buf = readFileSync(filePath)
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)

  const rows: PriceSnapshot[] = []

  await parquetRead({
    file: arrayBuf,
    onComplete: (data: unknown[][]) => {
      for (const row of data) {
        const [
          timestamp, _round, asset, _tier, platform,
          bestBid, bestAsk, vwapBid, vwapAsk,
          _bidDepthQty, _askDepthQty, mid,
          _fundingRate, _oraclePrice, _openInterest, _isMarketOpen,
        ] = row as [bigint, number, string, number, string, number, number, number, number, number, number, number, number, number, number, number]

        if (asset !== TARGET_ASSET) continue
        if (platform !== "asterdex" && platform !== "tradexyz") continue

        rows.push({
          timestamp: Number(timestamp),
          platform,
          mid,
          bestBid,
          bestAsk,
          vwapBid,
          vwapAsk,
        })
      }
    },
  })

  return rows
}

async function loadAllData(): Promise<PriceSnapshot[]> {
  const allRows: PriceSnapshot[] = []
  const dateDirs = readdirSync(DATA_DIR).filter(d => !d.startsWith(".")).sort()

  for (const dateDir of dateDirs) {
    const dirPath = join(DATA_DIR, dateDir)
    const files = readdirSync(dirPath).filter(f => f.endsWith(".parquet")).sort()

    for (const file of files) {
      const rows = await loadParquetFile(join(dirPath, file))
      allRows.push(...rows)
    }
  }

  allRows.sort((a, b) => a.timestamp - b.timestamp)
  return allRows
}

// ============================================================
// 价差计算
// ============================================================

interface SpreadPoint {
  timestamp: number
  asterMid: number
  tradeMid: number
  asterBid: number      // VWAP bid
  asterAsk: number      // VWAP ask
  tradeBid: number      // VWAP bid
  tradeAsk: number      // VWAP ask
  asterBestBid: number  // 盘口最优买价
  asterBestAsk: number  // 盘口最优卖价
  spreadPct: number     // (aster_mid - trade_mid) / trade_mid × 100（参考用）
  absSpreadPct: number
  // 基于 VWAP bid/ask 的可执行价差（用于触发信号）
  execSpreadAsterHigh: number  // Aster偏贵方向: (asterBid - tradeAsk) / tradeAsk × 100
  execSpreadTradeHigh: number  // Trade偏贵方向: (tradeBid - asterAsk) / asterAsk × 100
}

function computeSpreadTimeSeries(rows: PriceSnapshot[]): SpreadPoint[] {
  // 按 timestamp 分组，同一时间戳匹配 asterdex 和 tradexyz
  const byTimestamp = new Map<number, { asterdex?: PriceSnapshot; tradexyz?: PriceSnapshot }>()

  for (const row of rows) {
    const entry = byTimestamp.get(row.timestamp) ?? {}
    entry[row.platform as "asterdex" | "tradexyz"] = row
    byTimestamp.set(row.timestamp, entry)
  }

  const spreads: SpreadPoint[] = []

  for (const [timestamp, pair] of byTimestamp) {
    if (!pair.asterdex || !pair.tradexyz) continue
    if (pair.asterdex.mid === 0 || pair.tradexyz.mid === 0) continue

    const spreadPct = (pair.asterdex.mid - pair.tradexyz.mid) / pair.tradexyz.mid * 100
    // 基于 VWAP bid/ask 的可执行价差
    const execSpreadAsterHigh = pair.tradexyz.vwapAsk > 0
      ? (pair.asterdex.vwapBid - pair.tradexyz.vwapAsk) / pair.tradexyz.vwapAsk * 100
      : 0
    const execSpreadTradeHigh = pair.asterdex.vwapAsk > 0
      ? (pair.tradexyz.vwapBid - pair.asterdex.vwapAsk) / pair.asterdex.vwapAsk * 100
      : 0
    spreads.push({
      timestamp,
      asterMid: pair.asterdex.mid,
      tradeMid: pair.tradexyz.mid,
      asterBid: pair.asterdex.vwapBid,
      asterAsk: pair.asterdex.vwapAsk,
      tradeBid: pair.tradexyz.vwapBid,
      tradeAsk: pair.tradexyz.vwapAsk,
      asterBestBid: pair.asterdex.bestBid,
      asterBestAsk: pair.asterdex.bestAsk,
      spreadPct,
      absSpreadPct: Math.abs(spreadPct),
      execSpreadAsterHigh,
      execSpreadTradeHigh,
    })
  }

  spreads.sort((a, b) => a.timestamp - b.timestamp)
  return spreads
}

// ============================================================
// 分析1：价差极值
// ============================================================

function analyzeSpreadExtremes(spreads: SpreadPoint[]) {
  if (spreads.length === 0) {
    console.log("无数据")
    return
  }

  const maxPositive = spreads.reduce((max, s) => s.spreadPct > max.spreadPct ? s : max, spreads[0]!)
  const maxNegative = spreads.reduce((min, s) => s.spreadPct < min.spreadPct ? s : min, spreads[0]!)
  const maxAbs = spreads.reduce((max, s) => s.absSpreadPct > max.absSpreadPct ? s : max, spreads[0]!)

  const absValues = spreads.map(s => s.absSpreadPct).sort((a, b) => a - b)
  const p50 = absValues[Math.floor(absValues.length * 0.5)]!
  const p90 = absValues[Math.floor(absValues.length * 0.9)]!
  const p95 = absValues[Math.floor(absValues.length * 0.95)]!
  const p99 = absValues[Math.floor(absValues.length * 0.99)]!
  const avg = absValues.reduce((s, v) => s + v, 0) / absValues.length

  console.log("═══════════════════════════════════════════════════════════")
  console.log("  问题1：CL 价差分布")
  console.log("═══════════════════════════════════════════════════════════")
  console.log()
  console.log(`  数据点数：${spreads.length}`)
  console.log(`  时间范围：${fmtTime(spreads[0]!.timestamp)} ~ ${fmtTime(spreads[spreads.length - 1]!.timestamp)}`)
  console.log()
  console.log("  ┌──────────────────────────────────────────────────┐")
  console.log(`  │ 最大正价差：+${maxPositive.spreadPct.toFixed(4)}%`)
  console.log(`  │   时间：${fmtTime(maxPositive.timestamp)}`)
  console.log(`  │   Aster: $${maxPositive.asterMid.toFixed(2)}  Trade: $${maxPositive.tradeMid.toFixed(2)}`)
  console.log(`  │`)
  console.log(`  │ 最大负价差：${maxNegative.spreadPct.toFixed(4)}%`)
  console.log(`  │   时间：${fmtTime(maxNegative.timestamp)}`)
  console.log(`  │   Aster: $${maxNegative.asterMid.toFixed(2)}  Trade: $${maxNegative.tradeMid.toFixed(2)}`)
  console.log(`  │`)
  console.log(`  │ 最大绝对价差：${maxAbs.absSpreadPct.toFixed(4)}%`)
  console.log(`  │   方向：${maxAbs.spreadPct > 0 ? "Aster偏贵" : "Trade偏贵"}`)
  console.log("  └──────────────────────────────────────────────────┘")
  console.log()
  console.log("  |abs(价差%)| 分布：")
  console.log(`    平均值：${avg.toFixed(4)}%`)
  console.log(`    P50：   ${p50.toFixed(4)}%`)
  console.log(`    P90：   ${p90.toFixed(4)}%`)
  console.log(`    P95：   ${p95.toFixed(4)}%`)
  console.log(`    P99：   ${p99.toFixed(4)}%`)
  console.log()

  // 按策略阈值统计
  const aboveFee = spreads.filter(s => s.absSpreadPct >= 0.098).length
  const above015 = spreads.filter(s => s.absSpreadPct >= 0.15).length
  const above020 = spreads.filter(s => s.absSpreadPct >= 0.20).length
  const above030 = spreads.filter(s => s.absSpreadPct >= 0.30).length
  const above050 = spreads.filter(s => s.absSpreadPct >= 0.50).length

  console.log("  按策略阈值统计（基于 mid 价差，非可执行价差，仅供参考）：")
  console.log(`    ≥ 0.098%（手续费线）：${aboveFee}次 (${(aboveFee / spreads.length * 100).toFixed(1)}%)`)
  console.log(`    ≥ 0.15%（实操安全线）：${above015}次 (${(above015 / spreads.length * 100).toFixed(1)}%)`)
  console.log(`    ≥ 0.20%（含隐含成本）：${above020}次 (${(above020 / spreads.length * 100).toFixed(1)}%)`)
  console.log(`    ≥ 0.30%：             ${above030}次 (${(above030 / spreads.length * 100).toFixed(1)}%)`)
  console.log(`    ≥ 0.50%：             ${above050}次 (${(above050 / spreads.length * 100).toFixed(1)}%)`)
  console.log()
}

// ============================================================
// 分析2：价差归一时间
// ============================================================

interface SpreadEpisode {
  peakTimestamp: number
  peakSpreadPct: number
  convergeTimestamp: number | null // null = 未收敛（数据截断）
  durationMin: number | null
  direction: "positive" | "negative"
}

function analyzeConvergence(spreads: SpreadPoint[]) {
  if (spreads.length === 0) return

  // 找出所有"价差偏离事件"：abs(spread) 从低于阈值上升到高于阈值，然后回归
  const ENTRY_THRESHOLD = 0.098 // 进入事件的阈值
  const episodes: SpreadEpisode[] = []

  let inEpisode = false
  let peakIdx = 0
  let peakAbs = 0

  for (let i = 0; i < spreads.length; i++) {
    const s = spreads[i]!

    if (!inEpisode) {
      if (s.absSpreadPct >= ENTRY_THRESHOLD) {
        inEpisode = true
        peakIdx = i
        peakAbs = s.absSpreadPct
      }
    } else {
      // 更新峰值
      if (s.absSpreadPct > peakAbs) {
        peakIdx = i
        peakAbs = s.absSpreadPct
      }

      // 检查是否收敛
      if (s.absSpreadPct < CONVERGENCE_THRESHOLD) {
        const peak = spreads[peakIdx]!
        episodes.push({
          peakTimestamp: peak.timestamp,
          peakSpreadPct: peak.spreadPct,

          convergeTimestamp: s.timestamp,
          durationMin: (s.timestamp - peak.timestamp) / 60_000,
          direction: peak.spreadPct > 0 ? "positive" : "negative",
        })
        inEpisode = false
      }
    }
  }

  // 处理数据截断（未收敛）
  if (inEpisode) {
    const peak = spreads[peakIdx]!
    episodes.push({
      peakTimestamp: peak.timestamp,
      peakSpreadPct: peak.spreadPct,
      convergeTimestamp: null,
      durationMin: null,
      direction: peak.spreadPct > 0 ? "positive" : "negative",
    })
  }

  console.log("═══════════════════════════════════════════════════════════")
  console.log("  问题2：价差归一（收敛）时间分析")
  console.log(`  进入阈值: ${ENTRY_THRESHOLD}%  收敛阈值: ${CONVERGENCE_THRESHOLD}%`)
  console.log("═══════════════════════════════════════════════════════════")
  console.log()
  console.log(`  发现 ${episodes.length} 次价差偏离事件`)
  console.log()

  if (episodes.length === 0) return

  const completed = episodes.filter(e => e.durationMin !== null)
  const uncompleted = episodes.filter(e => e.durationMin === null)

  if (completed.length > 0) {
    const durations = completed.map(e => e.durationMin!).sort((a, b) => a - b)
    const avgDuration = durations.reduce((s, v) => s + v, 0) / durations.length
    const minDuration = durations[0]!
    const maxDuration = durations[durations.length - 1]!
    const medDuration = durations[Math.floor(durations.length / 2)]!

    console.log(`  已收敛事件：${completed.length} 次`)
    console.log(`    最快收敛：${minDuration.toFixed(1)} 分钟`)
    console.log(`    最慢收敛：${maxDuration.toFixed(1)} 分钟`)
    console.log(`    中位数：  ${medDuration.toFixed(1)} 分钟`)
    console.log(`    平均值：  ${avgDuration.toFixed(1)} 分钟`)
    console.log()
  }

  if (uncompleted.length > 0) {
    console.log(`  未收敛事件（数据截断）：${uncompleted.length} 次`)
    for (const e of uncompleted) {
      const elapsed = (spreads[spreads.length - 1]!.timestamp - e.peakTimestamp) / 60_000
      console.log(`    峰值 ${e.peakSpreadPct > 0 ? "+" : ""}${e.peakSpreadPct.toFixed(4)}% @ ${fmtTime(e.peakTimestamp)}（已过 ${elapsed.toFixed(1)} 分钟仍未收敛）`)
    }
    console.log()
  }

  // 逐事件详情
  console.log("  ┌─────────────────────────────────────────────────────────────────┐")
  console.log("  │ #   峰值价差     峰值时间              收敛耗时    方向         │")
  console.log("  ├─────────────────────────────────────────────────────────────────┤")
  for (let i = 0; i < episodes.length; i++) {
    const e = episodes[i]!
    const sign = e.peakSpreadPct > 0 ? "+" : ""
    const dur = e.durationMin !== null ? `${e.durationMin.toFixed(1)}min` : "未收敛"
    const dir = e.direction === "positive" ? "Aster偏贵" : "Trade偏贵"
    console.log(`  │ ${String(i + 1).padStart(2)}  ${sign}${e.peakSpreadPct.toFixed(4)}%   ${fmtTime(e.peakTimestamp)}   ${dur.padStart(10)}   ${dir.padEnd(10)} │`)
  }
  console.log("  └─────────────────────────────────────────────────────────────────┘")
  console.log()
}

// ============================================================
// 工具
// ============================================================

function fmtTime(ms: number): string {
  const d = new Date(ms)
  return d.toISOString().replace("T", " ").slice(0, 23) + " UTC"
}

// ── 回测展示公共函数 ──

interface TradeForDisplay {
  entryTimestamp: number
  exitTimestamp: number | null
  entrySpreadPct: number
  exitSpreadPct: number | null
  direction: "long_aster_short_trade" | "long_trade_short_aster"
  holdMinutes: number | null
  spreadIncome: number | null
  fee: number
  netProfit: number | null
}

function printTradeTable(trades: TradeForDisplay[]) {
  console.log("  ┌─────┬─────────────────────────┬─────────────────────────┬──────────┬──────────┬──────────┬──────────┬────────────────────┐")
  console.log("  │  #  │ 开仓时间                │ 平仓时间                │ 开仓价差 │ 平仓价差 │ 持仓(分) │ 价差收入 │ 净利润($)          │")
  console.log("  ├─────┼─────────────────────────┼─────────────────────────┼──────────┼──────────┼──────────┼──────────┼────────────────────┤")

  for (let i = 0; i < trades.length; i++) {
    const t = trades[i]!
    const entryTime = fmtTime(t.entryTimestamp)
    const exitTime = t.exitTimestamp ? fmtTime(t.exitTimestamp) : "未平仓".padEnd(23)
    const entrySpd = `${t.entrySpreadPct > 0 ? "+" : ""}${t.entrySpreadPct.toFixed(3)}%`
    const exitSpd = t.exitSpreadPct !== null ? `${t.exitSpreadPct > 0 ? "+" : ""}${t.exitSpreadPct.toFixed(3)}%` : "  N/A  "
    const hold = t.holdMinutes !== null ? t.holdMinutes.toFixed(1) : "  N/A  "
    const income = t.spreadIncome !== null ? `$${t.spreadIncome.toFixed(4)}` : "  N/A  "
    const profit = t.netProfit !== null ? `$${t.netProfit.toFixed(4)}` : "  N/A  "
    const dir = t.direction === "long_trade_short_aster" ? "A偏贵" : "T偏贵"

    console.log(`  │ ${String(i + 1).padStart(3)} │ ${entryTime} │ ${exitTime} │ ${entrySpd.padStart(8)} │ ${exitSpd.padStart(8)} │ ${hold.toString().padStart(8)} │ ${income.padStart(8)} │ ${profit.padStart(8)} ${dir.padEnd(9)} │`)
  }

  console.log("  └─────┴─────────────────────────┴─────────────────────────┴──────────┴──────────┴──────────┴──────────┴────────────────────┘")
  console.log()
}

function printTradeSummary(trades: TradeForDisplay[]): { completed: number; wins: number; totalIncome: number; totalFee: number; netProfit: number; avgHoldMin: number } | null {
  const completed = trades.filter(t => t.netProfit !== null)
  const uncompleted = trades.filter(t => t.netProfit === null)

  const totalProfit = completed.reduce((s, t) => s + t.netProfit!, 0)
  const totalIncome = completed.reduce((s, t) => s + t.spreadIncome!, 0)
  const totalFee = completed.reduce((s, t) => s + t.fee, 0)
  const avgHold = completed.length > 0 ? completed.reduce((s, t) => s + t.holdMinutes!, 0) / completed.length : 0
  const winCount = completed.filter(t => t.netProfit! > 0).length

  if (completed.length > 0) {
    console.log("  ── 汇总 ──────────────────────────────────────────────")
    console.log(`  已完成交易：${completed.length} 笔`)
    console.log(`  盈利交易：  ${winCount} 笔 (${(winCount / completed.length * 100).toFixed(0)}%)`)
    console.log(`  总价差收入：$${totalIncome.toFixed(4)}`)
    console.log(`  总手续费：  $${totalFee.toFixed(4)}`)
    console.log(`  总净利润：  $${totalProfit.toFixed(4)}`)
    console.log(`  平均持仓：  ${avgHold.toFixed(1)} 分钟`)
    console.log()
  }

  if (uncompleted.length > 0) {
    console.log(`  未平仓交易：${uncompleted.length} 笔`)
    for (const t of uncompleted) {
      console.log(`    开仓 ${t.entrySpreadPct > 0 ? "+" : ""}${t.entrySpreadPct.toFixed(3)}% @ ${fmtTime(t.entryTimestamp)}`)
    }
    console.log()
  }

  if (completed.length === 0) return null

  return { completed: completed.length, wins: winCount, totalIncome, totalFee, netProfit: totalProfit, avgHoldMin: avgHold }
}

// ============================================================
// 分析3：回测模拟（价差 >= 0.2% 时开仓）
// ============================================================

interface BacktestTrade {
  entryTimestamp: number
  exitTimestamp: number | null
  entrySpreadPct: number
  exitSpreadPct: number | null
  direction: "long_aster_short_trade" | "long_trade_short_aster"
  entryBuyPrice: number   // 买入腿的成交价（ask）
  entrySellPrice: number  // 卖出腿的成交价（bid）
  exitBuyPrice: number | null
  exitSellPrice: number | null
  holdMinutes: number | null
  spreadIncome: number | null  // $
  fee: number                  // $0.098
  netProfit: number | null     // $
}

interface BacktestSummary {
  mode: string
  completed: number
  wins: number
  winRate: number
  totalIncome: number
  totalFee: number
  netProfit: number
  avgHoldMin: number
  feePerTrade: number
  cancelled?: number
}

const NOTIONAL = 100         // 每腿名义金额 $100
const ROUND_TRIP_FEE = 0.098 // 双平台开+平手续费
const BACKTEST_ENTRY = 0.20  // 开仓阈值 0.20%
const BACKTEST_EXIT = 0.02   // 平仓阈值 0.02%

function backtestTrades(spreads: SpreadPoint[]): BacktestSummary | null {
  if (spreads.length === 0) return null

  const trades: BacktestTrade[] = []
  let entry: { timestamp: number; spreadPct: number; direction: BacktestTrade["direction"]; sellPrice: number; buyPrice: number } | null = null

  for (const s of spreads) {
    if (!entry) {
      // 寻找开仓信号：可执行价差 >= 0.20%（基于 VWAP bid/ask）
      if (s.execSpreadAsterHigh >= BACKTEST_ENTRY) {
        // Aster偏贵 → 做空Aster + 做多Trade
        // 卖Aster（拿bid），买Trade（付ask）
        entry = {
          timestamp: s.timestamp,
          spreadPct: s.execSpreadAsterHigh,
          direction: "long_trade_short_aster",
          sellPrice: s.asterBid,
          buyPrice: s.tradeAsk,
        }
      } else if (s.execSpreadTradeHigh >= BACKTEST_ENTRY) {
        // Trade偏贵 → 做空Trade + 做多Aster
        // 卖Trade（拿bid），买Aster（付ask）
        entry = {
          timestamp: s.timestamp,
          spreadPct: s.execSpreadTradeHigh,
          direction: "long_aster_short_trade",
          sellPrice: s.tradeBid,
          buyPrice: s.asterAsk,
        }
      }
    } else {
      // 检查平仓信号：mid 价差收敛到 < 0.02%（平仓用 mid 判断收敛即可，因为收敛时 bid/ask 也会接近）
      if (s.absSpreadPct < BACKTEST_EXIT) {
        // 平仓：反向操作
        const [exitBuyPrice, exitSellPrice] = entry.direction === "long_trade_short_aster"
          ? [s.asterAsk, s.tradeBid]   // 买回Aster（付ask），卖出Trade（拿bid）
          : [s.tradeAsk, s.asterBid]   // 买回Trade（付ask），卖出Aster（拿bid）

        // 利润 = 卖出腿 PnL + 买入腿 PnL（每腿 $100 名义金额）
        // 卖出腿: 开仓卖 entrySellPrice, 平仓买 exitBuyPrice → PnL = $100 × (1 - exitBuyPrice/entrySellPrice)
        // 买入腿: 开仓买 entryBuyPrice, 平仓卖 exitSellPrice → PnL = $100 × (exitSellPrice/entryBuyPrice - 1)
        const sellLegPnl = NOTIONAL * (1 - exitBuyPrice / entry.sellPrice)
        const buyLegPnl = NOTIONAL * (exitSellPrice / entry.buyPrice - 1)
        const spreadIncome = sellLegPnl + buyLegPnl

        trades.push({
          entryTimestamp: entry.timestamp,
          exitTimestamp: s.timestamp,
          entrySpreadPct: entry.spreadPct,
          exitSpreadPct: s.spreadPct,
          direction: entry.direction,
          entrySellPrice: entry.sellPrice,
          entryBuyPrice: entry.buyPrice,
          exitBuyPrice,
          exitSellPrice,
          holdMinutes: (s.timestamp - entry.timestamp) / 60_000,
          spreadIncome,
          fee: ROUND_TRIP_FEE,
          netProfit: spreadIncome - ROUND_TRIP_FEE,
        })

        entry = null
      }
    }
  }

  // 未平仓
  if (entry) {
    trades.push({
      entryTimestamp: entry.timestamp,
      exitTimestamp: null,
      entrySpreadPct: entry.spreadPct,
      exitSpreadPct: null,
      direction: entry.direction,
      entrySellPrice: entry.sellPrice,
      entryBuyPrice: entry.buyPrice,
      exitBuyPrice: null,
      exitSellPrice: null,
      holdMinutes: null,
      spreadIncome: null,
      fee: ROUND_TRIP_FEE,
      netProfit: null,
    })
  }

  // 输出
  console.log("═══════════════════════════════════════════════════════════════════════════════════════════")
  console.log("  分析3：回测模拟（入场 ≥ 0.20%，出场 < 0.02%）")
  console.log(`  名义金额: $${NOTIONAL}/腿  手续费: $${ROUND_TRIP_FEE}/回合`)
  console.log("═══════════════════════════════════════════════════════════════════════════════════════════")
  console.log()

  if (trades.length === 0) {
    console.log("  无符合条件的交易")
    return null
  }

  printTradeTable(trades)
  const summary = printTradeSummary(trades)
  if (!summary) return null

  return {
    mode: "纯 Taker",
    ...summary,
    winRate: summary.wins / summary.completed,
    feePerTrade: ROUND_TRIP_FEE,
  }
}

// ============================================================
// 分析4：Maker-Taker 混合回测
// 开仓：Aster 侧挂单（maker 0.01%），成交后 Trade 侧吃单（taker 0.009%）
// 平仓：双平台均 taker（Aster 0.04% + Trade 0.009%）
// ============================================================

const ASTER_MAKER_FEE_PCT = 0.01   // Aster maker 费率 0.01%
const ASTER_TAKER_FEE_PCT = 0.04   // Aster taker 费率 0.04%
const TRADE_TAKER_FEE_PCT = 0.009  // Trade.xyz taker 费率 0.009%
// 开仓手续费：Aster maker + Trade taker = 0.01% + 0.009% = 0.019%
// 平仓手续费：Aster taker + Trade taker = 0.04% + 0.009% = 0.049%
// 回合手续费 = 0.019% + 0.049% = 0.068%，即 $100 名义 $0.068
const MT_ENTRY_FEE = (ASTER_MAKER_FEE_PCT + TRADE_TAKER_FEE_PCT) / 100 * NOTIONAL  // $0.019
const MT_EXIT_FEE = (ASTER_TAKER_FEE_PCT + TRADE_TAKER_FEE_PCT) / 100 * NOTIONAL   // $0.049
const MT_ROUND_TRIP_FEE = MT_ENTRY_FEE + MT_EXIT_FEE                                // $0.068

// 混合模式参数（与纯 Taker 使用相同开仓阈值便于对比）
const MT_ENTRY_THRESHOLD = 0.20    // 开仓阈值 0.20%（与纯 Taker 一致）
const MT_MAX_PENDING_TICKS = 12    // 挂单最大等待 12 ticks（1 分钟）
const MT_LIMIT_OFFSET = 0.02       // 限价偏移 $0.02

type MakerTakerState =
  | { phase: "idle" }
  | { phase: "pending_entry"; direction: "long_aster_short_trade" | "long_trade_short_aster"; limitPrice: number; ticksWaited: number }
  | { phase: "in_trade"; direction: "long_aster_short_trade" | "long_trade_short_aster"; entryTimestamp: number; entrySpreadPct: number; asterFillPrice: number; tradeFillPrice: number; entryWaitTicks: number }

interface MakerTakerTrade {
  entryTimestamp: number
  exitTimestamp: number | null
  entrySpreadPct: number
  exitSpreadPct: number | null
  direction: "long_aster_short_trade" | "long_trade_short_aster"
  asterEntryPrice: number   // Aster 挂单成交价（maker）
  tradeEntryPrice: number   // Trade 吃单成交价（taker）
  asterExitPrice: number | null   // Aster 平仓成交价（taker）
  tradeExitPrice: number | null   // Trade 平仓成交价（taker）
  holdMinutes: number | null
  spreadIncome: number | null
  fee: number
  netProfit: number | null
  entryWaitTicks: number
  status: "completed" | "open"
}

// ── Maker-Taker 核心状态机（消除三处重复实现） ──

interface MakerTakerSimResult {
  trades: MakerTakerTrade[]
  cancelledCount: number
  fillDelays: number[]
  cancelReasons: string[]
}

function runMakerTakerCore(
  spreads: SpreadPoint[],
  entryThreshold: number,
  exitThreshold: number,
  maxTicks: number,
  offset: number,
): MakerTakerSimResult {
  const trades: MakerTakerTrade[] = []
  let state: MakerTakerState = { phase: "idle" }
  let cancelledCount = 0
  const fillDelays: number[] = []
  const cancelReasons: string[] = []

  for (const s of spreads) {
    switch (state.phase) {
      case "idle": {
        if (s.execSpreadAsterHigh >= entryThreshold) {
          // Aster偏贵 → 做空Aster（挂卖单 bid+offset）+ 做多Trade
          state = {
            phase: "pending_entry",
            direction: "long_trade_short_aster",
            limitPrice: s.asterBestBid + offset,
            ticksWaited: 0,
          }
        } else if (s.execSpreadTradeHigh >= entryThreshold) {
          // Trade偏贵 → 做多Aster（挂买单 ask-offset）+ 做空Trade
          state = {
            phase: "pending_entry",
            direction: "long_aster_short_trade",
            limitPrice: s.asterBestAsk - offset,
            ticksWaited: 0,
          }
        }
        break
      }

      case "pending_entry": {
        state.ticksWaited++

        const filled = state.direction === "long_aster_short_trade"
          ? s.asterBestAsk <= state.limitPrice
          : s.asterBestBid >= state.limitPrice

        if (filled) {
          fillDelays.push(state.ticksWaited)
          const dir: "long_aster_short_trade" | "long_trade_short_aster" = state.direction
          const limit: number = state.limitPrice
          const waitTicks: number = state.ticksWaited
          const tradePrice: number = dir === "long_aster_short_trade"
            ? s.tradeBid  // 做空 Trade → 卖出（拿 bid）
            : s.tradeAsk  // 做多 Trade → 买入（付 ask）

          // 记录成交时刻的可执行价差（与纯 Taker 一致，而非 mid 价差）
          const execSpread: number = dir === "long_aster_short_trade"
            ? s.execSpreadTradeHigh
            : s.execSpreadAsterHigh

          state = {
            phase: "in_trade",
            direction: dir,
            entryTimestamp: s.timestamp,
            entrySpreadPct: execSpread,
            asterFillPrice: limit,
            tradeFillPrice: tradePrice,
            entryWaitTicks: waitTicks,
          }
        } else if (state.ticksWaited >= maxTicks) {
          cancelReasons.push("timeout")
          cancelledCount++
          state = { phase: "idle" }
        } else if (s.absSpreadPct < exitThreshold) {
          cancelReasons.push("spread_gone")
          cancelledCount++
          state = { phase: "idle" }
        }
        break
      }

      case "in_trade": {
        // 平仓信号：abs(spread) < exitThreshold → 双平台均 taker 立即平仓
        if (s.absSpreadPct < exitThreshold) {
          let asterExitPrice: number
          let tradeExitPrice: number
          let entrySellPrice: number
          let entryBuyPrice: number
          let exitSellPrice: number
          let exitBuyPrice: number

          if (state.direction === "long_aster_short_trade") {
            entryBuyPrice = state.asterFillPrice
            entrySellPrice = state.tradeFillPrice
            asterExitPrice = s.asterBid
            tradeExitPrice = s.tradeAsk
            exitSellPrice = asterExitPrice
            exitBuyPrice = tradeExitPrice
          } else {
            entrySellPrice = state.asterFillPrice
            entryBuyPrice = state.tradeFillPrice
            asterExitPrice = s.asterAsk
            tradeExitPrice = s.tradeBid
            exitBuyPrice = asterExitPrice
            exitSellPrice = tradeExitPrice
          }

          const sellLegPnl = NOTIONAL * (1 - exitBuyPrice / entrySellPrice)
          const buyLegPnl = NOTIONAL * (exitSellPrice / entryBuyPrice - 1)
          const spreadIncome = sellLegPnl + buyLegPnl
          const holdMinutes = (s.timestamp - state.entryTimestamp) / 60_000

          trades.push({
            entryTimestamp: state.entryTimestamp,
            exitTimestamp: s.timestamp,
            entrySpreadPct: state.entrySpreadPct,
            exitSpreadPct: s.spreadPct,
            direction: state.direction,
            asterEntryPrice: state.asterFillPrice,
            tradeEntryPrice: state.tradeFillPrice,
            asterExitPrice,
            tradeExitPrice,
            holdMinutes,
            spreadIncome,
            fee: MT_ROUND_TRIP_FEE,
            netProfit: spreadIncome - MT_ROUND_TRIP_FEE,
            entryWaitTicks: state.entryWaitTicks,
            status: "completed",
          })

          state = { phase: "idle" }
        }
        break
      }
    }
  }

  // 处理未平仓
  if (state.phase === "in_trade") {
    trades.push({
      entryTimestamp: state.entryTimestamp,
      exitTimestamp: null,
      entrySpreadPct: state.entrySpreadPct,
      exitSpreadPct: null,
      direction: state.direction,
      asterEntryPrice: state.asterFillPrice,
      tradeEntryPrice: state.tradeFillPrice,
      asterExitPrice: null,
      tradeExitPrice: null,
      holdMinutes: null,
      spreadIncome: null,
      fee: MT_ROUND_TRIP_FEE,
      netProfit: null,
      entryWaitTicks: state.entryWaitTicks,
      status: "open",
    })
  }

  return { trades, cancelledCount, fillDelays, cancelReasons }
}

function backtestMakerTaker(spreads: SpreadPoint[]): BacktestSummary | null {
  if (spreads.length === 0) return null

  const { trades, cancelledCount } = runMakerTakerCore(
    spreads, MT_ENTRY_THRESHOLD, BACKTEST_EXIT, MT_MAX_PENDING_TICKS, MT_LIMIT_OFFSET,
  )

  // ── 输出 ──
  console.log("═══════════════════════════════════════════════════════════════════════════════════════════════════════")
  console.log("  分析4：Maker-Taker 混合回测（Aster挂单开仓 + 双平台taker平仓）")
  console.log(`  名义金额: $${NOTIONAL}/腿  手续费: $${MT_ROUND_TRIP_FEE.toFixed(4)}/回合（开仓 $${MT_ENTRY_FEE.toFixed(4)} + 平仓 $${MT_EXIT_FEE.toFixed(4)}）`)
  console.log(`  开仓: Aster maker ${ASTER_MAKER_FEE_PCT}% + Trade taker ${TRADE_TAKER_FEE_PCT}%  |  平仓: Aster taker ${ASTER_TAKER_FEE_PCT}% + Trade taker ${TRADE_TAKER_FEE_PCT}%`)
  console.log(`  限价偏移: $${MT_LIMIT_OFFSET}  挂单超时: ${MT_MAX_PENDING_TICKS} ticks (${MT_MAX_PENDING_TICKS * 5 / 60} 分钟)  开仓阈值: ${MT_ENTRY_THRESHOLD}%  平仓阈值: ${BACKTEST_EXIT}%`)
  console.log("═══════════════════════════════════════════════════════════════════════════════════════════════════════")
  console.log()

  if (trades.length === 0 && cancelledCount === 0) {
    console.log("  无符合条件的交易")
    return null
  }

  console.log(`  挂单撤销次数：${cancelledCount}（价差消失或超时）`)
  console.log()

  printTradeTable(trades)
  const summary = printTradeSummary(trades)
  if (!summary) return null

  return {
    mode: "Maker-Taker 混合",
    ...summary,
    winRate: summary.wins / summary.completed,
    feePerTrade: MT_ROUND_TRIP_FEE,
    cancelled: cancelledCount,
  }
}

// ============================================================
// 分析5：挂单策略诊断 — 分析不同参数组合的表现
// ============================================================

function diagnoseMakerStrategy(spreads: SpreadPoint[]) {
  if (spreads.length === 0) return

  console.log("═══════════════════════════════════════════════════════════════════════════════════════════════════════")
  console.log("  分析5：Maker-Taker 策略参数诊断")
  console.log("═══════════════════════════════════════════════════════════════════════════════════════════════════════")
  console.log()

  // ── 诊断1：Aster 盘口价差（spread 即 ask-bid）──
  const asterSpreads = spreads.map(s => s.asterBestAsk - s.asterBestBid)
  asterSpreads.sort((a, b) => a - b)
  const aspP50 = asterSpreads[Math.floor(asterSpreads.length * 0.5)]!
  const aspP90 = asterSpreads[Math.floor(asterSpreads.length * 0.9)]!
  const aspAvg = asterSpreads.reduce((s, v) => s + v, 0) / asterSpreads.length

  console.log("  ── Aster 盘口 bid-ask spread ──")
  console.log(`  平均值: $${aspAvg.toFixed(4)}  P50: $${aspP50.toFixed(4)}  P90: $${aspP90.toFixed(4)}`)
  console.log(`  → 限价偏移 $${MT_LIMIT_OFFSET} 相对于盘口 spread $${aspAvg.toFixed(4)} 约为 ${(MT_LIMIT_OFFSET / aspAvg * 100).toFixed(1)}%`)
  console.log()

  // ── 诊断2：不同开仓阈值 × 不同超时的参数扫描 ──
  const entryThresholds = [0.098, 0.12, 0.15, 0.20]
  const timeouts = [12, 24, 60, 120]  // ticks (×5s)
  const offsets = [0.01, 0.02, 0.03]

  console.log("  ── 参数扫描：开仓阈值 × 挂单超时 × 限价偏移 ──")
  console.log("  ┌──────────┬─────────┬──────────┬──────┬──────┬─────────┬─────────┬─────────┬──────────┐")
  console.log("  │ 入场阈值 │ 超时    │ 偏移($)  │ 成交 │ 撤销 │ 总利润  │ 总手续费│ 净利润  │ 胜率     │")
  console.log("  ├──────────┼─────────┼──────────┼──────┼──────┼─────────┼─────────┼─────────┼──────────┤")

  const results: ScanResult[] = []

  for (const entry of entryThresholds) {
    for (const timeout of timeouts) {
      for (const offset of offsets) {
        const r = runMakerTakerSim(spreads, entry, BACKTEST_EXIT, timeout, offset)
        results.push(r)

        const timeoutStr = `${(timeout * 5 / 60).toFixed(1)}min`
        console.log(`  │ ${(entry + "%").padStart(8)} │ ${timeoutStr.padStart(7)} │ $${offset.toFixed(2).padStart(6)} │ ${String(r.completed).padStart(4)} │ ${String(r.cancelled).padStart(4)} │ $${r.totalProfit.toFixed(3).padStart(6)} │ $${r.totalFee.toFixed(3).padStart(6)} │ $${r.netProfit.toFixed(3).padStart(6)} │ ${(r.winRate * 100).toFixed(0).padStart(5)}%   │`)
      }
    }
  }

  console.log("  └──────────┴─────────┴──────────┴──────┴──────┴─────────┴─────────┴─────────┴──────────┘")
  console.log()

  // 找最优
  const best = results.reduce((a, b) => a.netProfit > b.netProfit ? a : b)
  console.log(`  ★ 最优参数组合：入场 ${best.entry}%  超时 ${(best.timeout * 5 / 60).toFixed(1)}min  偏移 $${best.offset.toFixed(2)}`)
  console.log(`    成交 ${best.completed} 笔  撤销 ${best.cancelled} 次  净利润 $${best.netProfit.toFixed(4)}  胜率 ${(best.winRate * 100).toFixed(0)}%`)
  console.log()

  // ── 诊断3：挂单成交延迟分布（用最优参数单独跑一次核心获取详情） ──
  console.log("  ── 使用最优参数的成交延迟分布 ──")
  const bestDetail = runMakerTakerCore(spreads, best.entry, BACKTEST_EXIT, best.timeout, best.offset)

  if (bestDetail.fillDelays.length > 0) {
    const delays = bestDetail.fillDelays.sort((a: number, b: number) => a - b)
    const delayP50 = delays[Math.floor(delays.length * 0.5)]!
    const delayP90 = delays[Math.floor(delays.length * 0.9)]!
    const delayAvg = delays.reduce((s: number, v: number) => s + v, 0) / delays.length
    console.log(`  开仓挂单成交延迟（ticks）：平均 ${delayAvg.toFixed(1)}  P50: ${delayP50}  P90: ${delayP90}  最大: ${delays[delays.length - 1]}`)
    console.log(`  （平仓为 taker 立即成交，无延迟）`)
  }
  console.log()

  // ── 诊断4：撤销原因分析 ──
  if (bestDetail.cancelReasons.length > 0) {
    const timeoutCancels = bestDetail.cancelReasons.filter(r => r === "timeout").length
    const spreadGoneCancels = bestDetail.cancelReasons.filter(r => r === "spread_gone").length
    console.log("  ── 撤销原因分析 ──")
    console.log(`  超时撤销：${timeoutCancels} 次  价差消失撤销：${spreadGoneCancels} 次`)
    console.log()
  }
}

interface ScanResult {
  entry: number; timeout: number; offset: number
  completed: number; cancelled: number; totalProfit: number
  totalFee: number; netProfit: number; winRate: number
}

/** 轻量模拟器 — 复用核心状态机，只返回汇总数据，用于参数扫描 */
function runMakerTakerSim(
  spreads: SpreadPoint[], entryThreshold: number, exitThreshold: number,
  maxTicks: number, offset: number,
): ScanResult {
  const { trades, cancelledCount } = runMakerTakerCore(spreads, entryThreshold, exitThreshold, maxTicks, offset)

  const completed = trades.filter(t => t.status === "completed")
  let totalProfit = 0
  let totalFee = 0
  let wins = 0
  for (const t of completed) {
    totalProfit += t.spreadIncome!
    totalFee += t.fee
    if (t.netProfit! > 0) wins++
  }

  const netProfit = totalProfit - totalFee
  return {
    entry: entryThreshold, timeout: maxTicks, offset,
    completed: completed.length, cancelled: cancelledCount, totalProfit, totalFee, netProfit,
    winRate: completed.length > 0 ? wins / completed.length : 0,
  }
}

// ============================================================
// 主函数
// ============================================================

async function main() {
  console.log("正在加载数据...")
  const allRows = await loadAllData()
  console.log(`已加载 ${allRows.length} 条 CL 数据（asterdex + tradexyz）`)
  console.log()

  const spreads = computeSpreadTimeSeries(allRows)
  console.log(`已匹配 ${spreads.length} 个价差数据点（同时有双平台报价）`)
  console.log()

  analyzeSpreadExtremes(spreads)
  analyzeConvergence(spreads)
  const takerSummary = backtestTrades(spreads)          // 分析3：纯 Taker 模式
  const makerSummary = backtestMakerTaker(spreads)      // 分析4：Maker-Taker 混合模式
  diagnoseMakerStrategy(spreads)   // 分析5：策略参数诊断

  // ── 对比表 ──
  const summaries = [takerSummary, makerSummary].filter((s): s is BacktestSummary => s !== null)
  if (summaries.length === 2) {
    console.log("═══════════════════════════════════════════════════════════════════════════════════════════")
    console.log("  模式对比（开仓阈值均为 0.20%）")
    console.log("═══════════════════════════════════════════════════════════════════════════════════════════")
    console.log()
    console.log("  ┌──────────────────────┬──────────────┬──────────────┐")
    console.log("  │ 指标                 │ 纯 Taker     │ Maker-Taker  │")
    console.log("  ├──────────────────────┼──────────────┼──────────────┤")

    const t = summaries[0]!
    const m = summaries[1]!

    const rows: [string, string, string][] = [
      ["已完成交易", `${t.completed} 笔`, `${m.completed} 笔`],
      ["盈利交易", `${t.wins} 笔`, `${m.wins} 笔`],
      ["胜率", `${(t.winRate * 100).toFixed(0)}%`, `${(m.winRate * 100).toFixed(0)}%`],
      ["总价差收入", `$${t.totalIncome.toFixed(4)}`, `$${m.totalIncome.toFixed(4)}`],
      ["总手续费", `$${t.totalFee.toFixed(4)}`, `$${m.totalFee.toFixed(4)}`],
      ["净利润", `$${t.netProfit.toFixed(4)}`, `$${m.netProfit.toFixed(4)}`],
      ["单笔手续费", `$${t.feePerTrade.toFixed(4)}`, `$${m.feePerTrade.toFixed(4)}`],
      ["平均持仓", `${t.avgHoldMin.toFixed(1)} 分钟`, `${m.avgHoldMin.toFixed(1)} 分钟`],
      ["挂单撤销", "N/A", `${m.cancelled ?? 0} 次`],
    ]

    for (const [label, tVal, mVal] of rows) {
      console.log(`  │ ${label.padEnd(20)} │ ${tVal.padEnd(12)} │ ${mVal.padEnd(12)} │`)
    }

    console.log("  └──────────────────────┴──────────────┴──────────────┘")
    console.log()

    const feePerTradeDiff = t.feePerTrade - m.feePerTrade
    const profitDiff = m.netProfit - t.netProfit
    console.log(`  单笔费率节省：$${feePerTradeDiff.toFixed(4)}/笔（${(feePerTradeDiff / t.feePerTrade * 100).toFixed(1)}%）`)
    console.log(`  净利润差异：${profitDiff >= 0 ? "+" : ""}$${profitDiff.toFixed(4)}（Maker-Taker ${profitDiff >= 0 ? "更优" : "更差"}）`)
    console.log()
  }
}

main()
