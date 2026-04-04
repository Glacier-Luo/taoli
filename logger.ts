// 统一日志服务：同时输出到终端（带颜色）和文件（纯文本，按日轮转）

import { appendFileSync, mkdirSync, existsSync } from "node:fs"

const ANSI_RE = /\x1b\[[0-9;]*m/g

export type LogLevel = "CRITICAL" | "ERROR" | "WARN" | "ENTRY" | "EXIT" | "INFO"

const COLORS: Record<LogLevel, string> = {
  CRITICAL: "\x1b[31m",
  ERROR:    "\x1b[31m",
  WARN:     "\x1b[33m",
  ENTRY:    "\x1b[36m",
  EXIT:     "\x1b[33m",
  INFO:     "\x1b[0m",
}
const RESET = "\x1b[0m"

const CONSOLE_FN: Record<LogLevel, (...args: unknown[]) => void> = {
  CRITICAL: console.error,
  ERROR:    console.error,
  WARN:     console.warn,
  ENTRY:    console.log,
  EXIT:     console.log,
  INFO:     console.log,
}

export type Logger = (level: LogLevel, message: string) => void

export function createLogger(prefix: string): Logger {
  let currentDate = ""
  let currentPath = ""
  let started = false

  const write = (line: string) => {
    const now = new Date()
    const dateStr = now.toISOString().slice(0, 10)
    if (dateStr !== currentDate) {
      currentDate = dateStr
      currentPath = `logs/${prefix}-${dateStr}.log`
      if (!existsSync("logs")) mkdirSync("logs", { recursive: true })
    }
    if (!started) {
      started = true
      try {
        appendFileSync(currentPath, `\n${"=".repeat(60)}\n=== STARTUP ${new Date().toISOString()} [${prefix}] ===\n${"=".repeat(60)}\n`)
      } catch {}
    }
    try {
      appendFileSync(currentPath, `${now.toISOString()} [${line}\n`)
    } catch {
      // 日志写入失败不能 crash 交易器，静默降级为仅终端输出
    }
  }

  return (level: LogLevel, message: string) => {
    const color = COLORS[level]
    CONSOLE_FN[level](`${color}[${level}]${RESET} ${message}`)
    const clean = message.replace(ANSI_RE, "")
    write(`${level}] ${clean}`)
  }
}
