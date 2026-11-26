-- 单据明细的序列号从 JSON 字符串列（InboundLine.snList / OutboundLine.snList）
-- 搬进真正的表：InboundSerial / OutboundSerial。
--
-- 为什么非搬不可：字符串列查不了（"这台机器被哪些单子占着"只能 contains 全表扫）、
-- JSON.parse 散在十几处，而且两张草稿可以写同一个 SN，到确认时才拦 —— 人已经扫过一遍了。
--
-- heldSn 的取值规则：草稿期间 = sn，确认或作废后置为 null。
-- SQLite 的唯一索引不约束 NULL（多个 NULL 互不相等），所以 @@unique([heldSn]) 正好表达
-- "同一台机器最多被一张未确认的单据占着"，由数据库保证，不靠应用先查后写。
-- 两个方向各自唯一：入库草稿针对的是尚未建档/不在库的机器，出库草稿要求机器必须 IN_STOCK，
-- 所以跨方向重复在业务上本就不可能出现，确认时的库存校验继续兜底。

-- CreateTable
CREATE TABLE "InboundSerial" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "lineId" TEXT NOT NULL,
    "sn" TEXT NOT NULL,
    "heldSn" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboundSerial_lineId_fkey" FOREIGN KEY ("lineId") REFERENCES "InboundLine" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "OutboundSerial" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "lineId" TEXT NOT NULL,
    "sn" TEXT NOT NULL,
    "heldSn" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OutboundSerial_lineId_fkey" FOREIGN KEY ("lineId") REFERENCES "OutboundLine" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- ---------------------------------------------------------------- 一次性回填
-- 必须在删列之前跑（删列走 RedefineTables，旧列内容届时就没了）。
--
-- 取舍，和 LocationMove 回填同一套原则：**宁可少标几个占位，也不要造出错数据**：
--   1. 只有合法 JSON 数组才展开（json_valid），坏值直接丢掉 snList 而不是让迁移失败 ——
--      那些行仍然可以从流水追账，占位标记本来就该由当前草稿状态决定。
--   2. 同一个 SN 被多张草稿占用时（旧写法允许，正是要修的缺陷），只有**最早那张**保留 heldSn，
--      其余的 sn 行照插、heldSn 置 null。这样后面的 CREATE UNIQUE INDEX 才建得起来，
--      而且"谁先占的"这个判断和当初的写入顺序一致。
--   3. 已确认/已作废的单据不占位（heldSn = null）：账已经落到流水上了。

INSERT INTO "InboundSerial" ("id", "lineId", "sn", "heldSn", "createdAt")
SELECT lower(hex(randomblob(12))), x."lineId", x."sn",
       CASE WHEN x."rn" = 1 AND x."status" = 'DRAFT' THEN x."sn" ELSE NULL END,
       x."orderCreatedAt"
FROM (
  SELECT l."id" AS "lineId",
         upper(trim(j."value")) AS "sn",
         o."status" AS "status",
         o."createdAt" AS "orderCreatedAt",
         ROW_NUMBER() OVER (
           PARTITION BY upper(trim(j."value"))
           ORDER BY o."createdAt" ASC, l."id" ASC
         ) AS "rn"
  FROM "InboundLine" l
  JOIN "InboundOrder" o ON o."id" = l."orderId"
  CROSS JOIN json_each(l."snList") j
  WHERE l."snList" IS NOT NULL
    AND json_valid(l."snList")
    AND trim(j."value") <> ''
  GROUP BY l."id", upper(trim(j."value"))
) x;

INSERT INTO "OutboundSerial" ("id", "lineId", "sn", "heldSn", "createdAt")
SELECT lower(hex(randomblob(12))), x."lineId", x."sn",
       CASE WHEN x."rn" = 1 AND x."status" = 'DRAFT' THEN x."sn" ELSE NULL END,
       x."orderCreatedAt"
FROM (
  SELECT l."id" AS "lineId",
         upper(trim(j."value")) AS "sn",
         o."status" AS "status",
         o."createdAt" AS "orderCreatedAt",
         ROW_NUMBER() OVER (
           PARTITION BY upper(trim(j."value"))
           ORDER BY o."createdAt" ASC, l."id" ASC
         ) AS "rn"
  FROM "OutboundLine" l
  JOIN "OutboundOrder" o ON o."id" = l."orderId"
  CROSS JOIN json_each(l."snList") j
  WHERE l."snList" IS NOT NULL
    AND json_valid(l."snList")
    AND trim(j."value") <> ''
  GROUP BY l."id", upper(trim(j."value"))
) x;


-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_InboundLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "unitCostCents" INTEGER NOT NULL DEFAULT 0,
    "remark" TEXT,
    CONSTRAINT "InboundLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "InboundOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "InboundLine_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_InboundLine" ("id", "orderId", "productId", "qty", "remark", "unitCostCents") SELECT "id", "orderId", "productId", "qty", "remark", "unitCostCents" FROM "InboundLine";
DROP TABLE "InboundLine";
ALTER TABLE "new_InboundLine" RENAME TO "InboundLine";
CREATE INDEX "InboundLine_orderId_idx" ON "InboundLine"("orderId");
CREATE INDEX "InboundLine_productId_idx" ON "InboundLine"("productId");
CREATE TABLE "new_OutboundLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "unitPriceCents" INTEGER NOT NULL DEFAULT 0,
    "remark" TEXT,
    CONSTRAINT "OutboundLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "OutboundOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OutboundLine_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_OutboundLine" ("id", "orderId", "productId", "qty", "remark", "unitPriceCents") SELECT "id", "orderId", "productId", "qty", "remark", "unitPriceCents" FROM "OutboundLine";
DROP TABLE "OutboundLine";
ALTER TABLE "new_OutboundLine" RENAME TO "OutboundLine";
CREATE INDEX "OutboundLine_orderId_idx" ON "OutboundLine"("orderId");
CREATE INDEX "OutboundLine_productId_idx" ON "OutboundLine"("productId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "InboundSerial_sn_idx" ON "InboundSerial"("sn");

-- CreateIndex
CREATE INDEX "InboundSerial_lineId_idx" ON "InboundSerial"("lineId");

-- CreateIndex
CREATE UNIQUE INDEX "InboundSerial_lineId_sn_key" ON "InboundSerial"("lineId", "sn");

-- CreateIndex
CREATE UNIQUE INDEX "InboundSerial_heldSn_key" ON "InboundSerial"("heldSn");

-- CreateIndex
CREATE INDEX "OutboundSerial_sn_idx" ON "OutboundSerial"("sn");

-- CreateIndex
CREATE INDEX "OutboundSerial_lineId_idx" ON "OutboundSerial"("lineId");

-- CreateIndex
CREATE UNIQUE INDEX "OutboundSerial_lineId_sn_key" ON "OutboundSerial"("lineId", "sn");

-- CreateIndex
CREATE UNIQUE INDEX "OutboundSerial_heldSn_key" ON "OutboundSerial"("heldSn");

