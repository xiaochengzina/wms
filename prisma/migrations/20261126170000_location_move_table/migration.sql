-- 库位移动从"审计日志里的 JSON"提升为独立业务表。
--
-- 起因：/history/moves 一直是从 AuditLog.detail 解析出来的，而上一轮给 AuditLog
-- 加了 730 天保留期清理 —— 那会让库位移动历史在两年后**静默消失且不报错**。
-- 审计日志回答"谁干了什么"，业务查询不该把它当存储用。
--
-- 结构：一行 = 一台机器的一次移动；同一次操作的多台共享 batch（沿用原审计行 id），
-- 界面仍按批次折叠显示，/history/moves 的响应形状不变。

-- CreateTable
CREATE TABLE "LocationMove" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batch" TEXT NOT NULL,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sn" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "warehouseId" TEXT NOT NULL,
    "fromLocationId" TEXT,
    "fromCode" TEXT NOT NULL,
    "toLocationId" TEXT NOT NULL,
    "toCode" TEXT NOT NULL,
    "operatorId" TEXT,
    "operatorName" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "LocationMove_at_idx" ON "LocationMove"("at");

-- CreateIndex
CREATE INDEX "LocationMove_batch_idx" ON "LocationMove"("batch");

-- CreateIndex
CREATE INDEX "LocationMove_sn_idx" ON "LocationMove"("sn");

-- CreateIndex
CREATE INDEX "LocationMove_warehouseId_at_idx" ON "LocationMove"("warehouseId", "at");

-- 回填：把历史上写在 AuditLog 里的 MOVE_LOCATION 展开成每台一行。
-- 只回填"SN 现在还在档案里"的行（INNER JOIN SerialItem）—— 回填不到就丢掉，
-- 也不要为了凑数去造一个假的 productId：这是一次性迁移，宁可少几行也不要错行。
-- fromLocationId / toLocationId 只在编码能唯一对上时填（一次跨多个来源库位的批量移动，
-- 原审计行里记的是逗号拼接的多个编码，那种情况只保留 fromCode 文本）。
INSERT INTO "LocationMove" (
    "id", "batch", "at", "sn", "productId", "warehouseId",
    "fromLocationId", "fromCode", "toLocationId", "toCode", "operatorId", "operatorName"
)
SELECT
    lower(hex(randomblob(16))),
    a."id",
    a."at",
    j."value",
    s."productId",
    s."warehouseId",
    CASE WHEN instr(COALESCE(json_extract(a."detail", '$.from'), ''), ',') = 0
         THEN (SELECT l1."id" FROM "Location" l1 WHERE l1."code" = json_extract(a."detail", '$.from') LIMIT 1)
         ELSE NULL END,
    COALESCE(json_extract(a."detail", '$.from'), '-'),
    COALESCE((SELECT l2."id" FROM "Location" l2 WHERE l2."code" = json_extract(a."detail", '$.to') LIMIT 1), ''),
    COALESCE(json_extract(a."detail", '$.to'), '-'),
    a."userId",
    a."username"
FROM "AuditLog" a
JOIN json_each(json_extract(a."detail", '$.sns')) AS j
JOIN "SerialItem" s ON s."sn" = j."value"
WHERE a."action" = 'MOVE_LOCATION'
  AND a."detail" IS NOT NULL
  AND s."warehouseId" IS NOT NULL;
