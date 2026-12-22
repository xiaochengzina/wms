-- 「数据表」的视图存储（0.2.2）。
-- 内置视图不落这张表（它们随代码走，见 src/shared/data-table.ts 的 BUILTIN_DATA_VIEWS），
-- 这里只有用户自己存的具名表 —— 要能改名 / 删除 / 标记"仅自己或全员"，所以不压进 AppSetting 的某个键。
CREATE TABLE "DataView" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "def" TEXT NOT NULL,
    "ownerId" TEXT,
    "ownerName" TEXT NOT NULL,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE INDEX "DataView_ownerId_idx" ON "DataView"("ownerId");
CREATE INDEX "DataView_shared_idx" ON "DataView"("shared");
