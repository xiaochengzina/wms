/**
 * 一条迁移 SQL 执行完之后，库里**应当**多出来的表 / 列 / 索引名。
 *
 * 单独一个文件、且不 import 任何东西（连 Node 的 fs 都不用）：它同时被
 * `scripts/baseline-migrations.ts`（判断"这条是不是已经跑过"）和升级器用，
 * 还要能被 `npm run test:unit` 直接测 —— 一旦它住在带 Prisma 连接的模块里，
 * 单测就得拖起一个数据库才能跑。
 */
export interface MigrationArtifacts {
  tables: string[];
  columns: { table: string; column: string }[];
  indexes: string[];
}

/**
 * 一条迁移执行完之后，库里**应当**多出来的东西（表 / 列 / 索引名）。
 *
 * 存在的理由：`scripts/baseline-migrations.ts` 要靠它判断"这条是不是已经跑过了"，
 * 而 Prisma 的 RedefineTables 形状是这样的：
 *
 *     CREATE TABLE "new_Product" (...);
 *     INSERT INTO "new_Product" SELECT ... FROM "Product";
 *     DROP TABLE "Product";
 *     ALTER TABLE "new_Product" RENAME TO "Product";
 *
 * 直接抽 `CREATE TABLE "X"` 会把**中间产物** `new_Product` 当成"应该存在的表"，
 * 而它执行完就不叫这个名字了 —— 于是每一个用过 RedefineTables 的库（也就是几乎所有真库）
 * 都会被报成"缺 4 张表"，`db:baseline` 接着判定"不是干净前缀"而拒绝基线化。
 * 实测就是这样：预检那句"请先跑 npm run db:baseline"给的是一个跑不通的补救。
 *
 * 所以这里顺着 `ALTER TABLE "new_X" RENAME TO "X"` 把中间名字改写成最终名字 `X`：
 * 被 DROP 掉的旧名字本来就不在 `CREATE TABLE` 列表里，跟着改名走就已经对了。
 * 列也一样 —— `ALTER TABLE "new_X" ADD COLUMN` 这种形状在 Prisma 生成的迁移里不存在，
 * 但手写迁移会有，所以列的表名同样顺着改名走。
 */
export function expectedArtifacts(sql: string): MigrationArtifacts {
  const id = '([A-Za-z0-9_]+)';
  const renames = new Map<string, string>();
  for (const m of sql.matchAll(new RegExp(`ALTER TABLE "${id}" RENAME TO "${id}"`, 'g'))) {
    if (m[1] && m[2]) renames.set(m[1], m[2]);
  }
  const finalName = (t: string): string => renames.get(t) ?? t;

  const tables = new Set<string>();
  for (const m of sql.matchAll(new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?"${id}"`, 'g'))) {
    if (!m[1]) continue;
    tables.add(finalName(m[1]));
  }

  const columns = new Map<string, { table: string; column: string }>();
  for (const m of sql.matchAll(new RegExp(`ALTER TABLE "${id}" ADD COLUMN (?:IF NOT EXISTS )?"${id}"`, 'g'))) {
    if (!m[1] || !m[2]) continue;
    const table = finalName(m[1]);
    columns.set(`${table}.${m[2]}`, { table, column: m[2] });
  }

  const indexes = new Set<string>();
  for (const m of sql.matchAll(new RegExp(`CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?"${id}"`, 'g'))) {
    if (m[1]) indexes.add(m[1]);
  }

  return { tables: [...tables], columns: [...columns].map(([, v]) => v), indexes: [...indexes] };
}
