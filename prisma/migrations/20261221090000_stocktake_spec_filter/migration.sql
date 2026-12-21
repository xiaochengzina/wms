-- 专项盘点：给盘点单加上配置筛选
--
-- 五个可空列，全空 = 普通盘点（整仓 / 整库位）。拆成五列而不是一个 JSON 串的理由，
-- 和当初把 `InboundLine.snList` 从 JSON 字符串改成子表一样：字符串列查不了、
-- 解析散落在多处、也没法约束；详情页还要把条件原样显示出来。
-- 只做加列，不动任何既有数据；老盘点单读出来五项皆空，行为与从前完全一致。

-- AlterTable
ALTER TABLE "Stocktake" ADD COLUMN "filterCpu" TEXT;
ALTER TABLE "Stocktake" ADD COLUMN "filterDisk" TEXT;
ALTER TABLE "Stocktake" ADD COLUMN "filterGpu" TEXT;
ALTER TABLE "Stocktake" ADD COLUMN "filterModel" TEXT;
ALTER TABLE "Stocktake" ADD COLUMN "filterRam" TEXT;
