import { describe, test, expect } from "bun:test"
import {
  computeVwap,
  decimalPlaces,
  orderBookToPriceData,
  orderBookToVwapPriceData,
  type OrderBookLevel,
  type OrderBookData,
} from "./shared"

// ============================================================
// computeVwap
// ============================================================

describe("computeVwap", () => {
  test("单层级 — vwap 等于该层价格", () => {
    const levels: OrderBookLevel[] = [{ price: 100, quantity: 10 }]
    const result = computeVwap(levels, 100)
    expect(result.vwap).toBe(100)
    expect(result.totalQty).toBe(10)
  })

  test("双层级，首层不足 minNotional — 累加两层", () => {
    const levels: OrderBookLevel[] = [
      { price: 100, quantity: 0.5 },  // notional = 50
      { price: 99, quantity: 2 },     // notional = 198, 累计 = 248
    ]
    const result = computeVwap(levels, 100)
    // vwap = (100*0.5 + 99*2) / (0.5+2) = (50+198)/2.5 = 99.2
    expect(result.vwap).toBeCloseTo(99.2, 10)
    expect(result.totalQty).toBeCloseTo(2.5, 10)
  })

  test("空 levels — 返回 0", () => {
    const result = computeVwap([], 100)
    expect(result.vwap).toBe(0)
    expect(result.totalQty).toBe(0)
  })

  test("大深度，在 minNotional 处停止", () => {
    const levels: OrderBookLevel[] = [
      { price: 100, quantity: 1 },    // 累计 100
      { price: 99, quantity: 1 },     // 累计 199
      { price: 98, quantity: 100 },   // 不应被访问
    ]
    const result = computeVwap(levels, 150)
    // 两层足够：vwap = (100+99)/2 = 99.5
    expect(result.vwap).toBeCloseTo(99.5, 10)
    expect(result.totalQty).toBe(2)
  })

  test("minNotional=0 — 仅消费首层", () => {
    const levels: OrderBookLevel[] = [
      { price: 100, quantity: 1 },
      { price: 99, quantity: 1 },
    ]
    const result = computeVwap(levels, 0)
    expect(result.vwap).toBe(100)
    expect(result.totalQty).toBe(1)
  })

  test("多层级 VWAP 与 best price 差异显著", () => {
    // 薄 orderbook：top 价格好但量少
    const levels: OrderBookLevel[] = [
      { price: 100, quantity: 0.01 },  // notional=1
      { price: 95, quantity: 10 },     // notional=950, 累计=951
      { price: 90, quantity: 100 },
    ]
    const result = computeVwap(levels, 500)
    // 两层累计 951 >= 500: vwap = (100*0.01 + 95*10) / (0.01+10) = 951/10.01 ≈ 95.005
    expect(result.vwap).toBeCloseTo(951 / 10.01, 6)
    expect(result.vwap).not.toBe(100) // 确认 VWAP ≠ best price
  })

  test("quantity=0 的层级 — totalQty=0 时回退到首层价格", () => {
    const levels: OrderBookLevel[] = [{ price: 100, quantity: 0 }]
    const result = computeVwap(levels, 0)
    // totalQty=0, 回退到 levels[0].price
    expect(result.vwap).toBe(100)
    expect(result.totalQty).toBe(0)
  })
})

// ============================================================
// decimalPlaces
// ============================================================

describe("decimalPlaces", () => {
  test("0 → 0", () => expect(decimalPlaces(0)).toBe(0))
  test("0.01 → 2", () => expect(decimalPlaces(0.01)).toBe(2))
  test("0.0001 → 4", () => expect(decimalPlaces(0.0001)).toBe(4))
  test("0.1 → 1", () => expect(decimalPlaces(0.1)).toBe(1))
  test("1 → 0", () => expect(decimalPlaces(1)).toBe(0))
  test("100 → 0", () => expect(decimalPlaces(100)).toBe(0))
  test("Infinity → 0", () => expect(decimalPlaces(Infinity)).toBe(0))
  test("NaN → 0", () => expect(decimalPlaces(NaN)).toBe(0))
  test("1e-7 (科学记数法) → 7", () => expect(decimalPlaces(1e-7)).toBe(7))
  test("5e-8 → 8", () => expect(decimalPlaces(5e-8)).toBe(8))
  test("负数 -0.01 → 2", () => expect(decimalPlaces(-0.01)).toBe(2))
  test("0.5 → 1", () => expect(decimalPlaces(0.5)).toBe(1))
  test("2.5 → 1", () => expect(decimalPlaces(2.5)).toBe(1))
  test("1e-15 → 15 (极小科学记数)", () => expect(decimalPlaces(1e-15)).toBe(15))
})

// ============================================================
// orderBookToPriceData
// ============================================================

describe("orderBookToPriceData", () => {
  test("正常 book — bid/ask/mid 正确", () => {
    const book: OrderBookData = {
      bids: [{ price: 99, quantity: 1 }, { price: 98, quantity: 2 }],
      asks: [{ price: 101, quantity: 1 }, { price: 102, quantity: 2 }],
      timestamp: 1000,
    }
    const result = orderBookToPriceData(book)
    expect(result.bid).toBe(99)
    expect(result.ask).toBe(101)
    expect(result.mid).toBe(100)
    expect(result.timestamp).toBe(1000)
  })

  test("空 bids — bid=0", () => {
    const book: OrderBookData = {
      bids: [],
      asks: [{ price: 101, quantity: 1 }],
      timestamp: 1000,
    }
    const result = orderBookToPriceData(book)
    expect(result.bid).toBe(0)
    expect(result.ask).toBe(101)
    expect(result.mid).toBe(50.5)
  })

  test("双空 book — bid=0, ask=0, mid=0", () => {
    const book: OrderBookData = { bids: [], asks: [], timestamp: 1000 }
    const result = orderBookToPriceData(book)
    expect(result.bid).toBe(0)
    expect(result.ask).toBe(0)
    expect(result.mid).toBe(0)
  })
})

// ============================================================
// orderBookToVwapPriceData
// ============================================================

describe("orderBookToVwapPriceData", () => {
  test("正常 book — vwapBid/vwapAsk + bestBid/bestAsk", () => {
    const book: OrderBookData = {
      bids: [{ price: 99, quantity: 100 }],
      asks: [{ price: 101, quantity: 100 }],
      timestamp: 1000,
    }
    const result = orderBookToVwapPriceData(book)
    expect(result.bid).toBe(99)
    expect(result.ask).toBe(101)
    expect(result.mid).toBe(100)
    expect(result.vwapBid).toBe(99)
    expect(result.vwapAsk).toBe(101)
    expect(result.bidDepthQty).toBe(100)
    expect(result.askDepthQty).toBe(100)
  })

  test("深度 book — VWAP 反映加权均价", () => {
    const book: OrderBookData = {
      bids: [
        { price: 100, quantity: 1 },
        { price: 99, quantity: 10 },
        { price: 98, quantity: 100 },
      ],
      asks: [
        { price: 101, quantity: 1 },
        { price: 102, quantity: 10 },
        { price: 103, quantity: 100 },
      ],
      timestamp: 1000,
    }
    const result = orderBookToVwapPriceData(book)
    expect(result.bid).toBe(100)  // best bid
    expect(result.ask).toBe(101)  // best ask
    // VWAP 应低于/高于 best price
    expect(result.vwapBid).toBeLessThan(100)
    expect(result.vwapAsk).toBeGreaterThan(101)
  })

  test("空 asks — vwapAsk=0, askDepthQty=0", () => {
    const book: OrderBookData = {
      bids: [{ price: 99, quantity: 100 }],
      asks: [],
      timestamp: 1000,
    }
    const result = orderBookToVwapPriceData(book)
    expect(result.vwapAsk).toBe(0)
    expect(result.askDepthQty).toBe(0)
    expect(result.ask).toBe(0)
  })
})
