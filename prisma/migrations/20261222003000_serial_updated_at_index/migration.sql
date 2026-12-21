-- 给 SerialItem.updatedAt 加索引（审查 P2-18）
--
-- 库位查询（`GET /stock/serials`）默认排序是 `updatedAt desc`，而这张表是全站最大的一张
-- （一台机器一行）。以前它身上有 productId/status、warehouseId、locationId、
-- (warehouseId,status) 四条索引，唯独没有支撑这条排序的 —— 于是每次翻页都是
-- 全表扫 + 排序，且 `status != VOIDED` 那个否定条件让 status 索引也用不上。
--
-- 只做加索引，不动任何数据；写侧代价是一次额外的索引维护。

-- CreateIndex
CREATE INDEX "SerialItem_updatedAt_idx" ON "SerialItem"("updatedAt");
