// 仓位状态机 + SQLite 持久化
// 兼容 arb_strategy v12.md 附录 C 格式

import { Database } from "bun:sqlite"
import { existsSync, readFileSync, renameSync } from "node:fs"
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
  readonly symbol: string          // 平台标识（asterdex: "CLUSDT", tradexyz: "CL"），tradexyz REST API 需加 "xyz:" 前缀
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
// 订单执行记录
// ============================================================

export interface OrderExecution {
  readonly id?: number
  readonly positionId: string
  readonly platform: "asterdex" | "tradexyz"
  readonly action: "open" | "close" | "rollback"
  readonly attempt: number
  readonly reqSide?: string
  readonly reqPrice?: number
  readonly reqSize?: number
  readonly respOrderId?: number
  readonly respStatus?: string
  readonly respFillPrice?: number
  readonly respFillSize?: number
  readonly respError?: string
  readonly slippagePct?: number
  readonly timestamp: number
}

// ============================================================
// DDL
// ============================================================

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  asset TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('opening','active','closing','closed','failed')),
  dry_run INTEGER NOT NULL DEFAULT 0,
  entry_trigger TEXT NOT NULL,
  scenario TEXT NOT NULL,
  direction TEXT NOT NULL,
  spread_pct_at_entry REAL NOT NULL,
  daily_fr_at_entry REAL NOT NULL,
  net_3d_estimate REAL NOT NULL,
  open_start_ts INTEGER NOT NULL,
  exit_trigger TEXT,
  exit_ts INTEGER,
  hold_hours REAL,
  pnl_spread_income REAL,
  pnl_fr_income_actual REAL,
  pnl_fee_paid REAL,
  pnl_net_actual REAL
);

CREATE INDEX IF NOT EXISTS idx_pos_status ON positions(status);
CREATE INDEX IF NOT EXISTS idx_pos_asset ON positions(asset);

CREATE TABLE IF NOT EXISTS legs (
  position_id TEXT NOT NULL REFERENCES positions(id),
  platform TEXT NOT NULL CHECK(platform IN ('asterdex','tradexyz')),
  symbol TEXT NOT NULL,
  side INTEGER NOT NULL CHECK(side IN (1,-1)),
  order_id INTEGER,
  fill_price REAL,
  fill_size REAL,
  fill_ts INTEGER,
  unrealized_pnl REAL DEFAULT 0,
  PRIMARY KEY (position_id, platform)
);

CREATE TABLE IF NOT EXISTS fr_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL REFERENCES positions(id),
  timestamp INTEGER NOT NULL,
  daily_fr REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fr_pos ON fr_snapshots(position_id);

CREATE TABLE IF NOT EXISTS monitoring_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL REFERENCES positions(id),
  type TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  detail TEXT NOT NULL,
  already_sent INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_mon_pos ON monitoring_events(position_id);

CREATE TABLE IF NOT EXISTS order_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL REFERENCES positions(id),
  platform TEXT NOT NULL,
  action TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  req_side TEXT,
  req_price REAL,
  req_size REAL,
  resp_order_id INTEGER,
  resp_status TEXT,
  resp_fill_price REAL,
  resp_fill_size REAL,
  resp_error TEXT,
  slippage_pct REAL,
  timestamp INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oe_pos ON order_executions(position_id);
`

// ============================================================
// 管理器
// ============================================================

export class PositionManager {
  private db: Database

  constructor(dbPath: string = "./taoli.db") {
    let db: Database | null = null
    try {
      db = new Database(dbPath)
      db.exec("PRAGMA journal_mode=WAL")
      db.exec("PRAGMA synchronous=NORMAL")
      db.exec("PRAGMA foreign_keys=ON")
      db.exec(SCHEMA_SQL)
      this.db = db
    } catch {
      // 数据库文件损坏 → 删除后重建
      try { db?.close() } catch {}
      const fs = require("node:fs")
      for (const suffix of ["", "-wal", "-shm"]) {
        try { fs.unlinkSync(dbPath + suffix) } catch {}
      }
      this.db = new Database(dbPath)
      this.db.exec("PRAGMA journal_mode=WAL")
      this.db.exec("PRAGMA synchronous=NORMAL")
      this.db.exec("PRAGMA foreign_keys=ON")
      this.db.exec(SCHEMA_SQL)
    }

    // 自动迁移旧 JSON 文件
    this.migrateFromJson(dbPath)
  }

  // ── 自动迁移 ──

  private migrateFromJson(dbPath: string): void {
    // taoli.db → positions.json, taoli-dry.db → positions-dry.json
    const jsonPath = dbPath.endsWith("-dry.db")
      ? dbPath.replace(/-dry\.db$/, "").replace(/taoli$/, "positions-dry.json")
      : dbPath.replace(/\.db$/, "").replace(/taoli$/, "positions.json")

    if (!existsSync(jsonPath)) return
    // 只在数据库为空时迁移
    const count = this.db.query("SELECT COUNT(*) as n FROM positions").get() as { n: number }
    if (count.n > 0) return

    try {
      const raw = JSON.parse(readFileSync(jsonPath, "utf-8"))
      const positions: Position[] = raw.positions ?? []
      if (positions.length === 0) return

      this.db.exec("BEGIN")
      try {
        for (const p of positions) {
          this.db.run(
            `INSERT INTO positions (id, asset, status, dry_run, entry_trigger, scenario, direction,
              spread_pct_at_entry, daily_fr_at_entry, net_3d_estimate, open_start_ts,
              exit_trigger, exit_ts, hold_hours,
              pnl_spread_income, pnl_fr_income_actual, pnl_fee_paid, pnl_net_actual)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [p.id, p.asset, p.status, p.dryRun ? 1 : 0,
              p.entryTrigger, p.scenario, p.direction,
              p.spreadPctAtEntry, p.dailyFrAtEntry, p.net3dEstimate, p.openStartTimestamp,
              p.exitTrigger ?? null, p.exitTimestamp ?? null, p.holdHours ?? null,
              p.pnl?.spreadIncome ?? null, p.pnl?.frIncomeActual ?? null,
              p.pnl?.feePaid ?? null, p.pnl?.netActual ?? null],
          )
          for (const platform of ["asterdex", "tradexyz"] as const) {
            const leg = p.legs[platform]
            this.db.run(
              `INSERT INTO legs (position_id, platform, symbol, side, order_id, fill_price, fill_size, fill_ts, unrealized_pnl)
               VALUES (?,?,?,?,?,?,?,?,?)`,
              [p.id, platform, leg.symbol, leg.side,
                leg.orderId ?? null, leg.fillPrice ?? null, leg.fillSize ?? null,
                leg.fillTimestamp ?? null, leg.unrealizedPnl ?? 0],
            )
          }
          for (const snap of p.frHistory) {
            this.db.run(
              `INSERT INTO fr_snapshots (position_id, timestamp, daily_fr) VALUES (?,?,?)`,
              [p.id, snap.timestamp, snap.dailyFr],
            )
          }
          for (const evt of p.monitoringEvents) {
            this.db.run(
              `INSERT INTO monitoring_events (position_id, type, timestamp, detail, already_sent)
               VALUES (?,?,?,?,?)`,
              [p.id, evt.type, evt.timestamp, evt.detail, evt.alreadySent ? 1 : 0],
            )
          }
        }
        this.db.exec("COMMIT")
        renameSync(jsonPath, jsonPath + ".migrated")
        console.log(`[INFO] 已迁移 ${positions.length} 个仓位从 ${jsonPath} 到 SQLite`)
      } catch (e) {
        this.db.exec("ROLLBACK")
        console.error(`[ERROR] JSON 迁移失败:`, e)
      }
    } catch {
      // JSON 文件解析失败，忽略
    }
  }

  // ── 组装 Position 对象 ──

  private assemblePosition(row: any): Position {
    const legRows = this.db.query(
      "SELECT * FROM legs WHERE position_id = ?",
    ).all(row.id) as any[]

    const frRows = this.db.query(
      "SELECT timestamp, daily_fr FROM fr_snapshots WHERE position_id = ? ORDER BY timestamp",
    ).all(row.id) as any[]

    const eventRows = this.db.query(
      "SELECT type, timestamp, detail, already_sent FROM monitoring_events WHERE position_id = ? ORDER BY timestamp",
    ).all(row.id) as any[]

    const legs: Record<string, LegInfo> = {}
    for (const l of legRows) {
      legs[l.platform] = {
        platform: l.platform,
        symbol: l.symbol,
        side: l.side as 1 | -1,
        orderId: l.order_id ?? undefined,
        fillPrice: l.fill_price ?? undefined,
        fillSize: l.fill_size ?? undefined,
        fillTimestamp: l.fill_ts ?? undefined,
        unrealizedPnl: l.unrealized_pnl ?? undefined,
      }
    }

    // 确保两腿都存在（防御性）
    if (!legs.asterdex) legs.asterdex = { platform: "asterdex", symbol: "", side: 1 }
    if (!legs.tradexyz) legs.tradexyz = { platform: "tradexyz", symbol: "", side: -1 }

    const pnl: PositionPnl | undefined =
      row.pnl_spread_income != null
        ? {
          spreadIncome: row.pnl_spread_income,
          frIncomeActual: row.pnl_fr_income_actual,
          feePaid: row.pnl_fee_paid,
          netActual: row.pnl_net_actual,
        }
        : undefined

    return {
      id: row.id,
      asset: row.asset,
      status: row.status as PositionStatus,
      dryRun: row.dry_run === 1,
      entryTrigger: row.entry_trigger as EntryTrigger,
      scenario: row.scenario as Scenario,
      direction: row.direction as TradeDirection,
      spreadPctAtEntry: row.spread_pct_at_entry,
      dailyFrAtEntry: row.daily_fr_at_entry,
      net3dEstimate: row.net_3d_estimate,
      openStartTimestamp: row.open_start_ts,
      legs: {
        asterdex: legs.asterdex,
        tradexyz: legs.tradexyz,
      },
      frHistory: frRows.map(r => ({ timestamp: r.timestamp, dailyFr: r.daily_fr })),
      monitoringEvents: eventRows.map(e => ({
        type: e.type,
        timestamp: e.timestamp,
        detail: e.detail,
        alreadySent: e.already_sent === 1,
      })),
      exitTrigger: row.exit_trigger as ExitTrigger | undefined ?? undefined,
      exitTimestamp: row.exit_ts ?? undefined,
      holdHours: row.hold_hours ?? undefined,
      pnl,
    }
  }

  private queryPositions(where: string, params: any[] = []): Position[] {
    const rows = this.db.query(`SELECT * FROM positions ${where}`).all(...params) as any[]
    return rows.map(r => this.assemblePosition(r))
  }

  // ── 持久化兼容（空操作） ──

  load(): void { /* SQLite 在构造函数中打开，无需额外加载 */ }

  save(): void { /* 每个写操作已自带持久化，保留此方法兼容旧调用点 */ }

  // ── 事务包裹 ──

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)()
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
  }): Position {
    const now = Date.now()
    const dateStr = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14)
    const rand = Math.random().toString(36).slice(2, 6)
    const id = `${params.asset}_${dateStr}_${rand}`

    // 根据方向决定每腿的多空
    const asterSide: 1 | -1 = params.direction === "long_aster_short_trade" ? 1 : -1
    const tradeSide: 1 | -1 = params.direction === "long_aster_short_trade" ? -1 : 1

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO positions (id, asset, status, dry_run, entry_trigger, scenario, direction,
          spread_pct_at_entry, daily_fr_at_entry, net_3d_estimate, open_start_ts)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [id, params.asset, "opening", params.dryRun ? 1 : 0,
          params.trigger, params.scenario, params.direction,
          params.spreadPct, params.dailyFr, params.net3d, now],
      )
      this.db.run(
        `INSERT INTO legs (position_id, platform, symbol, side) VALUES (?,?,?,?)`,
        [id, "asterdex", params.asterSymbol, asterSide],
      )
      this.db.run(
        `INSERT INTO legs (position_id, platform, symbol, side) VALUES (?,?,?,?)`,
        [id, "tradexyz", params.tradeSymbol, tradeSide],
      )
    })()

    return this.getById(id)!
  }

  updateLegFill(
    positionId: string,
    platform: "asterdex" | "tradexyz",
    fill: { orderId: number; price: number; size: number },
  ): void {
    this.db.run(
      `UPDATE legs SET order_id=?, fill_price=?, fill_size=?, fill_ts=?
       WHERE position_id=? AND platform=?`,
      [fill.orderId, fill.price, fill.size, Date.now(), positionId, platform],
    )
  }

  activatePosition(positionId: string): void {
    const pos = this.db.query("SELECT status FROM positions WHERE id=?").get(positionId) as any
    if (!pos) return
    if (pos.status !== "opening") {
      console.warn(`[WARN] Cannot activate position ${positionId} in status ${pos.status}`)
      return
    }
    this.db.run(
      `UPDATE positions SET status='active' WHERE id=?`,
      [positionId],
    )
  }

  revertToActive(positionId: string): void {
    this.db.run(
      `UPDATE positions SET status='active', exit_trigger=NULL WHERE id=? AND status='closing'`,
      [positionId],
    )
  }

  markClosing(positionId: string, trigger: ExitTrigger): void {
    const pos = this.db.query("SELECT status FROM positions WHERE id=?").get(positionId) as any
    if (!pos) return
    if (pos.status !== "active") {
      console.warn(`[WARN] Cannot mark closing position ${positionId} in status ${pos.status}`)
      return
    }
    this.db.run(
      `UPDATE positions SET status='closing', exit_trigger=? WHERE id=?`,
      [trigger, positionId],
    )
  }

  closePosition(positionId: string, pnl: PositionPnl): void {
    const pos = this.db.query("SELECT status, open_start_ts FROM positions WHERE id=?").get(positionId) as any
    if (!pos) return
    if (pos.status !== "closing") {
      console.warn(`[WARN] Cannot close position ${positionId} in status ${pos.status}`)
      return
    }
    const now = Date.now()
    this.db.run(
      `UPDATE positions SET status='closed', exit_ts=?, hold_hours=?,
        pnl_spread_income=?, pnl_fr_income_actual=?, pnl_fee_paid=?, pnl_net_actual=?
       WHERE id=?`,
      [now, (now - pos.open_start_ts) / 3_600_000,
        pnl.spreadIncome, pnl.frIncomeActual, pnl.feePaid, pnl.netActual,
        positionId],
    )
  }

  markFailed(positionId: string, reason: string): void {
    const pos = this.db.query("SELECT status FROM positions WHERE id=?").get(positionId) as any
    if (!pos) return
    if (pos.status === "closed" || pos.status === "failed") {
      console.warn(`[WARN] Cannot mark failed position ${positionId} in status ${pos.status}`)
      return
    }
    const now = Date.now()
    this.db.transaction(() => {
      this.db.run(
        `UPDATE positions SET status='failed', exit_trigger='leg_failed', exit_ts=? WHERE id=?`,
        [now, positionId],
      )
      this.db.run(
        `INSERT INTO monitoring_events (position_id, type, timestamp, detail, already_sent)
         VALUES (?,?,?,?,?)`,
        [positionId, "failed", now, reason, 0],
      )
    })()
  }

  addMonitoringEvent(positionId: string, event: { type: string; detail: string }): void {
    this.db.run(
      `INSERT INTO monitoring_events (position_id, type, timestamp, detail, already_sent)
       VALUES (?,?,?,?,?)`,
      [positionId, event.type, Date.now(), event.detail, 0],
    )
  }

  addFrSnapshot(positionId: string, snapshot: FrSnapshot): void {
    const minuteKey = Math.floor(snapshot.timestamp / 60_000)
    // 查最后一条的 minute key
    const last = this.db.query(
      `SELECT id, timestamp FROM fr_snapshots WHERE position_id=? ORDER BY timestamp DESC LIMIT 1`,
    ).get(positionId) as { id: number; timestamp: number } | null

    if (last && Math.floor(last.timestamp / 60_000) === minuteKey) {
      // 同一分钟：覆盖
      this.db.run(
        `UPDATE fr_snapshots SET timestamp=?, daily_fr=? WHERE id=?`,
        [snapshot.timestamp, snapshot.dailyFr, last.id],
      )
    } else {
      this.db.run(
        `INSERT INTO fr_snapshots (position_id, timestamp, daily_fr) VALUES (?,?,?)`,
        [positionId, snapshot.timestamp, snapshot.dailyFr],
      )
    }
  }

  updateLegPnl(positionId: string, platform: "asterdex" | "tradexyz", unrealizedPnl: number): void {
    this.db.run(
      `UPDATE legs SET unrealized_pnl=? WHERE position_id=? AND platform=?`,
      [unrealizedPnl, positionId, platform],
    )
  }

  // ── 查询 ──

  getActive(): readonly Position[] {
    return this.queryPositions("WHERE status='active'")
  }

  getOpening(): readonly Position[] {
    return this.queryPositions("WHERE status='opening'")
  }

  getById(id: string): Position | undefined {
    const row = this.db.query("SELECT * FROM positions WHERE id=?").get(id) as any
    if (!row) return undefined
    return this.assemblePosition(row)
  }

  getAll(): readonly Position[] {
    return this.queryPositions("")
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

  // ── 订单执行日志 ──

  logOrderExecution(exec: Omit<OrderExecution, "id" | "timestamp"> & { timestamp?: number }): void {
    this.db.run(
      `INSERT INTO order_executions (position_id, platform, action, attempt,
        req_side, req_price, req_size, resp_order_id, resp_status,
        resp_fill_price, resp_fill_size, resp_error, slippage_pct, timestamp)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [exec.positionId, exec.platform, exec.action, exec.attempt,
        exec.reqSide ?? null, exec.reqPrice ?? null, exec.reqSize ?? null,
        exec.respOrderId ?? null, exec.respStatus ?? null,
        exec.respFillPrice ?? null, exec.respFillSize ?? null,
        exec.respError ?? null, exec.slippagePct ?? null,
        exec.timestamp ?? Date.now()],
    )
  }

  getOrderExecutions(positionId: string): OrderExecution[] {
    const rows = this.db.query(
      `SELECT * FROM order_executions WHERE position_id=? ORDER BY timestamp`,
    ).all(positionId) as any[]
    return rows.map(r => ({
      id: r.id,
      positionId: r.position_id,
      platform: r.platform,
      action: r.action,
      attempt: r.attempt,
      reqSide: r.req_side ?? undefined,
      reqPrice: r.req_price ?? undefined,
      reqSize: r.req_size ?? undefined,
      respOrderId: r.resp_order_id ?? undefined,
      respStatus: r.resp_status ?? undefined,
      respFillPrice: r.resp_fill_price ?? undefined,
      respFillSize: r.resp_fill_size ?? undefined,
      respError: r.resp_error ?? undefined,
      slippagePct: r.slippage_pct ?? undefined,
      timestamp: r.timestamp,
    }))
  }

  // ── 关闭数据库 ──

  close(): void {
    this.db.close()
  }

  // ── 导出（附录 C 格式，供 Python review.py 使用） ──

  exportForReview(): { version: string; trades: unknown[] } {
    const all = this.getAll()
    return {
      version: "2.0",
      trades: all.map(p => ({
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
