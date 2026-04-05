---
description: 跨平台永续合约套利监控系统（AsterDEX、Trade.xyz、Ostium）
globs: "*.ts, *.tsx, *.js, package.json"
alwaysApply: true
---

# Stocks - 套利监控系统

## 运行环境

使用 **Bun** 作为运行时。

```bash
bun run monitor    # 实时价差监控 (index.ts)
bun run record     # 行情数据录制到 Parquet (recorder.ts)
bun run analyze    # 价差分析与回测 (analyze_spread.ts)
bun run trade      # 套利交易器 (trader.ts)
bun run lint       # 类型检查
```

## 文件结构

- `shared.ts` — 只读 API 客户端（AsterDEX、Trade.xyz、Ostium）、类型定义、VWAP 计算、资产映射
- `index.ts` — 实时监控：每 5 秒轮询 3 个平台，检测价差机会
- `recorder.ts` — 数据录制：每 5 秒采集 VWAP + 资金费率，每 5 分钟写入 Parquet
- `analyze_spread.ts` — 离线分析：价差分布、收敛时间、回测模拟
- `config.ts` — 交易配置加载（.env）+ 策略常量（仓位、手续费、阈值）
- `asterdex-client.ts` — AsterDEX 交易客户端（HMAC-SHA256 签名、下单、持仓查询）
- `tradexyz-client.ts` — Trade.xyz 交易客户端（封装 @nktkas/hyperliquid SDK）
- `position-manager.ts` — 仓位状态机 + SQLite 持久化（`bun:sqlite`，WAL 模式）
- `trader.ts` — 套利交易器主循环：信号检测 → 开仓 → 监控 → 平仓
- `logger.ts` — 统一日志服务：同时输出终端（带颜色）和文件（纯文本，按日轮转到 `logs/`）
- `taoli.db` / `taoli-dry.db` — SQLite 数据库（仓位、腿、FR 快照、监控事件、订单执行记录）
- `data/` — Parquet 数据文件，按日期组织（`data/YYYY-MM-DD/*.parquet`）
- `logs/` — 日志文件，按日期+模式轮转（`logs/trader-dry-net_3d-YYYY-MM-DD.log`、`logs/recorder-YYYY-MM-DD.log`）

## 核心概念

- **平台**：AsterDEX（BNB Chain）、Trade.xyz（Hyperliquid L1）、Ostium
- **价差公式**：`(aster_mid - trade_mid) / trade_mid × 100`
- **执行价差**：使用 `vwapBid` / `vwapAsk`（非 mid）模拟真实成交
- **手续费**：AsterDEX 0.04% × 2 + Trade.xyz 0.009% × 2 = 0.098%/回合（$100 名义金额下为 $0.098）
- **资金费率**：
  - Trade.xyz：统一 1h 结算（每天 24 次），API `funding` 字段为 per 1h 费率
  - AsterDEX：**结算周期因资产而异**，`lastFundingRate` 是 per-interval 费率（非 per-hour）：
    - 1h 结算：CL, EWY, NATGAS
    - 4h 结算：XAU, XAG
    - 8h 结算：AAPL, MSTR, TSLA, NVDA, HOOD, XPT, XPD, INTC 等股票类
  - 日 FR 收入公式：`daily_fr = Σ(-fr × side × (24 / intervalHours)) × notional`
  - 代码通过 `/bapi/futures/v1/public/future/common/real-time-funding-rate` 获取 `fundingIntervalHours` 字段并缓存
  - 详见 https://www.asterdex.com/zh-TW/futures/futures-info/real-time-funding-rate
- **隐含成本**：BNB Gas $0.02~$0.10、滑点 $0~$0.04
- **仓位参数**：每腿 $100 名义金额、$50 保证金、2 倍杠杆

## 数据 Schema（Parquet）

每行 16 列：`timestamp(INT64/bigint), round, asset, tier, platform, best_bid, best_ask, vwap_bid, vwap_ask, bid_depth_qty, ask_depth_qty, mid, funding_rate, oracle_price, open_interest, is_market_open`

## 交易器配置

交易器通过 `.env` 文件配置（Bun 原生读取）：
```
ASTERDEX_API_KEY=...
ASTERDEX_SECRET_KEY=...
TRADEXYZ_PRIVATE_KEY=0x...
DRY_RUN=true          # true=模拟, false=实盘
ENTRY_MODE=net_3d     # net_3d | spread_only
DB_PATH=./taoli.db    # 可选，默认 dry=./taoli-dry.db, live=./taoli.db
```

入场策略：
- `net_3d`：net_3d_total = spread_income + daily_fr × 3 - fee ≥ $0.098（目标A）或 ≥ $1.098（目标B）
- `spread_only`：exec_spread ≥ 0.20%

### 多模式并行运行

可同时启动 `net_3d` 和 `spread_only` 两个 DRY_RUN 进程，通过 `DB_PATH` 隔离数据库：
```bash
ENTRY_MODE=net_3d   DB_PATH=./taoli-dry-net3d.db   bun run trade > logs/console-net3d.log 2>&1 &
ENTRY_MODE=spread_only DB_PATH=./taoli-dry-spread.db bun run trade > logs/console-spread.log 2>&1 &
```
- 日志文件自动按 entryMode 区分：`logs/trader-dry-net_3d-YYYY-MM-DD.log`
- 终端输出重定向到 `logs/console-*.log`，用 `tail -f` 按需查看

### 完整测试环境（三进程）

同时启动两个交易模式 + recorder 录制订单簿数据用于回测验证：
```bash
mkdir -p logs
ENTRY_MODE=net_3d   DB_PATH=./taoli-dry-net3d.db   bun run trade > logs/console-net3d.log 2>&1 &
ENTRY_MODE=spread_only DB_PATH=./taoli-dry-spread.db bun run trade > logs/console-spread.log 2>&1 &
bun run record > logs/console-recorder.log 2>&1 &
```

产出文件：
- `taoli-dry-net3d.db` / `taoli-dry-spread.db` — 各模式的仓位数据库
- `logs/trader-dry-net_3d-YYYY-MM-DD.log` — net_3d 交易日志
- `logs/trader-dry-spread_only-YYYY-MM-DD.log` — spread_only 交易日志
- `logs/console-*.log` — 各进程终端输出
- `data/YYYY-MM-DD/*.parquet` — recorder 录制的行情数据

常用查看命令：
```bash
tail -f logs/console-net3d.log      # 实时查看 net_3d 输出
tail -f logs/console-spread.log     # 实时查看 spread_only 输出
tail -f logs/console-recorder.log   # 实时查看 recorder 输出
ps aux | grep "bun run trader"      # 查看交易进程状态
```

## 依赖

- `hyparquet` / `hyparquet-writer` — Parquet 读写
- `viem` — 区块链交互（Trade.xyz EIP-712 签名）
- `@nktkas/hyperliquid` — Trade.xyz / Hyperliquid 交易 SDK
- 不使用 Express、dotenv 或外部 HTTP 库（使用原生 `fetch`，Bun 原生读 `.env`）

## 工作流程规范

**发现问题或有新功能想法时，必须先向用户报告，由用户决定是否修复/实现。禁止未经确认就自行修改代码。**

## 代码质量

写完代码后必须运行 `bunx tsc --noEmit` 进行类型检查，并修复所有报错，确保零错误后才算完成。

## 价格使用规范（CRITICAL）

**所有涉及真实资金的计算，必须使用 VWAP bid/ask（可执行价格），禁止使用 mid price。**

适用场景：
- 入场信号判断（spreadIncome、net_3d_total）
- PnL 估算（浮亏监控、平仓盈亏）
- 出场条件判断（价差收敛、止损）
- DRY_RUN 模拟成交价格
- 下单限价（LIMIT IOC + 滑点保护）

mid price 仅可用于：
- 跳过无数据资产的零值检查
- 日志展示（非决策用途）

对 mid 的引用应视为需要审查的 code smell。

## 维护须知

当项目发生以下变更时，必须同步更新本文件：
- 新增或删除文件/脚本
- 修改手续费、仓位参数等核心常量
- 新增平台或资产
- 修改数据 Schema
- 新增或移除依赖
