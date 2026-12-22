-- 移除「数据表」页面（0.2.2 当天加、当天撤）。
-- 这张表里没有现场依赖的数据（视图只是查询偏好），所以直接 DROP，不做备份表：
-- 留一张没人读的表只会让下一次结构核对多一个要解释的对象。
DROP TABLE IF EXISTS "DataView";
DROP INDEX IF EXISTS "DataView_ownerId_idx";
DROP INDEX IF EXISTS "DataView_shared_idx";
