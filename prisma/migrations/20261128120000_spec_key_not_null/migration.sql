-- 底线 5 从"约定"变成"数据库约束"：specKey 改成 NOT NULL，并补三条列表索引。
--
-- 为什么原来可空 + @unique 等于没约束：SQLite 的唯一索引**不约束 NULL**，
-- 而 `findUnique({ where: { specKey } })` 也永远匹配不到 NULL 行。于是老库没跑过 backfill、
-- 或者恢复了一份早于该特性的备份之后，同一个配置会继续裂成两个 SKU，
-- 而 A（流水重算==余额）和 G（余额==在库 SN 数）两条对账都查不出来 —— 
-- 数量对、状态对，只有"这批机器被记在两个型号名下"这一件事是错的。
--
-- 结构本身由 `prisma migrate diff` 生成；**下面那条 UPDATE 是手加的**，
-- 因为 Prisma 给 NOT NULL 列自动填的是空串，多个历史 NULL 行会一起变成 ""，
-- 然后当场撞 `Product_specKey_key`，整条迁移失败在一个"其实可以安全处理"的数据状态上。

-- 1) 历史 NULL 行填成每行唯一、且不可能与真规范键相撞的占位值。
--    刻意**不在 SQL 里重算规范键**：`specKeyOf` 要把连续空白折成一格，
--    SQLite 的 replace 做不到，重算会把两个真不同的配置算成同一个键，
--    再被唯一索引当成重复行合并掉 —— 那是静默的错误数据，比留着 NULL 更糟。
--    真要合并裂号请跑 `npm run db:backfill-spec`（它用的就是那份 JS 实现），
--    跑完这些 LEGACY 行会被换成真键或并入幸存行。
UPDATE "Product" SET "specKey" = 'LEGACY:' || "id" WHERE "specKey" IS NULL;

-- 2) 重建表以去掉 NULL 允许（SQLite 不能 MODIFY 列）。
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Product" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "brand" TEXT,
    "model" TEXT,
    "category" TEXT,
    "cpu" TEXT,
    "ram" TEXT,
    "disk" TEXT,
    "gpu" TEXT,
    "screen" TEXT,
    "color" TEXT,
    "specKey" TEXT NOT NULL,
    "costCents" INTEGER NOT NULL DEFAULT 0,
    "priceCents" INTEGER NOT NULL DEFAULT 0,
    "minStock" INTEGER NOT NULL DEFAULT 0,
    "remark" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_Product" ("active", "brand", "category", "color", "costCents", "cpu", "createdAt", "disk", "gpu", "id", "minStock", "model", "name", "priceCents", "ram", "remark", "screen", "sku", "specKey", "updatedAt") SELECT "active", "brand", "category", "color", "costCents", "cpu", "createdAt", "disk", "gpu", "id", "minStock", "model", "name", "priceCents", "ram", "remark", "screen", "sku", "specKey", "updatedAt" FROM "Product";
DROP TABLE "Product";
ALTER TABLE "new_Product" RENAME TO "Product";
CREATE UNIQUE INDEX "Product_sku_key" ON "Product"("sku");
CREATE UNIQUE INDEX "Product_specKey_key" ON "Product"("specKey");
CREATE INDEX "Product_brand_idx" ON "Product"("brand");
CREATE INDEX "Product_name_idx" ON "Product"("name");
CREATE INDEX "Product_active_idx" ON "Product"("active");
CREATE INDEX "Product_createdAt_idx" ON "Product"("createdAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- 3) 列表索引：三个主列表都是 `orderBy: { createdAt: 'desc' }`，出库列表还要按仓库筛。
--    InboundOrder 早就有 warehouseId 索引、OutboundOrder 一直没加，纯粹是漏；
--    缺索引的现场是"万级单据第一次翻页卡顿"（全表扫完再排序）。
-- CreateIndex
CREATE INDEX "InboundOrder_createdAt_idx" ON "InboundOrder"("createdAt");

-- CreateIndex
CREATE INDEX "OutboundOrder_warehouseId_idx" ON "OutboundOrder"("warehouseId");

-- CreateIndex
CREATE INDEX "OutboundOrder_createdAt_idx" ON "OutboundOrder"("createdAt");
