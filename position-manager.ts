// 仓位状态机 + positions.json 持久化
// 兼容 arb_strategy v12.md 附录 C 格式

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { STRATEGY } from "./config"

// ============================================================
// 类型
// ============================================================

export type PositionStatus = "opening" | "active" | "closing" | "closed" | "failed"

export type ExitTrigger = "converge" | "fr_bad" | "timeout" | "stoploss" | "manual" | "leg_failed"

export type EntryTrigger = "target_a" | "target_b" | "spread_only"

export type Scenario = "①" | "②" | "③" | "④" | "⑤" | "⑥" | "⑦" | "⑧"

export type TradeDirection = "long_aster_short_trade" | "long_trade_short_aster"

export interface LegInfo {
  readonly platform: "asterdex" | "tradexyz"
  readonly symbol: string          // SDK/API 主键（asterdex: "CLUSDT", tradexyz: "CL"）
  readonly restSymbol?: string     // REST API 格式（仅 tradexyz 需要，如 "xyz:CL"）
  readonly side: 1 | -1            // +1=多头, -1=空头
  orderId?: number
  fillPrice?: number
  fillSize?: number
  fillTimestamp?: number
  unrealizedPnl?: number
}

export interface MonitoringEvent {
  readonly type: string
  readonly timestamp: number
  readonly detail: string
  alreadySent: boolean
}

export interface FrSnapshot {
  readonly timestamp: number
  readonly dailyFr: number
}

export interface PositionPnl {
  readonly spreadIncome: number
  readonly frIncomeActual: number
  readonly feePaid: number
  readonly netActual: number
}

export interface Position {
  readonly id: string
  readonly asset: string
  status: PositionStatus
  readonly dryRun: boolean

  // 入场信息
  readonly entryTrigger: EntryTrigger
  readonly scenario: Scenario
  readonly direction: TradeDirection
  readonly spreadPctAtEntry: number
  readonly dailyFrAtEntry: number
  readonly net3dEstimate: number
  readonly openStartTimestamp: number

  // 两腿
  readonly legs: {
    readonly asterdex: LegInfo
    readonly tradexyz: LegInfo
  }

  // 监控
  readonly monitoringEvents: MonitoringEvent[]
  readonly frHistory: FrSnapshot[]

  // 出场
  exitTrigger?: ExitTrigger
  exitTimestamp?: number
  holdHours?: number

  // 盈亏
  pnl?: PositionPnl
}

// ============================================================
// 管理器
// ============================================================

export class PositionManager {
  private positions: Position[] = []
  private readonly filePath: string

  constructor(filePath: string = "./positions.json") {
    this.filePath = filePath
    this.load()
  }

  // ── 持久化 ──

  load(): void {
    if (!existsSync(this.filePath)) {
      this.positions = []
      return
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8"))
      this.positions = raw.positions ?? []
    } catch {
      this.positions = []
    }
  }

  save(): void {
    const data = JSON.stringify({ version: "2.0", positions: this.positions }, null, 2)
    const tmpPath = this.filePath + ".tmp"
    writeFileSync(tmpPath, data, "utf-8")
    renameSync(tmpPath, this.filePath)
  }

  // ── 生命周期 ──

  createPosition(params: {
    asset: string
    trigger: EntryTrigger
    scenario: Scenario
    direction: TradeDirection
    spreadPct: number
    dailyFr: number
    net3d: number
    dryRun: boolean
    asterSymbol: string
    tradeSymbol: string
    tradeRestSymbol: string    // REST API 格式（如 "xyz:CL"）
  }): Position {
    const now = Date.now()
    const dateStr = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14)
    const rand = Math.random().toString(36).slice(2, 6)
    const id = `${params.asset}_${dateStr}_${rand}`

    // 根据方向决定每腿的多空
    const asterSide: 1 | -1 = params.direction === "long_aster_short_trade" ? 1 : -1
    const tradeSide: 1 | -1 = params.direction === "long_aster_short_trade" ? -1 : 1

    const position: Position = {
      id,
      asset: params.asset,
      status: "opening",
      dryRun: params.dryRun,
      entryTrigger: params.trigger,
      scenario: params.scenario,
      direction: params.direction,
      spreadPctAtEntry: params.spreadPct,
      dailyFrAtEntry: params.dailyFr,
      net3dEstimate: params.net3d,
      openStartTimestamp: now,
      legs: {
        asterdex: { platform: "asterdex", symbol: params.asterSymbol, side: asterSide },
        tradexyz: { platform: "tradexyz", symbol: params.tradeSymbol, restSymbol: params.tradeRestSymbol, side: tradeSide },
      },
      monitoringEvents: [],
      frHistory: [],
    }

    this.positions = [...this.positions, position]
    this.save()
    return position
  }

  updateLegFill(
    positionId: string,
    platform: "asterdex" | "tradexyz",
    fill: { orderId: number; price: number; size: number },
  ): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      const updatedLeg: LegInfo = {
        ...p.legs[platform],
        orderId: fill.orderId,
        fillPrice: fill.price,
        fillSize: fill.size,
        fillTimestamp: Date.now(),
      }
      return {
        ...p,
        legs: { ...p.legs, [platform]: updatedLeg },
      }
    })
    this.save()
  }

  activatePosition(positionId: string): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      if (p.status !== "opening") {
        console.warn(`[WARN] Cannot activate position ${positionId} in status ${p.status}`)
        return p
      }
      return { ...p, status: "active" as const }
    })
    this.save()
  }

  revertToActive(positionId: string): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId || p.status !== "closing") return p
      return { ...p, status: "active" as const, exitTrigger: undefined }
    })
    this.save()
  }

  markClosing(positionId: string, trigger: ExitTrigger): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      if (p.status !== "active") {
        console.warn(`[WARN] Cannot mark closing position ${positionId} in status ${p.status}`)
        return p
      }
      return { ...p, status: "closing" as const, exitTrigger: trigger }
    })
    this.save()
  }

  closePosition(positionId: string, pnl: PositionPnl): void {
    const now = Date.now()
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      if (p.status !== "closing") {
        console.warn(`[WARN] Cannot close position ${positionId} in status ${p.status}`)
        return p
      }
      return {
        ...p,
        status: "closed" as const,
        exitTimestamp: now,
        holdHours: (now - p.openStartTimestamp) / 3_600_000,
        pnl,
      }
    })
    this.save()
  }

  markFailed(positionId: string, reason: string): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      if (p.status === "closed" || p.status === "failed") {
        console.warn(`[WARN] Cannot mark failed position ${positionId} in status ${p.status}`)
        return p
      }
      return {
        ...p,
        status: "failed" as const,
        exitTrigger: "leg_failed" as const,
        exitTimestamp: Date.now(),
        monitoringEvents: [...p.monitoringEvents, {
          type: "failed",
          timestamp: Date.now(),
          detail: reason,
          alreadySent: false,
        }],
      }
    })
    this.save()
  }

  addMonitoringEvent(positionId: string, event: { type: string; detail: string }): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      return {
        ...p,
        monitoringEvents: [...p.monitoringEvents, {
          ...event,
          timestamp: Date.now(),
          alreadySent: false,
        }],
      }
    })
    this.save()
  }

  addFrSnapshot(positionId: string, snapshot: FrSnapshot): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      // H1: 每分钟最多保留 1 条，覆盖同分钟的旧条目（减少 92% 数据量）
      const minuteKey = Math.floor(snapshot.timestamp / 60_000)
      const lastSnap = p.frHistory[p.frHistory.length - 1]
      if (lastSnap && Math.floor(lastSnap.timestamp / 60_000) === minuteKey) {
        // 同一分钟内：覆盖最后一条
        const trimmed = p.frHistory.slice(0, -1)
        return { ...p, frHistory: [...trimmed, snapshot] }
      }
      return { ...p, frHistory: [...p.frHistory, snapshot] }
    })
    // FR 快照不立即 save（高频调用），由外部 tick 结束后统一 save
  }

  updateLegPnl(positionId: string, platform: "asterdex" | "tradexyz", unrealizedPnl: number): void {
    this.positions = this.positions.map(p => {
      if (p.id !== positionId) return p
      const updatedLeg: LegInfo = { ...p.legs[platform], unrealizedPnl }
      return { ...p, legs: { ...p.legs, [platform]: updatedLeg } }
    })
    // 由外部统一 save
  }

  // ── 查询 ──

  getActive(): readonly Position[] {
    return this.positions.filter(p => p.status === "active")
  }

  getOpening(): readonly Position[] {
    return this.positions.filter(p => p.status === "opening")
  }

  getById(id: string): Position | undefined {
    return this.positions.find(p => p.id === id)
  }

  getAll(): readonly Position[] {
    return this.positions
  }

  // ── 出场条件检查 ──

  checkExitConditions(
    pos: Position,
    currentDirectionalSpreadPct: number,
    currentDailyFr: number,
    legPnls: { asterdex: number; tradexyz: number },
  ): ExitTrigger | null {
    // ① 价差收敛（入场方向上的价差降至阈值以下，包括穿越零点变负）
    if (currentDirectionalSpreadPct < STRATEGY.exitConvergencePct) {
      return "converge"
    }

    // ② FR 恶化：按小时结算周期聚合，连续 N 个整点小时 daily_fr < 阈值
    {
      // 将 frHistory 按整点小时分桶，取每小时最后一个快照的 dailyFr
      const hourlyFr = new Map<number, number>()
      for (const snap of pos.frHistory) {
        const hourKey = Math.floor(snap.timestamp / 3_600_000)
        hourlyFr.set(hourKey, snap.dailyFr)
      }
      const hourlyValues = [...hourlyFr.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(e => e[1])
      if (hourlyValues.length >= STRATEGY.exitFrBadConsecutive) {
        const recent = hourlyValues.slice(-STRATEGY.exitFrBadConsecutive)
        const allBad = recent.every(fr => fr < STRATEGY.exitFrBadPerDay)
        if (allBad) return "fr_bad"
      }
    }

    // ③ 超时
    const holdMs = Date.now() - pos.openStartTimestamp
    if (holdMs > STRATEGY.exitTimeoutDays * 24 * 3_600_000) {
      return "timeout"
    }

    // ④ 单腿止损
    if (legPnls.asterdex < -STRATEGY.exitStoplossPerLeg) return "stoploss"
    if (legPnls.tradexyz < -STRATEGY.exitStoplossPerLeg) return "stoploss"

    return null
  }

  // ── 导出（附录 C 格式，供 Python review.py 使用） ──

  exportForReview(): { version: string; trades: unknown[] } {
    return {
      version: "2.0",
      trades: this.positions.map(p => ({
        id: p.id,
        label: p.asset,
        status: p.status,
        dry_run: p.dryRun,
        entry: {
          time: new Date(p.openStartTimestamp).toISOString().replace("T", " ").slice(0, 19),
          timestamp: p.openStartTimestamp / 1000,
          trigger: p.entryTrigger,
          scene: p.scenario,
          direction: p.direction,
          aster_px: p.legs.asterdex.fillPrice ?? 0,
          trade_px: p.legs.tradexyz.fillPrice ?? 0,
          aster_side: p.legs.asterdex.side,
          trade_side: p.legs.tradexyz.side,
          spread_pct: p.spreadPctAtEntry,
          daily_fr_at_entry: p.dailyFrAtEntry,
          net_3d_est: p.net3dEstimate,
          spread_income: Math.abs(p.spreadPctAtEntry) / 100 * STRATEGY.notional,
          params_snapshot: {
            notional: STRATEGY.notional,
            fee_total: STRATEGY.roundTripFee,
            target_a: STRATEGY.targetA,
            target_b: STRATEGY.targetB,
            fr_hold_days: STRATEGY.frHoldDays,
          },
        },
        // L4: 导出 frHistory 和完整 legs 信息
        legs: {
          asterdex: {
            platform: p.legs.asterdex.platform,
            symbol: p.legs.asterdex.symbol,
            side: p.legs.asterdex.side,
            orderId: p.legs.asterdex.orderId ?? null,
            fillPrice: p.legs.asterdex.fillPrice ?? null,
            fillSize: p.legs.asterdex.fillSize ?? null,
            fillTimestamp: p.legs.asterdex.fillTimestamp ?? null,
            unrealizedPnl: p.legs.asterdex.unrealizedPnl ?? null,
          },
          tradexyz: {
            platform: p.legs.tradexyz.platform,
            symbol: p.legs.tradexyz.symbol,
            side: p.legs.tradexyz.side,
            orderId: p.legs.tradexyz.orderId ?? null,
            fillPrice: p.legs.tradexyz.fillPrice ?? null,
            fillSize: p.legs.tradexyz.fillSize ?? null,
            fillTimestamp: p.legs.tradexyz.fillTimestamp ?? null,
            unrealizedPnl: p.legs.tradexyz.unrealizedPnl ?? null,
          },
        },
        fr_history: p.frHistory.map(snap => ({
          timestamp: snap.timestamp,
          time: new Date(snap.timestamp).toISOString().replace("T", " ").slice(0, 19),
          daily_fr: snap.dailyFr,
        })),
        monitoring: p.monitoringEvents,
        exit: p.exitTrigger ? {
          trigger: p.exitTrigger,
          hold_hours: p.holdHours ?? 0,
        } : null,
        pnl: p.pnl ? {
          spread_income_actual: p.pnl.spreadIncome,
          fr_income_actual: p.pnl.frIncomeActual,
          fee_paid: p.pnl.feePaid,
          net_actual: p.pnl.netActual,
        } : null,
      })),
    }
  }
}
