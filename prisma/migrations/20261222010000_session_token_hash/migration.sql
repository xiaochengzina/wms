-- 会话令牌改为只存 SHA-256（审查 P2-14）
--
-- 原来 `Session.token` 存的就是浏览器送来的那 32 字节本体，于是任何能读到库文件的东西
-- 都等于拿到一批可用会话：备份（同盘、可下载、还会随版本变化自动留一份）、.db 的拷贝、
-- 一条能读表的注入。备份里同时还有 passwordHash，两者放在一起会把"离线爆破口令"
-- 这条本就很慢的路，变成"直接挑一个活会话用"。
--
-- 为什么手写而不是用 `migrate diff` 生成的那版：它重建表时的 INSERT 只搬
-- createdAt/expiresAt/id/userAgent/userId，**不带新的 tokenHash 列**，而该列是 NOT NULL
-- —— 只要库里还有任何一条现存会话，这条迁移就会在半路失败（表已改名、数据两不在）。
-- 这种"生成出来的迁移在空库上测得过、在真库上炸"正是本仓库反复踩过的形状。
--
-- 清空会话是这次改动本来就要的效果：旧行存的是明文令牌，它不是任何值的哈希，
-- 留着也永远匹配不上。代价是升级后所有人都要重新登录一次 —— 一次性、可预期。

PRAGMA foreign_keys=OFF;

DROP TABLE IF EXISTS "Session";
CREATE TABLE "Session" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userAgent" TEXT,
    CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");
CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

PRAGMA foreign_keys=ON;
