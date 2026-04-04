// 交易配置 + 策略常量
// Bun 原生读取 .env，无需 dotenv

// ============================================================
// 策略常量
// ============================================================

export const STRATEGY = {
  // 仓位参数
  notional: 100,           // 每腿名义金额 $100
  margin: 50,              // 每腿保证金 $50
  leverage: 2,             // 2 倍杠杆

  // 手续费（纯 Taker 模式）
  asterTakerPct: 0.04,     // AsterDEX taker 0.04%
  tradeTakerPct: 0.009,    // Trade.xyz taker 0.009%
  roundTripFee: 0.098,     // 双平台开+平合计 $0.098

  // 入场阈值
  targetA: 0.098,          // 目标 A：net_3d_total >= $0.098
  targetB: 1.098,          // 目标 B：net_3d_total >= $1.098
  targetBMinSpreadPct: 0.05, // 目标 B 最低价差 0.05%
  spreadOnlyEntry: 0.20,   // 纯价差模式入场阈值 0.20%
  frHoldDays: 3,           // FR 预估持仓天数

  // 出场阈值
  exitConvergencePct: 0.02,   // 价差收敛平仓 < 0.02%
  exitFrBadPerDay: -0.02,     // FR 恶化阈值 -$0.02/天
  exitFrBadConsecutive: 2,    // 连续 2 次结算
  exitTimeoutDays: 7,         // 时间止损 7 天
  exitStoplossPerLeg: 7.5,    // 单腿浮亏止损 $7.5

  // 执行参数
  pollIntervalMs: 5_000,          // 轮询间隔 5 秒
  maxRetries: 3,                   // 下单失败最大重试
  retryDelaysMs: [1_000, 2_000] as readonly number[],
} as const

// ============================================================
// 配置类型
// ============================================================

export interface TradingConfig {
  readonly asterdex: {
    readonly apiKey: string
    readonly secretKey: string
  }
  readonly tradexyz: {
    readonly privateKey: `0x${string}`
  }
  readonly dryRun: boolean
  readonly entryMode: "net_3d" | "spread_only"
  readonly activeAssets: readonly string[]  // 允许交易的资产名，空数组=全部
  readonly dbPath: string
}

// ============================================================
// 配置加载
// ============================================================

export function loadConfig(): TradingConfig {
  const dryRun = Bun.env.DRY_RUN !== "false" // 默认 true（安全第一）
  const entryMode = Bun.env.ENTRY_MODE === "spread_only" ? "spread_only" as const : "net_3d" as const
  // ACTIVE_ASSETS=CL,GOOG,NATGAS（逗号分隔，留空=仅 CL）
  const activeAssets = Bun.env.ACTIVE_ASSETS
    ? Bun.env.ACTIVE_ASSETS.split(",").map(s => s.trim()).filter(Boolean)
    : ["CL"]
  const dbPath = Bun.env.DB_PATH
    ?? (dryRun ? "./taoli-dry.db" : "./taoli.db")
  // DRY_RUN 模式下不需要 API Key（交易客户端不会被创建）
  if (!dryRun) {
    if (!Bun.env.ASTERDEX_API_KEY) throw new Error("ASTERDEX_API_KEY not configured in .env")
    if (!Bun.env.ASTERDEX_SECRET_KEY) throw new Error("ASTERDEX_SECRET_KEY not configured in .env")
    if (!Bun.env.TRADEXYZ_PRIVATE_KEY) throw new Error("TRADEXYZ_PRIVATE_KEY not configured in .env")
    if (!Bun.env.TRADEXYZ_PRIVATE_KEY.startsWith("0x")) throw new Error("TRADEXYZ_PRIVATE_KEY must start with 0x")
  }

  return {
    asterdex: {
      apiKey: Bun.env.ASTERDEX_API_KEY ?? "",
      secretKey: Bun.env.ASTERDEX_SECRET_KEY ?? "",
    },
    tradexyz: {
      privateKey: (Bun.env.TRADEXYZ_PRIVATE_KEY ?? "0x") as `0x${string}`,
    },
    dryRun,
    entryMode,
    activeAssets,
    dbPath,
  }
}
