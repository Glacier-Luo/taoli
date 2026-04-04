import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { loadConfig } from "./config"

// 保存/恢复环境变量
const ENV_KEYS = [
  "DRY_RUN", "ENTRY_MODE", "ACTIVE_ASSETS",
  "ASTERDEX_API_KEY", "ASTERDEX_SECRET_KEY", "TRADEXYZ_PRIVATE_KEY",
] as const

let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = {}
  for (const k of ENV_KEYS) {
    savedEnv[k] = Bun.env[k]
    delete Bun.env[k]
  }
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] !== undefined) {
      Bun.env[k] = savedEnv[k]
    } else {
      delete Bun.env[k]
    }
  }
})

describe("loadConfig", () => {
  test("DRY_RUN 未设 → dryRun=true（安全默认）", () => {
    const config = loadConfig()
    expect(config.dryRun).toBe(true)
  })

  test("DRY_RUN='true' → dryRun=true", () => {
    Bun.env.DRY_RUN = "true"
    const config = loadConfig()
    expect(config.dryRun).toBe(true)
  })

  test("DRY_RUN='false' 无 API key → 抛出错误", () => {
    Bun.env.DRY_RUN = "false"
    expect(() => loadConfig()).toThrow("ASTERDEX_API_KEY")
  })

  test("DRY_RUN='false' 有完整 key → 返回正确 config", () => {
    Bun.env.DRY_RUN = "false"
    Bun.env.ASTERDEX_API_KEY = "test-key"
    Bun.env.ASTERDEX_SECRET_KEY = "test-secret"
    Bun.env.TRADEXYZ_PRIVATE_KEY = "0xabc123"
    const config = loadConfig()
    expect(config.dryRun).toBe(false)
    expect(config.asterdex.apiKey).toBe("test-key")
    expect(config.tradexyz.privateKey).toBe("0xabc123")
  })

  test("TRADEXYZ_PRIVATE_KEY 缺 0x → 抛出错误", () => {
    Bun.env.DRY_RUN = "false"
    Bun.env.ASTERDEX_API_KEY = "k"
    Bun.env.ASTERDEX_SECRET_KEY = "s"
    Bun.env.TRADEXYZ_PRIVATE_KEY = "abc123"
    expect(() => loadConfig()).toThrow("0x")
  })

  test("ENTRY_MODE='spread_only' → entryMode='spread_only'", () => {
    Bun.env.ENTRY_MODE = "spread_only"
    const config = loadConfig()
    expect(config.entryMode).toBe("spread_only")
  })

  test("ENTRY_MODE 未设 → entryMode='net_3d'", () => {
    const config = loadConfig()
    expect(config.entryMode).toBe("net_3d")
  })

  test("ACTIVE_ASSETS='CL,GOOG,NATGAS' → 正确解析", () => {
    Bun.env.ACTIVE_ASSETS = "CL,GOOG,NATGAS"
    const config = loadConfig()
    expect(config.activeAssets).toEqual(["CL", "GOOG", "NATGAS"])
  })

  test("ACTIVE_ASSETS 带空格 'CL, GOOG' → trim 后解析", () => {
    Bun.env.ACTIVE_ASSETS = "CL, GOOG"
    const config = loadConfig()
    expect(config.activeAssets).toEqual(["CL", "GOOG"])
  })

  test("ACTIVE_ASSETS 未设 → 默认 ['CL']", () => {
    const config = loadConfig()
    expect(config.activeAssets).toEqual(["CL"])
  })

  test("DRY_RUN='FALSE' (大写) → dryRun=true（区分大小写）", () => {
    Bun.env.DRY_RUN = "FALSE"
    const config = loadConfig()
    expect(config.dryRun).toBe(true) // 只有精确的 "false" 才是 false
  })

  test("DRY_RUN='0' → dryRun=true（非 'false' 字符串）", () => {
    Bun.env.DRY_RUN = "0"
    const config = loadConfig()
    expect(config.dryRun).toBe(true)
  })

  test("ACTIVE_ASSETS 有连续逗号 'CL,,,GOOG' → 过滤空值", () => {
    Bun.env.ACTIVE_ASSETS = "CL,,,GOOG"
    const config = loadConfig()
    expect(config.activeAssets).toEqual(["CL", "GOOG"])
  })

  test("ACTIVE_ASSETS 尾逗号 'CL,' → 仅 ['CL']", () => {
    Bun.env.ACTIVE_ASSETS = "CL,"
    const config = loadConfig()
    expect(config.activeAssets).toEqual(["CL"])
  })

  test("ENTRY_MODE='invalid' → 默认 'net_3d'", () => {
    Bun.env.ENTRY_MODE = "invalid_mode"
    const config = loadConfig()
    expect(config.entryMode).toBe("net_3d")
  })

  test("DRY_RUN='false' 缺 ASTERDEX_SECRET_KEY → 抛出错误", () => {
    Bun.env.DRY_RUN = "false"
    Bun.env.ASTERDEX_API_KEY = "key"
    expect(() => loadConfig()).toThrow("ASTERDEX_SECRET_KEY")
  })

  test("DRY_RUN='false' 缺 TRADEXYZ_PRIVATE_KEY → 抛出错误", () => {
    Bun.env.DRY_RUN = "false"
    Bun.env.ASTERDEX_API_KEY = "key"
    Bun.env.ASTERDEX_SECRET_KEY = "secret"
    expect(() => loadConfig()).toThrow("TRADEXYZ_PRIVATE_KEY")
  })
})
