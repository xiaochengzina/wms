-- 批量入库：收货人落到明细行
--
-- 一批机器可能不止一个人收货，而 `InboundOrder.handler` 只有一个值。
-- 新增本列之后，"这台是谁收的"按 行 → 单据 → 备注前缀 三级取（`routes/stock/query.ts` 的 attachHandler）。
-- 老数据不受影响：本列可空，读不到就退回单据级那一份。

-- AlterTable
ALTER TABLE "InboundLine" ADD COLUMN "handler" TEXT;
