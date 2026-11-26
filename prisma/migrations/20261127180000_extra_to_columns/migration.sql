-- 把塞在 `extra` JSON 里的两个**业务事实**提成真实列：
--   OutboundOrder.targetWarehouseId —— 调拨目标仓（驱动第二条流水腿）
--   InboundOrder.handler           —— 入库人（界面表格与导出长期要显示）
--
-- 理由就是本仓库自己写的两条：底线第 6 条"业务事实不寄存在弱结构字段里"，
-- 以及 docs/扩展开发指南.md 里"别往 extra 塞 JSON，加一列并写迁移"。
-- 在那之前，schema 自己却把这两个字段塞在 extra 里 —— 文档与实现互相矛盾，这一批把它对齐。
--
-- 没有新增外键，所以用 ALTER TABLE 就够，不必走 RedefineTables。

ALTER TABLE "OutboundOrder" ADD COLUMN "targetWarehouseId" TEXT;
ALTER TABLE "InboundOrder" ADD COLUMN "handler" TEXT;

-- ---------------------------------------------------------------- 回填

-- 调拨目标仓：只有合法 JSON 才取（历史上手写/脚本写过的脏 extra 不作处理，
-- 那些单子确认时会走"必须指定目标仓库"的可读报错，而不是被这里造出一个错值）
UPDATE "OutboundOrder"
   SET "targetWarehouseId" = json_extract("extra", '$.targetWarehouseId')
 WHERE "extra" IS NOT NULL
   AND json_valid("extra")
   AND json_extract("extra", '$.targetWarehouseId') IS NOT NULL;

-- 入库人，两个来源按优先级：
--   1) extra.handler —— 现行写法
--   2) remark 开头的「入库人：张三；真备注」—— 更早的写法（存量约 3300 条）
-- 第 2 条的 SQL 等价于 shared/remark.ts 的正则 ^入库人：([^；;]+)[；;]?\s* ：
-- 「入库人：」是 4 个字符，所以从第 5 个字符起取，截到第一个分号（中英文都算）为止。
UPDATE "InboundOrder"
   SET "handler" = json_extract("extra", '$.handler')
 WHERE "extra" IS NOT NULL
   AND json_valid("extra")
   AND json_extract("extra", '$.handler') IS NOT NULL
   AND trim(json_extract("extra", '$.handler')) <> '';

UPDATE "InboundOrder"
   SET "handler" = CASE
         WHEN instr(substr("remark", 5), '；') > 0
           THEN trim(substr("remark", 5, instr(substr("remark", 5), '；') - 1))
         WHEN instr(substr("remark", 5), ';') > 0
           THEN trim(substr("remark", 5, instr(substr("remark", 5), ';') - 1))
         ELSE trim(substr("remark", 5))
       END
 WHERE "handler" IS NULL
   AND "remark" LIKE '入库人：%';

-- 备注**不清理**：老数据的备注里仍留着「入库人：」前缀，读接口 (shared/remark.ts) 会把它剥掉
-- 再显示，所以界面上看不到污染。为什么不洗：洗一次就把"当初到底怎么记的"抹掉了，
-- 而这条链路是排查历史差异时唯一的凭据。取舍与 remark.ts 顶部注释一致。

-- CreateIndex
CREATE INDEX "OutboundOrder_targetWarehouseId_idx" ON "OutboundOrder"("targetWarehouseId");
