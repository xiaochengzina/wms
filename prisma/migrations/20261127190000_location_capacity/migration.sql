-- 库位容量上限。null = 无限制，所以现网所有库位保持原有行为（一个都不用改数据）。
-- 加列用 ALTER TABLE 就够，不需要重建表。

ALTER TABLE "Location" ADD COLUMN "capacity" INTEGER;
