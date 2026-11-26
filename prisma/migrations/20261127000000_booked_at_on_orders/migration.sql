-- 单据上显式记录「记账时间」，取代 occurredAtOf() 用 36 小时时间差猜是否补录。
--
-- 为什么原来的写法不对：bizDate 是"哪天"（存的是当天 00:00），于是
-- 昨天补录的单在早上录（间隔 33 小时）算"当天作业"记在今天，晚上录（间隔 38 小时）
-- 又算"补录"记在昨天 —— 同一件事的记账时间取决于操作员几点上班。
-- 新规则按日历天判定，且算出来的值存进 bookedAt，撤销时复用而不是重算。

ALTER TABLE "InboundOrder" ADD COLUMN "bookedAt" DATETIME;
ALTER TABLE "OutboundOrder" ADD COLUMN "bookedAt" DATETIME;

-- 回填：已确认/已作废的单据取该单流水的记账时间（StockLedger.bizNo 存的就是单号）。
-- 取 MIN 的理由：调拨一张单写一出一进两条腿、时间相同；作废单的冲销腿与原始腿同时间
-- （v0.1.3 起如此），所以 MIN 就是"这笔账记在哪一天"。
-- 没有流水的单子（建了草稿就作废）退到 confirmedAt，再退到 createdAt ——
-- 宁可记一个偏晚的时间，也不要造出一个查不到来源的空值。
UPDATE "InboundOrder"
   SET "bookedAt" = COALESCE(
         (SELECT MIN("l"."occurredAt") FROM "StockLedger" "l" WHERE "l"."bizNo" = "InboundOrder"."orderNo"),
         "confirmedAt",
         "createdAt"
       )
 WHERE "status" <> 'DRAFT';

UPDATE "OutboundOrder"
   SET "bookedAt" = COALESCE(
         (SELECT MIN("l"."occurredAt") FROM "StockLedger" "l" WHERE "l"."bizNo" = "OutboundOrder"."orderNo"),
         "confirmedAt",
         "createdAt"
       )
 WHERE "status" <> 'DRAFT';

-- 草稿保持 NULL：还没记账，不能用现在的时间冒充记过账。
