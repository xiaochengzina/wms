-- CreateTable
CREATE TABLE "SerialEdit" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "batch" TEXT NOT NULL,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "serialId" TEXT NOT NULL,
    "sn" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "fromText" TEXT NOT NULL,
    "toText" TEXT NOT NULL,
    "fromValue" TEXT NOT NULL,
    "toValue" TEXT NOT NULL,
    "fromProductId" TEXT,
    "toProductId" TEXT,
    "serialStatus" TEXT NOT NULL,
    "warehouseId" TEXT,
    "operatorId" TEXT,
    "operatorName" TEXT NOT NULL,
    "reason" TEXT
);

-- CreateIndex
CREATE INDEX "SerialEdit_sn_at_idx" ON "SerialEdit"("sn", "at");

-- CreateIndex
CREATE INDEX "SerialEdit_batch_idx" ON "SerialEdit"("batch");
