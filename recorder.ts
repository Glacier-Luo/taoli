// 价格数据 Parquet 记录器
// 每 5s 采集一二三级套利资产的订单簿 + funding 数据
// 每 5 分钟 flush 到 Parquet 文件

import { parquetWriteFile } from "hyparquet-writer"
import { mkdirSync, existsSync } from "node:fs"
import { createLogger } from "./logger"

const log = createLogger("recorder")
import {
  type AssetMapping,
  type VwapPriceData,
  type FundingData,
  TRACKED_ASSETS,
  fetchAsterdexDepth,
  fetchAsterdexFunding,
  fetchAsterdexOpenInterest,
  fetchTradeXyzL2Book,
  fetchTradeXyzMeta,
  fetchOstiumPricesRaw,
  orderBookToVwapPriceData,
} from "./shared"

// ============================================================
// 配置
// ============================================================

const POLL_INTERVAL_MS = 5_000       // 5 秒采集
const FLUSH_INTERVAL_MS = 5 * 60_000 // 5 分钟 flush
const DATA_DIR = "./data"

// ============================================================
// 记录行类型
// ============================================================

interface PriceRow {
  timestamp: bigint       // ms epoch
  round: number           // 采集轮次（区分同窗口内不同 tick）
  asset: string
  tier: number
  platform: string        // asterdex / tradexyz / ostium
  bestBid: number
  bestAsk: number
  vwapBid: number
  vwapAsk: number
  bidDepthQty: number     // 0 = oracle 定价（无订单簿）
  askDepthQty: number
  mid: number
  fundingRate: number     // 当前 funding rate
  oraclePrice: number     // 预言机价格
  openInterest: number    // 未平仓量
  isMarketOpen: boolean   // 市场是否开放
}

// ============================================================
// 数据采集
// ============================================================

/**
 * 获取 AsterDex 订单簿 VWAP + funding 数据
 * 注意: 股票永续合约（如 TSLAUSDT）的 premiumIndex 端点可能返回 0，
 * 回测时 fundingRate=0 不代表无 funding 成本，需结合实际费率文档核实
 */
async function fetchAsterdexVwapAndFunding(
  symbol: string,
): Promise<{ vwap: VwapPriceData; funding: FundingData } | null> {
  const [book, fundingData, oi] = await Promise.all([
    fetchAsterdexDepth(symbol, 20),
    fetchAsterdexFunding(symbol),
    fetchAsterdexOpenInterest(symbol),
  ])

  if (!book) return null

  const vwap = orderBookToVwapPriceData(book)
  const funding: FundingData = {
    fundingRate: fundingData?.fundingRate ?? 0,
    fundingIntervalHours: fundingData?.fundingIntervalHours ?? 8,
    oraclePrice: fundingData?.oraclePrice ?? 0,
    openInterest: oi,
  }

  return { vwap, funding }
}

async function collectOneTick(round: number): Promise<PriceRow[]> {
  const rows: PriceRow[] = []
  const now = BigInt(Date.now())

  // 收集各平台需要查询的资产
  const asterdexTasks: { asset: AssetMapping; symbol: string }[] = []
  const tradexyzTasks: { asset: AssetMapping; coin: string }[] = []
  const ostiumAssets: AssetMapping[] = []

  for (const asset of TRACKED_ASSETS) {
    if (asset.asterdex) asterdexTasks.push({ asset, symbol: asset.asterdex })
    if (asset.tradexyz) tradexyzTasks.push({ asset, coin: asset.tradexyz })  // coin = universe name
    if (asset.ostium) ostiumAssets.push(asset)
  }

  // 并行获取所有数据
  const [asterdexResults, tradexyzBookResults, tradexyzMeta, ostiumRaw] = await Promise.all([
    // AsterDex: 订单簿 + funding（每个资产并行）
    Promise.allSettled(
      asterdexTasks.map(async ({ asset, symbol }) => {
        const data = await fetchAsterdexVwapAndFunding(symbol)
        return { asset, data }
      }),
    ),
    // Trade.xyz: 订单簿（每个资产并行）
    Promise.allSettled(
      tradexyzTasks.map(async ({ asset, coin }) => {
        const book = await fetchTradeXyzL2Book(`xyz:${coin}`)
        const vwap = book ? orderBookToVwapPriceData(book) : null
        return { asset, coin, vwap }
      }),
    ),
    // Trade.xyz: meta（含 funding + oraclePrice + OI，一次请求全部）
    fetchTradeXyzMeta(),
    // Ostium: 所有价格（含 isMarketOpen）
    fetchOstiumPricesRaw(),
  ])

  // === AsterDex 行 ===
  for (const result of asterdexResults) {
    if (result.status !== "fulfilled" || !result.value.data) continue
    const { asset, data } = result.value
    rows.push({
      timestamp: now,
      round,
      asset: asset.name,
      tier: asset.tier!,
      platform: "asterdex",
      bestBid: data.vwap.bid,
      bestAsk: data.vwap.ask,
      vwapBid: data.vwap.vwapBid,
      vwapAsk: data.vwap.vwapAsk,
      bidDepthQty: data.vwap.bidDepthQty,
      askDepthQty: data.vwap.askDepthQty,
      mid: data.vwap.mid,
      fundingRate: data.funding.fundingRate,
      oraclePrice: data.funding.oraclePrice,
      openInterest: data.funding.openInterest,
      isMarketOpen: true, // AsterDex 24/7
    })
  }

  // === Trade.xyz 行 ===
  let tradexyzMetaHits = 0
  let tradexyzMetaMisses = 0
  for (const result of tradexyzBookResults) {
    if (result.status !== "fulfilled" || !result.value.vwap) continue
    const { asset, coin, vwap } = result.value
    const meta = tradexyzMeta.get(coin)
    if (meta) tradexyzMetaHits++
    else tradexyzMetaMisses++

    // Trade.xyz RWA 品种跟随传统市场时间，用同资产的 Ostium isMarketOpen 作为参考
    // 若该资产无 Ostium 数据则默认 true（crypto 品种 24/7）
    const ostiumEntry = asset.ostium ? ostiumRaw.get(asset.ostium) : undefined
    const isMarketOpen = ostiumEntry?.isMarketOpen ?? true

    rows.push({
      timestamp: now,
      round,
      asset: asset.name,
      tier: asset.tier!,
      platform: "tradexyz",
      bestBid: vwap.bid,
      bestAsk: vwap.ask,
      vwapBid: vwap.vwapBid,
      vwapAsk: vwap.vwapAsk,
      bidDepthQty: vwap.bidDepthQty,
      askDepthQty: vwap.askDepthQty,
      mid: vwap.mid,
      fundingRate: meta?.funding.fundingRate ?? 0,
      oraclePrice: meta?.funding.oraclePrice ?? 0,
      openInterest: meta?.funding.openInterest ?? 0,
      isMarketOpen,
    })
  }

  if (tradexyzMetaMisses > 0 && round <= 3) {
    console.warn(
      `\x1b[33m[WARN]\x1b[0m Trade.xyz meta 匹配: ${tradexyzMetaHits}/${tradexyzMetaHits + tradexyzMetaMisses}` +
      ` (${tradexyzMetaMisses} 个 coin 未匹配到 funding/OI 数据)`,
    )
  }

  // === Ostium 行（包含市场关闭状态） ===
  for (const asset of ostiumAssets) {
    const entry = ostiumRaw.get(asset.ostium!)
    if (!entry) continue

    rows.push({
      timestamp: now,
      round,
      asset: asset.name,
      tier: asset.tier!,
      platform: "ostium",
      bestBid: entry.bid,
      bestAsk: entry.ask,
      vwapBid: entry.bid,   // oracle 定价即有效价格
      vwapAsk: entry.ask,
      bidDepthQty: 0,        // 0 = oracle 定价，无订单簿
      askDepthQty: 0,
      mid: entry.mid,
      fundingRate: 0,        // Ostium 用 rollover fee 而非 funding rate
      oraclePrice: entry.mid, // oracle 自身价格
      openInterest: 0,       // 需要链上查询，暂不采集
      isMarketOpen: entry.isMarketOpen,
    })
  }

  return rows
}

// ============================================================
// Parquet 写入
// ============================================================

let buffer: PriceRow[] = []
let totalRows = 0
let filesWritten = 0

function getOutputPath(): string {
  const now = new Date()
  const dateDir = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-")
  const timeStr = [
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("-")

  const dir = `${DATA_DIR}/${dateDir}`
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  // 用 HH-MM-SS 避免覆盖，若已存在则递增序列号直到不冲突
  let path = `${dir}/${timeStr}.parquet`
  let seq = 0
  while (existsSync(path)) {
    seq++
    path = `${dir}/${timeStr}_${seq}.parquet`
  }

  return path
}

function flushToParquet() {
  if (buffer.length === 0) return

  const rowCount = buffer.length
  const outputPath = getOutputPath()

  try {
    parquetWriteFile({
      filename: outputPath,
      columnData: [
        { name: "timestamp",      data: buffer.map((r) => r.timestamp),      type: "INT64" },
        { name: "round",          data: buffer.map((r) => r.round),          type: "INT32" },
        { name: "asset",          data: buffer.map((r) => r.asset),          type: "STRING" },
        { name: "tier",           data: buffer.map((r) => r.tier),           type: "INT32" },
        { name: "platform",       data: buffer.map((r) => r.platform),       type: "STRING" },
        { name: "best_bid",       data: buffer.map((r) => r.bestBid),        type: "DOUBLE" },
        { name: "best_ask",       data: buffer.map((r) => r.bestAsk),        type: "DOUBLE" },
        { name: "vwap_bid",       data: buffer.map((r) => r.vwapBid),        type: "DOUBLE" },
        { name: "vwap_ask",       data: buffer.map((r) => r.vwapAsk),        type: "DOUBLE" },
        { name: "bid_depth_qty",  data: buffer.map((r) => r.bidDepthQty),    type: "DOUBLE" },
        { name: "ask_depth_qty",  data: buffer.map((r) => r.askDepthQty),    type: "DOUBLE" },
        { name: "mid",            data: buffer.map((r) => r.mid),            type: "DOUBLE" },
        { name: "funding_rate",   data: buffer.map((r) => r.fundingRate),    type: "DOUBLE" },
        { name: "oracle_price",   data: buffer.map((r) => r.oraclePrice),    type: "DOUBLE" },
        { name: "open_interest",  data: buffer.map((r) => r.openInterest),   type: "DOUBLE" },
        { name: "is_market_open", data: buffer.map((r) => r.isMarketOpen ? 1 : 0), type: "INT32" },
      ],
    })
  } catch (err) {
    // 写入失败，buffer 未清空，数据保留，下次 flush 重试
    log("ERROR", `写入 ${outputPath} 失败，${rowCount} 行保留在缓冲中: ${err instanceof Error ? err.message : err}`)
    return
  }

  // 写入成功才清空 buffer
  buffer = []
  filesWritten++
  totalRows += rowCount
  console.log(
    `\x1b[32m[FLUSH]\x1b[0m ${rowCount} 行 → ${outputPath}` +
    ` | 累计: ${totalRows} 行, ${filesWritten} 文件`,
  )
}

// ============================================================
// 主循环
// ============================================================

async function runRecorder() {
  console.log("\x1b[36m")
  console.log("╔══════════════════════════════════════════════════════════════╗")
  console.log("║           价格数据 Parquet 记录器 v2                        ║")
  console.log("║  平台: AsterDex | Trade.xyz (Hyperliquid) | Ostium         ║")
  console.log(`║  记录 ${TRACKED_ASSETS.length} 个套利资产 | 采集间隔 ${POLL_INTERVAL_MS / 1000}s              ║`)
  console.log(`║  含 funding rate / oracle price / open interest            ║`)
  console.log(`║  Flush 间隔 ${FLUSH_INTERVAL_MS / 60000} 分钟 | 输出目录: ${DATA_DIR}/              ║`)
  console.log("╚══════════════════════════════════════════════════════════════╝")
  console.log("\x1b[0m")

  console.log("监控资产:")
  for (const asset of TRACKED_ASSETS) {
    const platforms = [
      asset.asterdex ? "AsterDex" : null,
      asset.tradexyz ? "Trade.xyz" : null,
      asset.ostium ? "Ostium" : null,
    ].filter(Boolean).join(", ")
    console.log(`  T${asset.tier} | ${asset.name.padEnd(8)} (${asset.category}) → ${platforms}`)
  }
  console.log()

  // 定时 flush
  const flushTimer = setInterval(flushToParquet, FLUSH_INTERVAL_MS)

  // 优雅退出
  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return // 防止重入
    shuttingDown = true
    console.log("\n\x1b[33m[SHUTDOWN]\x1b[0m 正在 flush 剩余数据...")
    clearInterval(flushTimer)
    flushToParquet()
    console.log(`\x1b[33m[SHUTDOWN]\x1b[0m 完成。累计 ${totalRows} 行, ${filesWritten} 文件。`)
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  let round = 0

  while (true) {
    round++
    const startTime = Date.now()

    try {
      const rows = await collectOneTick(round)
      buffer.push(...rows)

      const elapsed = Date.now() - startTime
      const assetCount = new Set(rows.map((r) => r.asset)).size
      const closedCount = rows.filter((r) => !r.isMarketOpen).length

      console.log(
        `\x1b[90m[#${round}]\x1b[0m` +
        ` ${rows.length} 条 (${assetCount} 资产` +
        (closedCount > 0 ? `, ${closedCount} 已关闭` : "") +
        `)` +
        ` | 缓冲: ${buffer.length}` +
        ` | ${elapsed}ms`,
      )
    } catch (err) {
      log("ERROR", `[#${round}] 采集失败: ${err instanceof Error ? err.message : err}`)
    }

    await Bun.sleep(POLL_INTERVAL_MS)
  }
}

runRecorder()
