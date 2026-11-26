-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_InboundLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "unitCostCents" INTEGER NOT NULL DEFAULT 0,
    "snList" TEXT,
    "remark" TEXT,
    CONSTRAINT "InboundLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "InboundOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "InboundLine_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_InboundLine" ("id", "orderId", "productId", "qty", "remark", "snList", "unitCostCents") SELECT "id", "orderId", "productId", "qty", "remark", "snList", "unitCostCents" FROM "InboundLine";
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
    "snList" TEXT,
    "remark" TEXT,
    CONSTRAINT "OutboundLine_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "OutboundOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "OutboundLine_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_OutboundLine" ("id", "orderId", "productId", "qty", "remark", "snList", "unitPriceCents") SELECT "id", "orderId", "productId", "qty", "remark", "snList", "unitPriceCents" FROM "OutboundLine";
DROP TABLE "OutboundLine";
ALTER TABLE "new_OutboundLine" RENAME TO "OutboundLine";
CREATE INDEX "OutboundLine_orderId_idx" ON "OutboundLine"("orderId");
CREATE INDEX "OutboundLine_productId_idx" ON "OutboundLine"("productId");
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
    "specKey" TEXT,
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
CREATE TABLE "new_SerialItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sn" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'IN_STOCK',
    "warehouseId" TEXT,
    "locationId" TEXT,
    "costCents" INTEGER NOT NULL DEFAULT 0,
    "inboundOrderNo" TEXT,
    "inboundAt" DATETIME,
    "outboundOrderNo" TEXT,
    "outboundAt" DATETIME,
    "remark" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "SerialItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "SerialItem_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "Warehouse" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "SerialItem_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_SerialItem" ("costCents", "createdAt", "id", "inboundAt", "inboundOrderNo", "locationId", "outboundAt", "outboundOrderNo", "productId", "remark", "sn", "status", "updatedAt", "warehouseId") SELECT "costCents", "createdAt", "id", "inboundAt", "inboundOrderNo", "locationId", "outboundAt", "outboundOrderNo", "productId", "remark", "sn", "status", "updatedAt", "warehouseId" FROM "SerialItem";
DROP TABLE "SerialItem";
ALTER TABLE "new_SerialItem" RENAME TO "SerialItem";
CREATE UNIQUE INDEX "SerialItem_sn_key" ON "SerialItem"("sn");
CREATE INDEX "SerialItem_productId_status_idx" ON "SerialItem"("productId", "status");
CREATE INDEX "SerialItem_status_idx" ON "SerialItem"("status");
CREATE INDEX "SerialItem_warehouseId_idx" ON "SerialItem"("warehouseId");
CREATE INDEX "SerialItem_locationId_idx" ON "SerialItem"("locationId");
CREATE INDEX "SerialItem_warehouseId_status_idx" ON "SerialItem"("warehouseId", "status");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

