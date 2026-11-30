/**
 * 修改**单台机器**的档案：换绑到另一个配置 + 改这台机器自己的字段，并把每次改动落成业务记录。
 *
 * 为什么单独一片，而不是在路由里各写几行：这件事同时碰三个口径 ——
 * ① 型号档案（一个型号挂着 N 台机器，改档案 = 改别人）、
 * ② 库存流水与余额（都按 `productId` 记账）、
 * ③ 履历（用户明确要求"改过什么、以前是什么"要查得到）。
 * 漏写任何一处都**不会报错**：漏流水腿是某天 A 条对账突然红，漏变更行是履历里"这台机器从来没变过"。
 * 所以三段收在同一个事务、同一个函数里。
 *
 * 底线落点：
 * - 底线 5（一台机器只有一个归属、同一「机型+CPU+显卡+内存+硬盘」只有一个型号）：
 *   换绑走 `findOrCreateProduct` 的 specKey 原子 upsert，不裂号；**从不修改**型号档案本身，
 *   所以同型号其它机器一台都不受影响 —— 这是"改这一台"的全部含义。
 * - 底线 2（流水是唯一真相，余额只是缓存）：**这台机器当时在库**才补一出一进两条腿并同步两侧余额，
 *   形状与调拨两腿一致（同一 `occurredAt`、同一个 `bizNo` = 变更批次号）。
 *   不在库的机器对该型号的净贡献本来就是 0，硬补腿会把 A 条对账弄反。
 * - 底线 6（业务事实不寄存审计日志）：改前/改后落在 `SerialEdit`，履历读它，不读 `AuditLog`。
 * - 底线 7（多语句写走 `writeTx` 并显式带 `TX_OPTIONS`）：见下面每个导出函数。
 */
import { writeTx, type Tx } from '../../db.ts';
import { conflict, notFound } from '../../lib/http.ts';
import { findOrCreateProduct, nextOrderNo, specKeyOf } from '../../lib/sku.ts';
import { centsToYuan } from '../../../shared/constants.ts';
import { specLine } from '../../../shared/spec.ts';
import { SERIAL_EDIT_LABELS, SERIAL_SPEC_FIELDS, type SerialEditFieldKey } from '../../../shared/serial-edit.ts';
import { TX_OPTIONS, bumpBalance, statusLabel, type OpCtx } from './shared.ts';

/**
 * 表单能提交的东西（zod 白名单在路由层，这里只接已经洗过的值）。
 *
 * 键名必须和 `SERIAL_SPEC_FIELDS` 对得上：spec 那五项里第一槽是**型号名 `name`**，
 * 不是 `Product.model` 列（见 `shared/serial-edit.ts` 里那段真机踩坑记录）。
 */
export interface SerialEditPatch {
  name?: string | null;
  cpu?: string | null;
  gpu?: string | null;
  ram?: string | null;
  disk?: string | null;
  costCents?: number | null;
  remark?: string | null;
  reason?: string | null;
}

interface TargetSpec {
  id: string;
  sku: string;
  name: string;
  /// LEGACY: 前缀 = 回填前的老键，不能拿它做换绑匹配（见 runEdit 里那段守卫）
  specKey: string;
  brand: string | null;
  model: string | null;
  cpu: string | null;
  gpu: string | null;
  ram: string | null;
  disk: string | null;
  screen: string | null;
  color: string | null;
}

interface SerialForEdit {
  id: string;
  sn: string;
  status: string;
  warehouseId: string | null;
  locationId: string | null;
  costCents: number;
  remark: string | null;
  product: TargetSpec;
}

const LOOKUP = {
  id: true, sn: true, status: true, warehouseId: true, locationId: true,
  costCents: true, remark: true,
  product: true,
} as const;

/** 空串与缺省在档案里是同一件事（`specKeyOf` 也是这么算的），统一成 null */
const norm = (v: unknown): string | null => {
  const s = String(v ?? '').trim();
  return s ? s : null;
};

/** 履历上给人看的那一句：留空要显式写出来，否则"空"看着像"没这一栏" */
const shown = (v: string | null): string => v ?? '（空）';

const money = (cents: number): string => `¥${centsToYuan(cents)}`;

/** 这台机器现在这个字段的值（撤销的守卫和"改了没有"的比对都走它，两侧同口径） */
function currentValue(key: SerialEditFieldKey, s: SerialForEdit): string | null {
  if (key === 'costCents') return String(s.costCents ?? 0);
  if (key === 'remark') return norm(s.remark);
  return norm((s.product as unknown as Record<string, string | null>)[key]);
}

/** 展示文本（成本带货币符号，其余按原样） */
function displayValue(key: SerialEditFieldKey, raw: string | null): string {
  if (key === 'costCents') return money(Number(raw ?? 0));
  return shown(raw);
}

/**
 * 改档案的主逻辑。**必须在调用方的事务里跑**（`editSerial` / `undoSerialEdit` 各自开事务）。
 *
 * 返回 `batch = null` 表示"一个字段都没真的变"—— 这时什么都不写、也不发流水。
 * 静默写一条空变更是这类功能最常见的坏味道：履历里会出现"什么都没改的一次修改"。
 */
async function runEdit(
  tx: Tx,
  snKey: string,
  patch: SerialEditPatch,
  ctx: OpCtx,
  reason?: string | null,
): Promise<{
  batch: string | null;
  changes: { field: string; label: string; from: string; to: string }[];
  /**
   * 换绑落到了哪个型号档案，`created` 为真表示**这次顺手新建了一份档案**。
   * 界面上必须说这句：这套系统出过两次"型号裂号"，用户最该立刻知道的就是
   * "我刚才挂到一个已有型号"还是"我又造了一个新型号"。没换绑（只改成本/备注）时是 null。
   */
  target: { sku: string; name: string; created: boolean } | null;
}> {
  const serial = await tx.serialItem.findFirst({ where: { sn: snKey }, select: LOOKUP }) as SerialForEdit | null;
  if (!serial) throw notFound(`序列号 ${snKey} 不存在`);
  // VOIDED 是"撤销采购入库"留下的痕迹：它既不在库也不在外，只是这台 SN 存在过。
  // 给它改配置没有意义（而且会写出一对在库流水），要恢复只能重新入库。
  if (serial.status === 'VOIDED') {
    throw conflict(`「${serial.sn}」的档案已作废，改配置没有意义 —— 请重新入库，而不是改这条痕迹`);
  }

  const old = serial.product;
  const specPatch = {} as Record<(typeof SERIAL_SPEC_FIELDS)[number], string | null>;
  let specTouched = false;
  for (const k of SERIAL_SPEC_FIELDS) {
    if (!(k in patch) || patch[k as keyof SerialEditPatch] === undefined) continue;
    const next = norm(patch[k as keyof SerialEditPatch]);
    if (next !== norm(old[k])) {
      specPatch[k] = next;
      specTouched = true;
    }
  }

  // 目标配置：把改动叠到当前档案上（用户可能只改内存，其余五项必须原样带过去）
  const target = { ...old, ...specPatch } as typeof old;
  let newProduct: TargetSpec | null = null;
  let targetCreated = false;
  if (specTouched) {
    // ⚠ 第一槽喂的是 **`name`（型号名）**，不是 `model` 列 —— `specKeyOf` 的形参叫 model，
    // 但两条历史路径（`POST /products`、`findOrCreateProduct`）都用型号名在算它。
    // 写反过一次：拿 `model` 列算，那一列在这套界面里根本没有写入口，于是永远命中不到
    // 已有档案，"换绑"变成"一路新建空型号名的重复档案"—— 正是 specKey 唯一约束要拦的裂号。
    const key = specKeyOf({
      model: target.name, cpu: target.cpu, gpu: target.gpu, ram: target.ram, disk: target.disk,
    });
    if (old.specKey.startsWith('LEGACY:')) {
      // 老库回填前的档案（specKey = 'LEGACY:' + id）不参与组合键匹配：照配置算出来的键
      // 命中不到它，换绑会变成给同一配置再建一条。先跑 `npm run db:backfill-spec` 合并历史裂号。
      throw conflict(
        `「${old.name || old.sku}」这份型号档案还是回填前的 LEGACY 键，先跑 npm run db:backfill-spec `
        + '把历史裂号合并掉，再改这台机器的配置',
      );
    }
    if (!norm(target.name)) {
      // 型号名是组合键的第一槽：留空会让所有"空名"配置互相撞键，也会新建出一条没有名字的档案
      throw conflict('换绑后的型号名不能为空 —— 它是型号的身份证（组合键第一槽），请先填型号名');
    }
    const found = await tx.product.findUnique({ where: { specKey: key } });
    if (found && found.id === old.id) {
      // 组合键没变（例如同一个型号改大小写、补空格）—— 这种"改动"落不进任何地方：
      // 档案不换、字段也不动（型号档案是共享的，不能为这一台去改它）。
      // 报清楚比"保存成功但其实什么都没发生"好得多。
      throw conflict(
        '这几项配置在系统里算同一个型号（大小写与多余空白会被忽略），没有产生改动。'
        + '要改这个型号的展示信息（型号名 / 品牌 / 屏幕 / 颜色）只能在 API / 对接里改那份档案 —— 本系统没有型号档案页，'
        + '而且那是改整份档案、会影响同型号所有机器。',
      );
    }
    if (found) {
      newProduct = found as unknown as TargetSpec;
    } else {
      // 新配置：按 specKey 原子补建（并发下两个请求只会建出一条，不会裂号）。
      // 品牌/屏幕/颜色**从这台机器原来的档案带过去** —— 同一台机器换了内存不会变成另一个品牌，
      // 但这三项不进 specKey，所以已有档案时不拿它们去覆盖别人（上面 found 分支）。
      const { product, created } = await findOrCreateProduct(
        { model: target.name, cpu: target.cpu, gpu: target.gpu, ram: target.ram, disk: target.disk },
        tx,
      );
      targetCreated = created;
      newProduct = (created && (old.brand || old.screen || old.color)
        ? await tx.product.update({
            where: { id: product.id },
            data: { brand: old.brand, screen: old.screen, color: old.color },
          })
        : product) as unknown as TargetSpec;
    }
  }

  type Row = {
    field: string; fromText: string; toText: string; fromValue: string; toValue: string;
    fromProductId: string | null; toProductId: string | null;
  };
  const rows: Row[] = [];
  const push = (field: SerialEditFieldKey, fromRaw: string | null, toRaw: string | null) => {
    rows.push({
      field,
      fromText: displayValue(field, fromRaw),
      toText: displayValue(field, toRaw),
      fromValue: fromRaw ?? '',
      toValue: toRaw ?? '',
      fromProductId: field in specPatch ? old.id : null,
      toProductId: field in specPatch && newProduct ? newProduct.id : null,
    });
  };

  for (const k of SERIAL_SPEC_FIELDS) {
    if (k in specPatch) push(k as SerialEditFieldKey, norm(old[k]), specPatch[k]);
  }
  if ('costCents' in patch && patch.costCents !== undefined && Number(patch.costCents) !== Number(serial.costCents ?? 0)) {
    push('costCents', String(serial.costCents ?? 0), String(Number(patch.costCents)));
  }
  if ('remark' in patch && patch.remark !== undefined && norm(patch.remark) !== norm(serial.remark)) {
    push('remark', norm(serial.remark), norm(patch.remark));
  }

  if (!rows.length) return { batch: null, changes: [], target: null };

  const batch = await nextOrderNo(tx, 'BG');
  const reasonText = norm(reason ?? patch.reason);
  const now = new Date();

  await tx.serialEdit.createMany({
    data: rows.map((r) => ({
      batch,
      at: now,
      serialId: serial.id,
      sn: serial.sn,
      field: r.field,
      fromText: r.fromText,
      toText: r.toText,
      fromValue: r.fromValue,
      toValue: r.toValue,
      fromProductId: r.fromProductId,
      toProductId: r.toProductId,
      serialStatus: serial.status,
      warehouseId: serial.warehouseId,
      operatorId: ctx.userId,
      operatorName: ctx.username,
      reason: reasonText,
    })),
  });

  await tx.serialItem.update({
    where: { id: serial.id },
    data: {
      ...(newProduct ? { productId: newProduct.id } : {}),
      ...('costCents' in patch && patch.costCents !== undefined ? { costCents: Number(patch.costCents) } : {}),
      ...('remark' in patch && patch.remark !== undefined ? { remark: norm(patch.remark) } : {}),
    },
  });

  // 换绑带出来的账：只有"这台机器现在算在某个型号的在库数里"时才需要动
  if (newProduct) {
    if (serial.status === 'IN_STOCK' && !serial.warehouseId) {
      // 在库却没有归属仓库（历史脏数据）：这时候补腿，两腿该记哪个仓都说不清。
      // 静默跳过会把 A 条对账弄成"余额和流水不一致"而且没人知道为什么 —— 宁可拒掉这一次修改。
      throw conflict(
        `「${serial.sn}」是在库状态却没有归属仓库，先把它归位（库位管理 → 移位）再改配置，`
        + '否则换绑的流水不知道该记在哪个仓',
      );
    }
    if (serial.status === 'IN_STOCK' && serial.warehouseId) {
      // 备注要写的是**配置**，不是型号名：只改内存时新旧档案的型号名相同，
      // 光写名字会打出「甲 → 甲」这种在「出入库记录」里等于没说的行
      const legRemark = `${old.name}（${specLine(old)}） → ${newProduct.name}（${specLine(newProduct)}）`;
      await tx.stockLedger.createMany({
        data: [
          {
            productId: old.id,
            warehouseId: serial.warehouseId,
            // 库位跟着机器原样带走（换绑不改位置），转入腿留空由在库 SN 那边算
            locationId: serial.locationId,
            qty: -1,
            direction: 'OUT',
            bizType: 'RESPEC_OUT',
            bizNo: batch,
            serialId: serial.id,
            operatorId: ctx.userId,
            remark: `配置变更转出：${legRemark}`,
            occurredAt: now,
          },
          {
            productId: newProduct.id,
            warehouseId: serial.warehouseId,
            locationId: serial.locationId,
            qty: 1,
            direction: 'IN',
            bizType: 'RESPEC_IN',
            bizNo: batch,
            serialId: serial.id,
            operatorId: ctx.userId,
            remark: `配置变更转入：${legRemark}`,
            // 配对的两腿必须同一个业务时间：分开的后果与调拨那次同形（补录时一出一进跨两天，流水重放就串了）
            occurredAt: now,
          },
        ],
      });
      // 余额两侧都走 bumpBalance（它是"余额 = 商品×仓库"这条口径的唯一出处，
      // 和 ./verify.ts 的对账判据配套）：在这里另写一份 upsert 就是第四处真相。
      await bumpBalance(tx, old.id, serial.warehouseId, -1);
      await bumpBalance(tx, newProduct.id, serial.warehouseId, 1);
    }
  }

  return {
    batch,
    target: newProduct ? { sku: newProduct.sku, name: newProduct.name, created: targetCreated } : null,
    changes: rows.map((r) => ({
      field: r.field,
      label: SERIAL_EDIT_LABELS[r.field as SerialEditFieldKey] ?? r.field,
      from: r.fromText,
      to: r.toText,
    })),
  };
}

/** 改这台机器的档案（一次提交可以带多项改动，共用一个批次号） */
export async function editSerial(sn: string, patch: SerialEditPatch, ctx: OpCtx) {
  const key = String(sn ?? '').trim().toUpperCase();
  if (!key) throw conflict('缺少序列号');
  return writeTx((tx) => runEdit(tx, key, patch, ctx), TX_OPTIONS);
}

/**
 * 退回某一批修改之前的值。
 *
 * **守卫比动作重要**：如果这批之后又有人改过这台机器，直接写回旧值会**悄悄覆盖掉后一个人的修改** ——
 * 那种数据丢失没有任何痕迹。所以这里逐字段核对"当前值是否还是那一批改成的值"，
 * 对不上就拒掉并说清现在是什么，让用户照着目标值重新改一次（新的改动也会留痕）。
 */
export async function undoSerialEdit(sn: string, batch: string, ctx: OpCtx) {
  const key = String(sn ?? '').trim().toUpperCase();
  const target = String(batch ?? '').trim().toUpperCase();
  if (!key || !target) throw conflict('缺少序列号或批次号');
  return writeTx(async (tx) => {
    const rows = await tx.serialEdit.findMany({ where: { sn: key, batch: target }, orderBy: { at: 'asc' } });
    if (!rows.length) throw notFound(`批次 ${target} 下没有「${key}」的变更记录`);

    const serial = await tx.serialItem.findFirst({ where: { sn: key }, select: LOOKUP }) as SerialForEdit | null;
    if (!serial) throw notFound(`序列号 ${key} 不存在`);

    const drift: string[] = [];
    const patch: SerialEditPatch = {};
    for (const r of rows) {
      const field = r.field as SerialEditFieldKey;
      const nowRaw = currentValue(field, serial);
      if (nowRaw !== (r.toValue || null)) {
        drift.push(
          `${SERIAL_EDIT_LABELS[field] ?? field} 现在是「${displayValue(field, nowRaw)}」，`
          + `而这批修改把它改成了「${r.toText}」`,
        );
      }
      // spec 字段退回旧值；成本/备注退回原值（旧值可能是空，`''` 在 norm 里就是 null）
      (patch as Record<string, unknown>)[field] = r.fromValue;
    }
    if (drift.length) {
      throw conflict(
        `「${serial.sn}」在 ${target} 之后又被改过（${drift.join('；')}），不能直接退回 —— `
        + '退回会把后一次修改悄悄盖掉。请照着要恢复的值重新改一次（会另记一条）。',
      );
    }

    const status = statusLabel(serial.status);
    const r = await runEdit(tx, key, patch, ctx, `撤销 ${target}（撤销时这台机器是${status}）`);
    return { ...r, undone: target };
  }, TX_OPTIONS);
}
