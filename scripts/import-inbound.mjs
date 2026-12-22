/**
 * 从 Excel 导出的 JSON 批量入库。
 *
 * 用法：
 *   node scripts/import-inbound.mjs --from 2026-11-01           导入该日期之后的全部
 *   node scripts/import-inbound.mjs --from 2026-11-01 --limit 300
 *   node scripts/import-inbound.mjs --from 2026-11-01 --dry-run  只统计不写库
 *
 * 前提：先把 Excel 转成 .artifacts/sheet1-rows.json（scripts/xlsx-to-json.py 生成）。
 *
 * 行为：
 *   - 只导入「有序列号」的行；表里没出库日期的都按在库处理
 *   - 同一份表里重复的 SN 只导第一次
 *   - 系统里已存在的 SN 自动跳过（不会报错中断）
 *   - 库位随机分配（你说想看看效果）
 *   - 内存/固态按「第一个+是内存，其余全是硬盘」拆分，和手工粘贴的规则一致
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.WMS_URL ?? 'http://127.0.0.1';

// ---------------------------------------------------------------- 参数
const args = process.argv.slice(2);
const argOf = (name, def = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const FROM = argOf('from', '');
const LIMIT = Number(argOf('limit', '0')) || 0;
const DRY = has('dry-run');
const CONCURRENCY = Number(argOf('concurrency', '6'));
/**
 * `--no-location`：整批都不落库位（走 `/inbound/quick` 的 `allowNoLocation`）。
 * 真实开账时机器还没上架，硬塞一个随机库位等于把"未归位"这个状态抹掉 ——
 * 之后按库位核对会看到一堆根本不存在的摆放。
 */
const NO_LOCATION = has('no-location');

// ---------------------------------------------------------------- 工具
let cookie = '';
async function call(pathname, method = 'GET', body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const kv = c.split(';')[0];
    if (kv.startsWith('wms_sid=')) cookie = kv;
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

/** 内存/固态拆分：第一个是内存，其余全是硬盘（与前端粘贴解析同规则） */
function splitMemory(mem) {
  const s = String(mem ?? '').replace(/\s/g, '').replace(/＋/g, '+');
  if (!s) return { ram: '', disk: '' };
  const norm = (x) => (/^\d+$/.test(x) ? `${x}G` : x);
  const parts = s.split('+').filter(Boolean);
  return { ram: norm(parts[0] ?? ''), disk: parts.slice(1).map(norm).join('+') };
}

// ---------------------------------------------------------------- 读数据
const dataFile = path.resolve('.artifacts/sheet1-rows.json');
if (!fs.existsSync(dataFile)) {
  console.error(`找不到 ${dataFile}，先用 scripts/xlsx-to-json.py 把 Excel 转成 JSON`);
  process.exit(1);
}
const { rows } = JSON.parse(fs.readFileSync(dataFile, 'utf8'));

console.log(`\n源数据共 ${rows.length} 行`);
if (FROM) console.log(`只取 ${FROM} 之后的`);

// 过滤 + 去重（同一份表里重复的 SN 只留第一次出现）
const seen = new Set();
const picked = [];
let skippedNoSn = 0;
let skippedDup = 0;
for (const r of rows) {
  if (FROM && String(r.date) < FROM) continue;
  const sn = String(r.sn ?? '').trim().toUpperCase();
  if (!sn) {
    skippedNoSn += 1;
    continue;
  }
  if (seen.has(sn)) {
    skippedDup += 1;
    continue;
  }
  seen.add(sn);
  picked.push({ ...r, sn });
  if (LIMIT && picked.length >= LIMIT) break;
}

console.log(`待导入 ${picked.length} 台（跳过：无序列号 ${skippedNoSn}，表内重复 ${skippedDup}）`);

if (DRY) {
  const byModel = new Map();
  for (const r of picked) byModel.set(r.model, (byModel.get(r.model) ?? 0) + 1);
  const top = [...byModel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  console.log('\n型号 Top10:');
  for (const [m, c] of top) console.log(`  ${m}  ${c}`);
  process.exit(0);
}

// ---------------------------------------------------------------- 登录 + 准备
// 凭据从环境读，不写死 admin/123456：默认口令早晚会改，写死就等于这个脚本只能用一天
const login = await call('/api/auth/login', 'POST', {
  username: process.env.WMS_USER ?? 'admin',
  password: process.env.WMS_PASS ?? '123456',
});
if (login.status !== 200) {
  console.error('登录失败：', JSON.stringify(login.data), '（可用 WMS_USER / WMS_PASS 指定账号）');
  process.exit(1);
}

const wh = await call('/api/warehouses');
// 这个端点返回数组（单仓库也包在数组里），兼容对象形式
const whData = Array.isArray(wh.data) ? wh.data[0] : wh.data;
const warehouseId = whData?.id;
if (!warehouseId) {
  console.error('没有可用的仓库，先跑一次初始化（npm run setup）');
  process.exit(1);
}
const locs = await call(`/api/warehouses/${warehouseId}/locations`);
// 这个端点返回的是数组（不是 {items}），两种都兼容一下
const locList = Array.isArray(locs.data) ? locs.data : (locs.data?.items ?? []);
const locations = locList.filter((l) => l.active !== false);
if (!locations.length && !NO_LOCATION) {
  console.error('没有可用库位');
  process.exit(1);
}
console.log(NO_LOCATION
  ? `仓库：${whData.name}，**不分配库位**（机器进"未归位"，之后用「按序列号移位」上架）`
  : `仓库：${whData.name}，可用库位 ${locations.length} 个（随机分配）`);

// 先批量查一遍已存在的 SN，避免逐条报重复
const existing = new Set();
for (let i = 0; i < picked.length; i += 500) {
  const chunk = picked.slice(i, i + 500).map((r) => r.sn);
  const res = await call('/api/stock/resolve', 'POST', { sns: chunk });
  for (const it of res.data?.items ?? []) {
    if (it.found) existing.add(String(it.sn).toUpperCase());
  }
}
console.log(`系统里已存在 ${existing.size} 个，将跳过`);

// ---------------------------------------------------------------- 并发导入
const todo = picked.filter((r) => !existing.has(r.sn));
console.log(`实际要导入 ${todo.length} 台…\n`);

let ok = 0;
let fail = 0;
const failures = [];
let cursor = 0;
const t0 = Date.now();

async function worker() {
  while (true) {
    const i = cursor++;
    if (i >= todo.length) return;
    const r = todo[i];
    const { ram, disk } = splitMemory(r.mem);
    const loc = NO_LOCATION ? null : locations[Math.floor(Math.random() * locations.length)];

    const body = {
      raw: '',
      date: r.date || null,
      model: r.model,
      cpu: r.cpu || '',
      gpu: r.gpu || '',
      ram,
      disk,
      costYuan: r.price ? Number(r.price) : null,
      sn: r.sn,
      handler: r.handler || '',
      remark: r.remark || '',
      warehouseId,
      locationId: loc?.id ?? null,
      ...(NO_LOCATION ? { allowNoLocation: true } : {}),
    };

    try {
      // SQLite 写并发高时会偶发超时（README 说"失败的重跑一次即可续上"）。
      // 但让人盯着几千行里的三五条红字去重跑，不如先自己退避重试三次 ——
      // 只重试 5xx 与网络错误；4xx 是数据本身的问题，重试一百次也是错。
      let res = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          res = await call('/api/inbound/quick', 'POST', body);
          if (res.status < 500) break;
        } catch (err) {
          res = { status: 0, data: { message: err.message } };
        }
        if (res.status >= 500 || res.status === 0) {
          if (attempt === 3) break;
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
        }
      }
      if (res.status === 200) {
        ok += 1;
      } else {
        fail += 1;
        if (failures.length < 30) failures.push(`${r.sn}: ${res.data?.message ?? res.status}`);
      }
    } catch (err) {
      fail += 1;
      if (failures.length < 30) failures.push(`${r.sn}: ${err.message}`);
    }

    const done = ok + fail;
    if (done % 200 === 0) {
      const sec = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`  已处理 ${done}/${todo.length}（成功 ${ok}，失败 ${fail}，${sec}s）`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));

const sec = ((Date.now() - t0) / 1000).toFixed(0);
console.log(`\n完成：成功 ${ok} 台，失败 ${fail} 台，用时 ${sec}s`);
if (failures.length) {
  console.log('\n失败样例（最多 30 条）：');
  for (const f of failures) console.log('  ' + f);
}
