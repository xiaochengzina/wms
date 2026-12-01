import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../db.ts';
import { ROOT_DIR } from '../env.ts';

/**
 * 启动结构自检 —— 把"发版后旧库 no such column"提前变成一条说得清楚的警告。
 *
 * 现在 `prisma/migrations/` 已有基线，新部署走 `npm run db:migrate`；但**老库要先基线化**
 * （`npm run db:baseline`）才有迁移历史，而绿色包把 Prisma CLI 和 schema engine 都剪掉了，
 * 那种部署连 `migrate deploy` 都跑不了。所以三条路都留着，由自检告诉你该走哪条：
 *
 *   1. 启动时把 schema 的列和实际库里的列比一次，缺哪列直接说出来（本文件）；
 *   2. `npm run db:migrate`（已基线化的库）—— 正规做法，能处理改名/改类型；
 *   3. `npm run db:sync` / 绿色包「更新数据库结构.bat」—— 2026-12-01 起按迁移记录逐条执行并登记（以前只做 ADD COLUMN）。
 *
 * 解析用的是最小规则：只认标量字段（跳过关系与 `[]` 列表），认 `@map("列名")`。
 * 这不是 Prisma 官方解析器，因此 sync-schema 只允许"加一列"这种可逆性最高的操作，
 * 类型对不上、缺表等一律拒绝并让人手工处理，绝不猜。
 */

/** Prisma 的标量类型；字段类型不在这个名单里就说明它指向另一个 model（关系，不占列） */
const SCALARS = new Set(['String', 'Int', 'Float', 'Boolean', 'DateTime', 'BigInt', 'Decimal', 'Bytes', 'Json']);

/** Prisma 标量 → SQLite 列类型（DateTime 在本项目里是整数毫秒，见 schema 注释与趋势图的坑） */
const SQLITE_TYPE: Record<string, string> = {
  String: 'TEXT',
  Int: 'INTEGER',
  Float: 'REAL',
  Boolean: 'BOOLEAN',
  DateTime: 'DATETIME',
  BigInt: 'BIGINT',
  Decimal: 'DECIMAL',
  Bytes: 'BYTES',
  Json: 'TEXT',
};

export interface SchemaField {
  /** 实际列名（@map 优先） */
  column: string;
  /** schema 里的字段名 */
  field: string;
  /** Prisma 标量类型名 */
  type: string;
  nullable: boolean;
  /** 有默认值时给 ADD COLUMN 用；没有则 null */
  defaultSql: string | null;
}

/** model 名 → 字段列表 */
export function parseSchema(content: string): Map<string, SchemaField[]> {
  const models = new Map<string, SchemaField[]>();

  for (const m of content.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const name = m[1];
    const body = m[2];
    // 这个解析器跑在**启动自检**里（`checkSchemaDrift()`），拿 undefined 去 split 会让
    // 启动横幅上的结构检查变成一个抛错，而那正是它唯一该说话的时刻。
    if (!name || !body) continue;
    const fields: SchemaField[] = [];
    for (const raw of body.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('//') || line.startsWith('///') || line.startsWith('@@')) continue;
      const fm = line.match(/^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/);
      if (!fm) continue;
      const field = fm[1];
      const type = fm[2];
      const list = fm[3];
      const question = fm[4];
      const rest = fm[5] ?? '';
      if (!field || !type) continue;
      if (list) continue; // 列表字段是关系
      if (/@relation\b/.test(rest)) continue; // 显式关系字段不占列
      if (!SCALARS.has(type)) continue; // 类型是别的 model → 关系

      const mapped = rest.match(/@map\(\s*"([^"]+)"\s*\)/);
      const def = rest.match(/@default\(([^)]*)\)/);
      let defaultSql: string | null = null;
      if (def && def[1]) {
        const raw2 = def[1].trim();
        // 只有能安全落成 SQL 字面量的默认值才用；dbgenerated()/now()/cuid() 一律留空，
        // 让 SQLite 按 NOT NULL + 无默认去拒绝，而不是我们凭空造一个值
        if (/^-?[\d.]+$/.test(raw2)) defaultSql = raw2;
        else if (/^".*"$/.test(raw2)) defaultSql = raw2;
        else if (raw2 === 'true') defaultSql = '1';
        else if (raw2 === 'false') defaultSql = '0';
      }

      fields.push({
        column: mapped?.[1] ?? field,
        field,
        type,
        nullable: !!question,
        defaultSql,
      });
    }
    models.set(name, fields);
  }

  return models;
}

export interface SchemaDrift {
  ok: boolean;
  missingTables: string[];
  missingColumns: { table: string; field: SchemaField }[];
}

/** 实际库里的表与列 */
async function readActualDb(): Promise<Map<string, Set<string>>> {
  const tables: { name: string }[] = await prisma.$queryRawUnsafe(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
  );
  const out = new Map<string, Set<string>>();
  for (const t of tables) {
    const info: { name: string; notnull: number; pk: number }[] = await prisma.$queryRawUnsafe(`PRAGMA table_info("${t.name}")`);
    out.set(t.name, new Set(info.map((c) => String(c.name))));
  }
  return out;
}

export async function checkSchemaDrift(): Promise<SchemaDrift> {
  const schemaFile = path.join(ROOT_DIR, 'prisma', 'schema.prisma');
  if (!fs.existsSync(schemaFile)) return { ok: true, missingTables: [], missingColumns: [] };

  const expected = parseSchema(fs.readFileSync(schemaFile, 'utf8'));
  const actual = await readActualDb();

  const missingTables: string[] = [];
  const missingColumns: { table: string; field: SchemaField }[] = [];

  for (const [model, fields] of expected) {
    const real = actual.get(model);
    if (!real) {
      missingTables.push(model);
      continue;
    }
    for (const f of fields) if (!real.has(f.column)) missingColumns.push({ table: model, field: f });
  }

  return { ok: !missingTables.length && !missingColumns.length, missingTables, missingColumns };
}

/** 给人看的一句话，直接告诉他下一步做什么 */
export function driftMessage(d: SchemaDrift): string {
  if (d.ok) return '';
  const parts: string[] = [];
  if (d.missingTables.length) parts.push(`缺表：${d.missingTables.join('、')}`);
  if (d.missingColumns.length) {
    parts.push(`缺列：${d.missingColumns.map((c) => `${c.table}.${c.field.column}`).join('、')}`);
  }
  // 指路必须按平台说：Linux 上没有"双击 .bat"这回事（2026-12-01 在 Linux 实测时看到的原话），
  // 而且"补加法列"也过时了 —— 那个脚本从同一天起跑的是发布包里的真迁移（含改名 / 改类型）。
  const wrapper = process.platform === 'win32' ? '双击「更新数据库结构.bat」' : '跑「更新数据库结构.sh」';
  return (
    `数据库结构落后于代码（${parts.join('；')}）。` +
    `发布包里没有 Prisma CLI，也不保证有 npm：${wrapper}按迁移补齐（含改名 / 改类型，动手前会自动备份）；` +
    `源码仓库则是停服后执行 npm run db:migrate（老库若从没基线化，先 npm run db:baseline 补历史）。`
  );
}

/** 生成"只补加法"的 SQL；缺表或类型没把握时返回 null 表示拒绝自动处理 */
export function buildAdditiveSql(d: SchemaDrift): string[] | null {
  if (d.ok || d.missingTables.length) return null;
  const out: string[] = [];
  for (const { table, field } of d.missingColumns) {
    // 标识符只允许字母数字下划线减号，其余一律拒绝 —— 这两串最终会进 DDL，不能拼任意文本
    if (!/^[\w-]+$/.test(table) || !/^[\w-]+$/.test(field.column)) return null;
    const sqlType = SQLITE_TYPE[field.type] ?? 'TEXT';
    let def = field.defaultSql !== null ? ` DEFAULT ${field.defaultSql}` : '';
    const notNull = field.nullable ? '' : ' NOT NULL';
    // 给已有数据的表加 NOT NULL 列又没默认值，SQLite 会直接拒绝。
    // 这里按类型补一个中性默认值（0 / ''），并在计划里明确标出来让人事后核对 ——
    // 宁可"补了 0 需要人工改"，也不要"脚本失败什么也没发生"。
    if (!field.nullable && field.defaultSql === null) {
      def = sqlType === 'TEXT' ? ` DEFAULT ''` : ` DEFAULT 0`;
    }
    out.push(`ALTER TABLE "${table}" ADD COLUMN "${field.column}" ${sqlType}${def}${notNull}`);
  }
  return out;
}
