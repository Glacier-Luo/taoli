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
bun run analyze_spread.ts  # 价差分析与回测
bunx tsc --noEmit  # 类型检查
```

## 文件结构

- `shared.ts` — API 客户端（AsterDEX、Trade.xyz、Ostium）、类型定义、VWAP 计算、资产映射
- `index.ts` — 实时监控：每 5 秒轮询 3 个平台，检测价差机会
- `recorder.ts` — 数据录制：每 5 秒采集 VWAP + 资金费率，每 5 分钟写入 Parquet
- `analyze_spread.ts` — 离线分析：价差分布、收敛时间、回测模拟
- `data/` — Parquet 数据文件，按日期组织（`data/YYYY-MM-DD/*.parquet`）

## 核心概念

- **平台**：AsterDEX（BNB Chain）、Trade.xyz（Hyperliquid L1）、Ostium
- **价差公式**：`(aster_mid - trade_mid) / trade_mid × 100`
- **执行价差**：使用 `vwapBid` / `vwapAsk`（非 mid）模拟真实成交
- **手续费**：AsterDEX 0.04% × 2 + Trade.xyz 0.009% × 2 = 0.098%/回合（$100 名义金额下为 $0.098）
- **隐含成本**：BNB Gas $0.02~$0.10、滑点 $0~$0.04
- **仓位参数**：每腿 $100 名义金额、$50 保证金、2 倍杠杆

## 数据 Schema（Parquet）

每行 16 列：`timestamp(INT64/bigint), round, asset, tier, platform, best_bid, best_ask, vwap_bid, vwap_ask, bid_depth_qty, ask_depth_qty, mid, funding_rate, oracle_price, open_interest, is_market_open`

## 依赖

- `hyparquet` / `hyparquet-writer` — Parquet 读写
- 不使用 Express、dotenv 或外部 HTTP 库（使用原生 `fetch`）

## 代码质量

写完代码后必须运行 `bunx tsc --noEmit` 进行类型检查，并修复所有报错，确保零错误后才算完成。

## 维护须知

当项目发生以下变更时，必须同步更新本文件：
- 新增或删除文件/脚本
- 修改手续费、仓位参数等核心常量
- 新增平台或资产
- 修改数据 Schema
- 新增或移除依赖
