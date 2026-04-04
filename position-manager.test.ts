import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { unlinkSync } from "node:fs"
import { PositionManager, type Position } from "./position-manager"
import { STRATEGY } from "./config"

let pm: PositionManager
let tmpPath: string

beforeEach(() => {
  tmpPath = `/tmp/test-positions-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  pm = new PositionManager(tmpPath)
})

afterEach(() => {
  try { unlinkSync(tmpPath) } catch {}
})

const defaultParams = {
  asset: "CL",
  trigger: "target_a" as const,
  scenario: "①" as const,
  direction: "long_aster_short_trade" as const,
  spreadPct: 0.15,
  dailyFr: 0.5,
  net3d: 1.2,
  dryRun: true,
  asterSymbol: "CLUSD",
  tradeSymbol: "CL",
}

// ============================================================
// createPosition
// ============================================================

describe("createPosition", () => {
  test("返回 status='opening'，id 包含资产名", () => {
    const pos = pm.createPosition(defaultParams)
    expect(pos.status).toBe("opening")
    expect(pos.id).toStartWith("CL_")
    expect(pos.asset).toBe("CL")
  })

  test("long_aster_short_trade → aster.side=1, trade.side=-1", () => {
    const pos = pm.createPosition(defaultParams)
    expect(pos.legs.asterdex.side).toBe(1)
    expect(pos.legs.tradexyz.side).toBe(-1)
  })

  test("long_trade_short_aster → aster.side=-1, trade.side=1", () => {
    const pos = pm.createPosition({
      ...defaultParams,
      direction: "long_trade_short_aster",
    })
    expect(pos.legs.asterdex.side).toBe(-1)
    expect(pos.legs.tradexyz.side).toBe(1)
  })

  test("持久化到文件", () => {
    pm.createPosition(defaultParams)
    const pm2 = new PositionManager(tmpPath)
    expect(pm2.getAll().length).toBe(1)
    expect(pm2.getAll()[0]!.asset).toBe("CL")
  })

  test("多个仓位累加", () => {
    pm.createPosition(defaultParams)
    pm.createPosition({ ...defaultParams, asset: "XAU" })
    expect(pm.getAll().length).toBe(2)
  })
})

// ============================================================
// 状态机流转
// ============================================================

describe("状态机流转", () => {
  test("opening → active", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    expect(pm.getById(pos.id)!.status).toBe("active")
  })

  test("active → closing", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    pm.markClosing(pos.id, "converge")
    const updated = pm.getById(pos.id)!
    expect(updated.status).toBe("closing")
    expect(updated.exitTrigger).toBe("converge")
  })

  test("closing → closed (设 pnl + exitTimestamp)", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    pm.markClosing(pos.id, "converge")
    const pnl = { spreadIncome: 1, frIncomeActual: 0.1, feePaid: 0.098, netActual: 1.002 }
    pm.closePosition(pos.id, pnl)
    const updated = pm.getById(pos.id)!
    expect(updated.status).toBe("closed")
    expect(updated.pnl).toEqual(pnl)
    expect(updated.exitTimestamp).toBeDefined()
    expect(updated.holdHours).toBeDefined()
  })

  test("any → failed", () => {
    const pos = pm.createPosition(defaultParams)
    pm.markFailed(pos.id, "test failure")
    expect(pm.getById(pos.id)!.status).toBe("failed")
  })

  test("active → failed", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    pm.markFailed(pos.id, "error")
    expect(pm.getById(pos.id)!.status).toBe("failed")
  })

  test("closing → active (revertToActive)", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    pm.markClosing(pos.id, "timeout")
    pm.revertToActive(pos.id)
    const updated = pm.getById(pos.id)!
    expect(updated.status).toBe("active")
    expect(updated.exitTrigger).toBeUndefined()
  })

  test("非法转换 active→activate 不 crash，状态不变", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    pm.activatePosition(pos.id) // 重复激活
    expect(pm.getById(pos.id)!.status).toBe("active")
  })

  test("非法转换 opening→closing 不 crash，状态不变", () => {
    const pos = pm.createPosition(defaultParams)
    pm.markClosing(pos.id, "converge") // opening 不能直接 closing
    expect(pm.getById(pos.id)!.status).toBe("opening")
  })

  test("closed → failed 不变", () => {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    pm.markClosing(pos.id, "converge")
    pm.closePosition(pos.id, { spreadIncome: 0, frIncomeActual: 0, feePaid: 0, netActual: 0 })
    pm.markFailed(pos.id, "test")
    expect(pm.getById(pos.id)!.status).toBe("closed")
  })
})

// ============================================================
// checkExitConditions
// ============================================================

describe("checkExitConditions", () => {
  function makeActivePos(overrides?: Partial<Position>): Position {
    const pos = pm.createPosition(defaultParams)
    pm.activatePosition(pos.id)
    if (overrides) {
      // 用反射方式修改内部字段用于测试
      const current = pm.getById(pos.id)!
      Object.assign(current, overrides)
    }
    return pm.getById(pos.id)!
  }

  test("converge — spreadPct < 0.02 → 'converge'", () => {
    const pos = makeActivePos()
    const result = pm.checkExitConditions(pos, 0.01, 1.0, { asterdex: 0, tradexyz: 0 })
    expect(result).toBe("converge")
  })

  test("converge 边界 — spreadPct = 0.02 → null", () => {
    const pos = makeActivePos()
    const result = pm.checkExitConditions(pos, 0.02, 1.0, { asterdex: 0, tradexyz: 0 })
    expect(result).toBeNull()
  })

  test("fr_bad — 2 个不同整点小时 dailyFr < -0.02 → 'fr_bad'", () => {
    const pos = makeActivePos()
    const now = Date.now()
    const hour1 = Math.floor(now / 3_600_000) * 3_600_000
    const hour2 = hour1 + 3_600_000
    pm.addFrSnapshot(pos.id, { timestamp: hour1 + 1000, dailyFr: -0.05 })
    pm.addFrSnapshot(pos.id, { timestamp: hour2 + 1000, dailyFr: -0.05 })
    const updated = pm.getById(pos.id)!
    const result = pm.checkExitConditions(updated, 0.5, -0.05, { asterdex: 0, tradexyz: 0 })
    expect(result).toBe("fr_bad")
  })

  test("fr_bad 不足 — 仅 1 个小时 → null", () => {
    const pos = makeActivePos()
    const now = Date.now()
    pm.addFrSnapshot(pos.id, { timestamp: now, dailyFr: -0.05 })
    const updated = pm.getById(pos.id)!
    const result = pm.checkExitConditions(updated, 0.5, -0.05, { asterdex: 0, tradexyz: 0 })
    expect(result).toBeNull()
  })

  test("timeout — 持仓超 7 天 → 'timeout'", () => {
    const pos = makeActivePos({
      openStartTimestamp: Date.now() - STRATEGY.exitTimeoutDays * 24 * 3_600_000 - 1,
    })
    const result = pm.checkExitConditions(pos, 0.5, 1.0, { asterdex: 0, tradexyz: 0 })
    expect(result).toBe("timeout")
  })

  test("timeout 边界 — 恰好 7 天 → null（不是 strictly greater）", () => {
    const pos = makeActivePos({
      openStartTimestamp: Date.now() - STRATEGY.exitTimeoutDays * 24 * 3_600_000,
    })
    const result = pm.checkExitConditions(pos, 0.5, 1.0, { asterdex: 0, tradexyz: 0 })
    expect(result).toBeNull()
  })

  test("stoploss — asterdex PnL < -7.5 → 'stoploss'", () => {
    const pos = makeActivePos()
    const result = pm.checkExitConditions(pos, 0.5, 1.0, { asterdex: -8, tradexyz: 0 })
    expect(result).toBe("stoploss")
  })

  test("stoploss — tradexyz PnL < -7.5 → 'stoploss'", () => {
    const pos = makeActivePos()
    const result = pm.checkExitConditions(pos, 0.5, 1.0, { asterdex: 0, tradexyz: -8 })
    expect(result).toBe("stoploss")
  })

  test("stoploss 边界 — PnL = -7.5 → null", () => {
    const pos = makeActivePos()
    const result = pm.checkExitConditions(pos, 0.5, 1.0, { asterdex: -7.5, tradexyz: 0 })
    expect(result).toBeNull()
  })

  test("无条件触发 → null", () => {
    const pos = makeActivePos()
    const result = pm.checkExitConditions(pos, 0.5, 1.0, { asterdex: 0, tradexyz: 0 })
    expect(result).toBeNull()
  })

  test("优先级 — converge 优先于 timeout", () => {
    const pos = makeActivePos({
      openStartTimestamp: Date.now() - STRATEGY.exitTimeoutDays * 24 * 3_600_000 - 1,
    })
    const result = pm.checkExitConditions(pos, 0.01, 1.0, { asterdex: 0, tradexyz: 0 })
    expect(result).toBe("converge")
  })
})

// ============================================================
// addFrSnapshot
// ============================================================

describe("addFrSnapshot", () => {
  test("追加 frHistory", () => {
    const pos = pm.createPosition(defaultParams)
    pm.addFrSnapshot(pos.id, { timestamp: 1000000, dailyFr: 0.5 })
    expect(pm.getById(pos.id)!.frHistory.length).toBe(1)
  })

  test("同分钟去重 — 替换最后一条", () => {
    const pos = pm.createPosition(defaultParams)
    const base = Math.floor(Date.now() / 60_000) * 60_000
    pm.addFrSnapshot(pos.id, { timestamp: base + 1000, dailyFr: 0.5 })
    pm.addFrSnapshot(pos.id, { timestamp: base + 2000, dailyFr: 0.8 })
    const history = pm.getById(pos.id)!.frHistory
    expect(history.length).toBe(1)
    expect(history[0]!.dailyFr).toBe(0.8)
  })

  test("不同分钟 — 追加新条目", () => {
    const pos = pm.createPosition(defaultParams)
    const base = Math.floor(Date.now() / 60_000) * 60_000
    pm.addFrSnapshot(pos.id, { timestamp: base, dailyFr: 0.5 })
    pm.addFrSnapshot(pos.id, { timestamp: base + 60_000, dailyFr: 0.8 })
    expect(pm.getById(pos.id)!.frHistory.length).toBe(2)
  })
})

// ============================================================
// 持久化
// ============================================================

describe("持久化", () => {
  test("新 PositionManager 加载已有文件", () => {
    pm.createPosition(defaultParams)
    const pm2 = new PositionManager(tmpPath)
    expect(pm2.getAll().length).toBe(1)
  })

  test("文件不存在 → 空启动", () => {
    const pm2 = new PositionManager("/tmp/nonexistent-" + Date.now() + ".json")
    expect(pm2.getAll().length).toBe(0)
  })

  test("损坏的 JSON 文件 → 空启动不 crash", () => {
    const corruptPath = `/tmp/test-corrupt-${Date.now()}.json`
    require("node:fs").writeFileSync(corruptPath, "{{not valid json!!")
    const pm2 = new PositionManager(corruptPath)
    expect(pm2.getAll().length).toBe(0)
    try { require("node:fs").unlinkSync(corruptPath) } catch {}
  })
})

// ============================================================
// updateLegFill
// ============================================================

describe("updateLegFill", () => {
  test("填充 asterdex 腿 — 设置 orderId/fillPrice/fillSize", () => {
    const pos = pm.createPosition(defaultParams)
    pm.updateLegFill(pos.id, "asterdex", { orderId: 42, price: 99.5, size: 1.5 })
    const updated = pm.getById(pos.id)!
    expect(updated.legs.asterdex.orderId).toBe(42)
    expect(updated.legs.asterdex.fillPrice).toBe(99.5)
    expect(updated.legs.asterdex.fillSize).toBe(1.5)
    expect(updated.legs.asterdex.fillTimestamp).toBeDefined()
  })

  test("填充 tradexyz 腿", () => {
    const pos = pm.createPosition(defaultParams)
    pm.updateLegFill(pos.id, "tradexyz", { orderId: 99, price: 100.2, size: 2.0 })
    const updated = pm.getById(pos.id)!
    expect(updated.legs.tradexyz.orderId).toBe(99)
    expect(updated.legs.tradexyz.fillPrice).toBe(100.2)
  })

  test("不存在的 positionId → 不 crash，数据不变", () => {
    pm.createPosition(defaultParams)
    pm.updateLegFill("nonexistent_id", "asterdex", { orderId: 1, price: 100, size: 1 })
    expect(pm.getAll().length).toBe(1)
  })

  test("持久化到文件", () => {
    const pos = pm.createPosition(defaultParams)
    pm.updateLegFill(pos.id, "asterdex", { orderId: 7, price: 50, size: 3 })
    const pm2 = new PositionManager(tmpPath)
    expect(pm2.getById(pos.id)!.legs.asterdex.fillPrice).toBe(50)
  })
})

// ============================================================
// updateLegPnl
// ============================================================

describe("updateLegPnl", () => {
  test("更新 asterdex unrealizedPnl", () => {
    const pos = pm.createPosition(defaultParams)
    pm.updateLegPnl(pos.id, "asterdex", -1.5)
    const updated = pm.getById(pos.id)!
    expect(updated.legs.asterdex.unrealizedPnl).toBe(-1.5)
  })

  test("更新 tradexyz unrealizedPnl", () => {
    const pos = pm.createPosition(defaultParams)
    pm.updateLegPnl(pos.id, "tradexyz", 2.3)
    const updated = pm.getById(pos.id)!
    expect(updated.legs.tradexyz.unrealizedPnl).toBe(2.3)
  })

  test("不存在的 positionId → 不 crash", () => {
    pm.createPosition(defaultParams)
    pm.updateLegPnl("nonexistent_id", "asterdex", 5)
    expect(pm.getAll().length).toBe(1)
  })
})

// ============================================================
// 查询方法
// ============================================================

describe("查询方法", () => {
  test("getById 不存在的 ID → undefined", () => {
    expect(pm.getById("nonexistent")).toBeUndefined()
  })

  test("getActive — 只返回 active 状态", () => {
    const pos1 = pm.createPosition(defaultParams)
    const pos2 = pm.createPosition({ ...defaultParams, asset: "XAU" })
    pm.activatePosition(pos1.id)
    // pos1=active, pos2=opening
    expect(pm.getActive().length).toBe(1)
    expect(pm.getActive()[0]!.id).toBe(pos1.id)
  })

  test("getOpening — 只返回 opening 状态", () => {
    const pos1 = pm.createPosition(defaultParams)
    pm.createPosition({ ...defaultParams, asset: "XAU" })
    pm.activatePosition(pos1.id)
    expect(pm.getOpening().length).toBe(1)
  })
})

// ============================================================
// addMonitoringEvent
// ============================================================

describe("addMonitoringEvent", () => {
  test("追加事件", () => {
    const pos = pm.createPosition(defaultParams)
    pm.addMonitoringEvent(pos.id, { type: "fr_warning", detail: "FR 恶化" })
    const updated = pm.getById(pos.id)!
    expect(updated.monitoringEvents.length).toBe(1)
    expect(updated.monitoringEvents[0]!.type).toBe("fr_warning")
  })

  test("多次追加累加", () => {
    const pos = pm.createPosition(defaultParams)
    pm.addMonitoringEvent(pos.id, { type: "a", detail: "first" })
    pm.addMonitoringEvent(pos.id, { type: "b", detail: "second" })
    expect(pm.getById(pos.id)!.monitoringEvents.length).toBe(2)
  })
})
