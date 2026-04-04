import { describe, test, expect } from "bun:test"
import { classifyScenario, computeDailyFr, toSigFigs, computeClosePnl } from "./trader"
import { STRATEGY } from "./config"
import type { Position } from "./position-manager"

// ============================================================
// classifyScenario — 8 种场景
// ============================================================

describe("classifyScenario", () => {
  // spreadPositive=true → 空 Aster(side=-1) + 多 Trade(side=1)
  // asterSide=-1 时：asterPays = (-1)*fr > 0 即 fr < 0
  //                  tradePays = (1)*fr > 0 即 fr > 0

  test("① spread>0, 都不付 → skip=false, needsFrVerify=false", () => {
    // asterSide=-1, asterFr=0.001(>0, asterPays=(-1)*0.001<0=false), tradeFr=-0.001(<0, tradePays=(1)*(-0.001)<0=false)
    const r = classifyScenario(true, -1, 0.001, -0.001)
    expect(r.scenario).toBe("①")
    expect(r.skip).toBe(false)
    expect(r.needsFrVerify).toBe(false)
  })

  test("② spread>0, trade 付 → skip=false", () => {
    // tradePays: (1)*0.001>0=true, asterPays: (-1)*0.001<0=false
    const r = classifyScenario(true, -1, 0.001, 0.001)
    expect(r.scenario).toBe("②")
    expect(r.skip).toBe(false)
  })

  test("③ spread>0, aster 付 → needsFrVerify=true", () => {
    // asterPays: (-1)*(-0.001)>0=true, tradePays: (1)*(-0.001)<0=false
    const r = classifyScenario(true, -1, -0.001, -0.001)
    expect(r.scenario).toBe("③")
    expect(r.needsFrVerify).toBe(true)
  })

  test("④ spread>0, 都付 → skip=true", () => {
    // asterPays: (-1)*(-0.001)>0=true, tradePays: (1)*(0.001)>0=true
    const r = classifyScenario(true, -1, -0.001, 0.001)
    expect(r.scenario).toBe("④")
    expect(r.skip).toBe(true)
  })

  // spreadPositive=false → 多 Aster(side=1) + 空 Trade(side=-1)
  // asterSide=1: asterPays = (1)*fr > 0 即 fr > 0
  //              tradePays = (-1)*fr > 0 即 fr < 0

  test("⑤ spread<0, 都不付 → skip=false", () => {
    // asterPays: (1)*(-0.001)<0=false, tradePays: (-1)*(0.001)<0=false
    const r = classifyScenario(false, 1, -0.001, 0.001)
    expect(r.scenario).toBe("⑤")
    expect(r.skip).toBe(false)
  })

  test("⑥ spread<0, aster 付 → needsFrVerify=true", () => {
    // asterPays: (1)*(0.001)>0=true, tradePays: (-1)*(0.001)<0=false
    const r = classifyScenario(false, 1, 0.001, 0.001)
    expect(r.scenario).toBe("⑥")
    expect(r.needsFrVerify).toBe(true)
  })

  test("⑦ spread<0, trade 付 → skip=false", () => {
    // asterPays: (1)*(-0.001)<0=false, tradePays: (-1)*(-0.001)>0=true
    const r = classifyScenario(false, 1, -0.001, -0.001)
    expect(r.scenario).toBe("⑦")
    expect(r.skip).toBe(false)
  })

  test("⑧ spread<0, 都付 → skip=true", () => {
    // asterPays: (1)*(0.001)>0=true, tradePays: (-1)*(-0.001)>0=true
    const r = classifyScenario(false, 1, 0.001, -0.001)
    expect(r.scenario).toBe("⑧")
    expect(r.skip).toBe(true)
  })
})

describe("classifyScenario — 边界", () => {
  test("FR=0 → 都不付", () => {
    const r = classifyScenario(true, -1, 0, 0)
    expect(r.scenario).toBe("①")
    expect(r.skip).toBe(false)
  })

  test("FR=0 + spreadPositive=false → ⑤", () => {
    const r = classifyScenario(false, 1, 0, 0)
    expect(r.scenario).toBe("⑤")
  })
})

// ============================================================
// computeDailyFr
// ============================================================

describe("computeDailyFr", () => {
  test("1h+1h, asterSide=1", () => {
    // asterDaily = -0.001 * 1 * 24 = -0.024
    // tradeDaily = -0.0005 * (-1) * 24 = 0.012
    // total = (-0.024 + 0.012) * 100 = -1.2
    const result = computeDailyFr(0.001, 0.0005, 1, 1, 1)
    expect(result).toBeCloseTo(-1.2, 10)
  })

  test("8h+1h (股票类资产), asterSide=-1", () => {
    // asterDaily = -0.008 * (-1) * (24/8) = 0.008 * 3 = 0.024
    // tradeDaily = -0.0001 * (1) * 24 = -0.0024
    // total = (0.024 - 0.0024) * 100 = 2.16
    const result = computeDailyFr(0.008, 0.0001, -1, 8, 1)
    expect(result).toBeCloseTo(2.16, 10)
  })

  test("4h+1h, asterSide=1", () => {
    // asterDaily = -(-0.004) * 1 * 6 = 0.024
    // tradeDaily = -(0.0002) * (-1) * 24 = 0.0048
    // total = (0.024 + 0.0048) * 100 = 2.88
    const result = computeDailyFr(-0.004, 0.0002, 1, 4, 1)
    expect(result).toBeCloseTo(2.88, 10)
  })

  test("interval ≤ 0 → 返回 0", () => {
    expect(computeDailyFr(0.001, 0.001, 1, 0, 1)).toBe(0)
    expect(computeDailyFr(0.001, 0.001, 1, 1, -1)).toBe(0)
  })

  test("双 FR=0 → 返回 0", () => {
    expect(computeDailyFr(0, 0, 1, 1, 1)).toBe(0)
  })
})

// ============================================================
// toSigFigs
// ============================================================

describe("toSigFigs", () => {
  test("123.456 → 5位有效 → '123.46'", () => {
    expect(toSigFigs(123.456)).toBe("123.46")
  })

  test("0.0012345 → '0.0012345'", () => {
    expect(toSigFigs(0.0012345)).toBe("0.0012345")
  })

  test("98765.4321 → '98765'", () => {
    expect(toSigFigs(98765.4321)).toBe("98765")
  })

  test("0 → '0'", () => expect(toSigFigs(0)).toBe("0"))
  test("NaN → '0'", () => expect(toSigFigs(NaN)).toBe("0"))
  test("Infinity → '0'", () => expect(toSigFigs(Infinity)).toBe("0"))

  test("自定义 sigFigs=3", () => {
    expect(toSigFigs(123.456, 3)).toBe("123")
  })

  test("sigFigs=1 — 只保留 1 位有效数字", () => {
    expect(toSigFigs(7.89, 1)).toBe("8")
  })

  test("负数 — 保留符号", () => {
    expect(toSigFigs(-123.456)).toBe("-123.46")
  })

  test("非常小的数 — 1e-10", () => {
    expect(toSigFigs(1e-10)).toBe("1e-10")
  })
})

// ============================================================
// computeClosePnl
// ============================================================

function makePosition(overrides: Partial<Position> & {
  asterEntry: number
  tradeEntry: number
  asterSide: 1 | -1
}): Position {
  const { asterEntry, tradeEntry, asterSide, ...rest } = overrides
  return {
    id: "test_001",
    asset: "TEST",
    status: "closing",
    trigger: "target_a",
    scenario: "①",
    direction: asterSide === 1 ? "long_aster_short_trade" : "long_trade_short_aster",
    spreadPctAtEntry: 0.1,
    dailyFrAtEntry: 0.5,
    net3dAtEntry: 1.0,
    dryRun: true,
    openStartTimestamp: Date.now() - 3600_000,
    exitTrigger: "converge",
    exitTimestamp: undefined,
    holdHours: undefined,
    pnl: undefined,
    monitoringEvents: [],
    frHistory: [],
    legs: {
      asterdex: {
        platform: "asterdex",
        symbol: "TESTUSD",
        side: asterSide,
        orderId: 1,
        fillPrice: asterEntry,
        fillSize: 1,
        fillTimestamp: Date.now() - 3600_000,
        unrealizedPnl: 0,
      },
      tradexyz: {
        platform: "tradexyz",
        symbol: "TEST",
        side: -asterSide as 1 | -1,
        orderId: 2,
        fillPrice: tradeEntry,
        fillSize: 1,
        fillTimestamp: Date.now() - 3600_000,
        unrealizedPnl: 0,
      },
    },
    ...rest,
  } as Position
}

describe("computeClosePnl", () => {
  test("正常盈利 — aster 多买 100 卖 101, trade 空卖 100 买 99", () => {
    const pos = makePosition({ asterEntry: 100, tradeEntry: 100, asterSide: 1 })
    const pnl = computeClosePnl(pos, 101, 99)
    // asterPnl = 100 * (101/100 - 1) * 1 = 1.0
    // tradePnl = 100 * (99/100 - 1) * (-1) = 1.0
    // spreadIncome = 2.0
    expect(pnl.spreadIncome).toBeCloseTo(2.0, 10)
    expect(pnl.frIncomeActual).toBe(0)
    expect(pnl.feePaid).toBe(STRATEGY.roundTripFee)
    expect(pnl.netActual).toBeCloseTo(2.0 - STRATEGY.roundTripFee, 10)
  })

  test("无退出价 → 使用入场价，spreadIncome=0", () => {
    const pos = makePosition({ asterEntry: 100, tradeEntry: 100, asterSide: 1 })
    const pnl = computeClosePnl(pos)
    expect(pnl.spreadIncome).toBe(0)
  })

  test("有 frHistory → frIncomeActual 正确计算", () => {
    const openTime = Date.now() - 7200_000 // 2 小时前
    const pos = makePosition({
      asterEntry: 100,
      tradeEntry: 100,
      asterSide: 1,
      openStartTimestamp: openTime,
      frHistory: [
        { timestamp: openTime + 3600_000, dailyFr: 2.4 },  // 第 1 小时快照
        { timestamp: openTime + 7200_000, dailyFr: 2.4 },  // 第 2 小时快照
      ],
    })
    const pnl = computeClosePnl(pos, 100, 100)
    // 第 1 个快照: dtSec = (openTime+3600000 - openTime)/1000 = 3600
    //   income = 2.4 / 24 / 3600 * 3600 = 2.4/24 = 0.1
    // 第 2 个快照: dtSec = 3600
    //   income = 2.4 / 24 / 3600 * 3600 = 0.1
    // total = 0.2
    expect(pnl.frIncomeActual).toBeCloseTo(0.2, 6)
  })

  test("入场价=0 → 该腿 PnL=0", () => {
    const pos = makePosition({ asterEntry: 0, tradeEntry: 100, asterSide: 1 })
    const pnl = computeClosePnl(pos, 101, 99)
    // asterPnl = 0 (entry=0 guard)
    // tradePnl = 100 * (99/100 - 1) * (-1) = 1.0
    expect(pnl.spreadIncome).toBeCloseTo(1.0, 10)
  })

  test("亏损场景 — 价格逆向移动", () => {
    const pos = makePosition({ asterEntry: 100, tradeEntry: 100, asterSide: 1 })
    const pnl = computeClosePnl(pos, 99, 101)
    // asterPnl = 100 * (99/100 - 1) * 1 = -1.0
    // tradePnl = 100 * (101/100 - 1) * (-1) = -1.0
    // spreadIncome = -2.0
    expect(pnl.spreadIncome).toBeCloseTo(-2.0, 10)
    expect(pnl.netActual).toBeLessThan(0)
  })

  test("单条 frHistory — 正确积分", () => {
    const openTime = Date.now() - 3600_000
    const pos = makePosition({
      asterEntry: 100,
      tradeEntry: 100,
      asterSide: 1,
      openStartTimestamp: openTime,
      frHistory: [
        { timestamp: openTime + 3600_000, dailyFr: 4.8 },
      ],
    })
    const pnl = computeClosePnl(pos, 100, 100)
    // dtSec = 3600, income = 4.8 / 24 / 3600 * 3600 = 4.8/24 = 0.2
    expect(pnl.frIncomeActual).toBeCloseTo(0.2, 6)
  })

  test("asterSide=-1 — 反向仓位 PnL", () => {
    const pos = makePosition({ asterEntry: 100, tradeEntry: 100, asterSide: -1 })
    const pnl = computeClosePnl(pos, 99, 101)
    // asterPnl = 100 * (99/100 - 1) * (-1) = 1.0
    // tradePnl = 100 * (101/100 - 1) * (1) = 1.0
    // spreadIncome = 2.0
    expect(pnl.spreadIncome).toBeCloseTo(2.0, 10)
  })
})
