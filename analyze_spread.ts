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
  asset: string
  platform: string
  mid: number
  vwapBid: number
  vwapAsk: number
  fundingRate: number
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
          _bestBid, _bestAsk, vwapBid, vwapAsk,
          _bidDepthQty, _askDepthQty, mid,
          fundingRate, _oraclePrice, _openInterest, _isMarketOpen,
        ] = row as [bigint, number, string, number, string, number, number, number, number, number, number, number, number, number, number, number]

        if (asset !== TARGET_ASSET) continue
        if (platform !== "asterdex" && platform !== "tradexyz") continue

        rows.push({
          timestamp: Number(timestamp),
          asset,
          platform,
          mid,
          vwapBid,
          vwapAsk,
          fundingRate,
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
  asterBid: number
  asterAsk: number
  tradeBid: number
  tradeAsk: number
  spreadPct: number // (aster - trade) / trade × 100
  absSpreadPct: number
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
    if (pair.tradexyz.mid === 0) continue

    const spreadPct = (pair.asterdex.mid - pair.tradexyz.mid) / pair.tradexyz.mid * 100
    spreads.push({
      timestamp,
      asterMid: pair.asterdex.mid,
      tradeMid: pair.tradexyz.mid,
      asterBid: pair.asterdex.vwapBid,
      asterAsk: pair.asterdex.vwapAsk,
      tradeBid: pair.tradexyz.vwapBid,
      tradeAsk: pair.tradexyz.vwapAsk,
      spreadPct,
      absSpreadPct: Math.abs(spreadPct),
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

  console.log("  按策略阈值统计（占比）：")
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
  peakAbsSpreadPct: number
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
          peakAbsSpreadPct: peak.absSpreadPct,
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
      peakAbsSpreadPct: peak.absSpreadPct,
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
  return d.toISOString().replace("T", " ").replace("Z", " UTC").slice(0, 23) + " UTC"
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

const NOTIONAL = 100         // 每腿名义金额 $100
const ROUND_TRIP_FEE = 0.098 // 双平台开+平手续费
const BACKTEST_ENTRY = 0.20  // 开仓阈值 0.20%
const BACKTEST_EXIT = 0.02   // 平仓阈值 0.02%

function backtestTrades(spreads: SpreadPoint[]) {
  if (spreads.length === 0) return

  const trades: BacktestTrade[] = []
  let inTrade = false
  let currentTrade: Partial<BacktestTrade> = {}

  for (const s of spreads) {
    if (!inTrade) {
      // 寻找开仓信号：abs(spread) >= 0.20%
      if (s.absSpreadPct >= BACKTEST_ENTRY) {
        inTrade = true

        if (s.spreadPct > 0) {
          // Aster偏贵 → 做空Aster + 做多Trade
          // 卖Aster（拿bid），买Trade（付ask）
          currentTrade = {
            entryTimestamp: s.timestamp,
            entrySpreadPct: s.spreadPct,
            direction: "long_trade_short_aster",
            entrySellPrice: s.asterBid,
            entryBuyPrice: s.tradeAsk,
            fee: ROUND_TRIP_FEE,
          }
        } else {
          // Trade偏贵 → 做空Trade + 做多Aster
          // 卖Trade（拿bid），买Aster（付ask）
          currentTrade = {
            entryTimestamp: s.timestamp,
            entrySpreadPct: s.spreadPct,
            direction: "long_aster_short_trade",
            entrySellPrice: s.tradeBid,
            entryBuyPrice: s.asterAsk,
            fee: ROUND_TRIP_FEE,
          }
        }
      }
    } else {
      // 检查平仓信号：abs(spread) < 0.02%
      if (s.absSpreadPct < BACKTEST_EXIT) {
        // 平仓：反向操作
        let exitBuyPrice: number
        let exitSellPrice: number

        if (currentTrade.direction === "long_trade_short_aster") {
          // 平仓：买回Aster（付ask），卖出Trade（拿bid）
          exitBuyPrice = s.asterAsk
          exitSellPrice = s.tradeBid
        } else {
          // 平仓：买回Trade（付ask），卖出Aster（拿bid）
          exitBuyPrice = s.tradeAsk
          exitSellPrice = s.asterBid
        }

        // 价差收入 = 开仓价差 - 平仓价差（以名义金额计）
        // 开仓时：卖高买低，赚的是 (sellPrice - buyPrice) / buyPrice
        // 平仓时：反向操作，赚的是 (exitSellPrice - exitBuyPrice) 的收敛
        const entrySpreadAbs = (currentTrade.entrySellPrice! - currentTrade.entryBuyPrice!) / currentTrade.entryBuyPrice!
        const exitSpreadAbs = (exitSellPrice - exitBuyPrice) / exitBuyPrice
        const spreadIncome = (entrySpreadAbs - exitSpreadAbs) * NOTIONAL

        const holdMinutes = (s.timestamp - currentTrade.entryTimestamp!) / 60_000

        trades.push({
          ...currentTrade as BacktestTrade,
          exitTimestamp: s.timestamp,
          exitSpreadPct: s.spreadPct,
          exitBuyPrice,
          exitSellPrice,
          holdMinutes,
          spreadIncome,
          netProfit: spreadIncome - ROUND_TRIP_FEE,
        })

        inTrade = false
        currentTrade = {}
      }
    }
  }

  // 未平仓
  if (inTrade) {
    trades.push({
      ...currentTrade as BacktestTrade,
      exitTimestamp: null,
      exitSpreadPct: null,
      exitBuyPrice: null,
      exitSellPrice: null,
      holdMinutes: null,
      spreadIncome: null,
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
    return
  }

  const completed = trades.filter(t => t.netProfit !== null)
  const uncompleted = trades.filter(t => t.netProfit === null)

  // 表头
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

  // 汇总
  if (completed.length > 0) {
    const totalProfit = completed.reduce((s, t) => s + t.netProfit!, 0)
    const totalIncome = completed.reduce((s, t) => s + t.spreadIncome!, 0)
    const totalFee = completed.reduce((s, t) => s + t.fee, 0)
    const avgHold = completed.reduce((s, t) => s + t.holdMinutes!, 0) / completed.length
    const winCount = completed.filter(t => t.netProfit! > 0).length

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
  backtestTrades(spreads)
}

main()
