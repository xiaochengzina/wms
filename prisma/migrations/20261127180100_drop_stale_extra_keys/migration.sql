-- 上一条迁移把两个业务事实**复制**成了真实列，但没动 `extra` 里的旧键 ——
-- 于是同一件事有两份记录（列 115 个、extra 里也 115 个）。这轮一直在消的就是这种东西：
-- 两份真相迟早不一致，而不一致的时候没人知道该信谁。
--
-- 这里把它们从 JSON 里摘掉，让列成为唯一来源。`extra` 本身保留，里面还有
-- `source` / `raw` 这类诊断信息。
--
-- 为什么单独一条迁移而不是改上一条：上一条已经应用到库上了，改动已应用的迁移文件
-- 会让 Prisma 的 checksum 校验报错。清理动作本来也该是一条独立的、可回看的变更。

UPDATE "InboundOrder"
   SET "extra" = NULLIF(json_remove("extra", '$.handler'), '{}')
 WHERE "extra" IS NOT NULL
   AND json_valid("extra")
   AND json_extract("extra", '$.handler') IS NOT NULL;

UPDATE "OutboundOrder"
   SET "extra" = NULLIF(json_remove("extra", '$.targetWarehouseId'), '{}')
 WHERE "extra" IS NOT NULL
   AND json_valid("extra")
   AND json_extract("extra", '$.targetWarehouseId') IS NOT NULL;

-- 读接口仍保留 extra.handler 这一级回落（shared/remark.ts），那是给"没跑过这两条迁移"的
-- 老部署看的兜底，不是为了留两份真相：新代码只写列，这里也已经把旧的 JSON 键清掉了。
