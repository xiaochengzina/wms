import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, writeTx } from '../db.ts';
import { queuedWrite } from '../services/writeQueue.ts';
import { badRequest, listQuery, notFound, pageParams, paged, parse } from '../lib/http.ts';
import { nextOrderNo } from '../lib/sku.ts';
import { currentUser, requirePermission } from '../lib/auth.ts';
import { writeAudit } from '../lib/audit.ts';
import { confirmInboundOrder, TX_OPTIONS } from '../services/stock.ts';
import { originalInboundHandler } from '../services/inboundHandler.ts';
import { RETURN_INBOUND_TYPE, OUT_ON_LOAN_STATUS, SERIAL_STATUS, LIMITS } from '../../shared/constants.ts';
import { specLine } from '../../shared/spec.ts';
import { sheetToCsv, sheetToXlsx, sendSheet, type Sheet } from '../lib/sheet.ts';

/**
 * 借出 / 送修 —— 都是"外借未还"。
 *
 * 机器借出去或送去维修，仍然是公司资产，都要通过入库回到仓库：
 *   借出  → 状态 LOANED，归还在建 LOAN_BACK 入库单
 *   送修  → 状态 REPAIR，返库建 REPAIR_BACK 入库单
 * 两者在待还清单里用"类型"列区分，处理动作都是"归还"。
 */

const DAY = 86_400_000;

/** 从序列号状态反推这是哪种外借 */
function kindOf(status: string) {
  if (status === 'REPAIR') return { kind: 'REPAIR', kindLabel: '送修' };
  return { kind: 'LOAN', kindLabel: '借出' };
}

/** 到期情况的一句话（列表、Excel、CSV 共用，别再各写一遍） */
function dueTextOf(i: { overdue: boolean; overdueDays: number; dueDate: Date | null; daysLeft: number | null }): string {
  if (i.overdue) return `逾期 ${i.overdueDays} 天`;
  if (i.dueDate && i.daysLeft !== null) return i.daysLeft === 0 ? '今天到期' : `还剩 ${i.daysLeft} 天`;
  return '未设应还日';
}

/**
 * 外借未还的行：取数、算逾期、按关键词与"只看逾期"筛选、排序。
 *
 * 列表分页和两个导出端点都走这里 —— 以前导出在前端另算一遍，
 * 于是"导出里的到期情况"和"界面上看到的"是两套代码，改一处就会不一致。
 */
async function buildLoanRows(q: Record<string, string>) {
  const keyword = (q.q ?? '').trim().toUpperCase();

  // 外借的机器通常只有几十台，全部取回算完逾期天数再分页，比在库里排序简单可靠
  const serials = await prisma.serialItem.findMany({
    where: { status: { in: OUT_ON_LOAN_STATUS } },
    orderBy: { outboundAt: 'desc' },
    include: {
      product: { select: { id: true, sku: true, name: true, cpu: true, gpu: true, ram: true, disk: true } },
    },
  });

  const orderNos = [...new Set(serials.map((s) => s.outboundOrderNo).filter(Boolean))] as string[];
  const orders = orderNos.length
    ? await prisma.outboundOrder.findMany({
        where: { orderNo: { in: orderNos } },
        include: {
          partner: { select: { id: true, name: true, phone: true } },
          warehouse: { select: { id: true, name: true } },
        },
      })
    : [];
  const byNo = new Map(orders.map((o) => [o.orderNo, o]));

  const now = Date.now();
  let items = serials.map((s) => {
    const o = s.outboundOrderNo ? byNo.get(s.outboundOrderNo) : undefined;
    const due = o?.dueDate ?? null;
    const days = due ? Math.floor((now - due.getTime()) / DAY) : null;
    const overdueDays = days !== null && days > 0 ? days : 0;
    const daysLeft = due ? Math.ceil((due.getTime() - now) / DAY) : null;
    const meta = kindOf(s.status);
    return {
      id: s.id,
      sn: s.sn,
      status: s.status,
      kind: meta.kind,
      kindLabel: meta.kindLabel,
      product: s.product,
      costCents: s.costCents,
      orderNo: s.outboundOrderNo ?? null,
      borrowedAt: s.outboundAt,
      dueDate: due,
      overdue: overdueDays > 0,
      overdueDays,
      daysLeft,
      dueSoon: daysLeft !== null && daysLeft >= 0 && daysLeft <= 3,
      customer: o?.partner?.name ?? null,
      customerPhone: o?.partner?.phone ?? null,
      sourceWarehouse: o?.warehouse?.name ?? null,
      remark: o?.remark ?? '',
    };
  });

  const summary = {
    total: items.length,
    loaned: items.filter((i) => i.kind === 'LOAN').length,
    repair: items.filter((i) => i.kind === 'REPAIR').length,
    overdue: items.filter((i) => i.overdue).length,
    dueSoon: items.filter((i) => i.dueSoon).length,
    noDueDate: items.filter((i) => !i.dueDate).length,
  };

  if (keyword) {
    items = items.filter(
      (i) =>
        i.sn.includes(keyword) ||
        (i.product?.name ?? '').toUpperCase().includes(keyword) ||
        (i.customer ?? '').toUpperCase().includes(keyword),
    );
  }
  if (q.overdue === '1') items = items.filter((i) => i.overdue);

  // 逾期久的排前面，没设还期的排最后
  items.sort((a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    if (a.overdue && b.overdue) return b.overdueDays - a.overdueDays;
    const at = a.dueDate ? new Date(a.dueDate).getTime() : Infinity;
    const bt = b.dueDate ? new Date(b.dueDate).getTime() : Infinity;
    if (at !== bt) return at - bt;
    const ab = a.borrowedAt ? new Date(a.borrowedAt).getTime() : 0;
    const bb = b.borrowedAt ? new Date(b.borrowedAt).getTime() : 0;
    return ab - bb;
  });

  return { items, summary };
}

/** 导出的列（Excel 与 CSV 共用同一份，界面表格的列顺序与它一致） */
function loanSheetRows(items: Awaited<ReturnType<typeof buildLoanRows>>['items']) {
  return items.map((i) => [
    i.sn,
    i.kindLabel,
    SERIAL_STATUS[i.status]?.label ?? i.status,
    i.product?.name ?? '',
    specLine(i.product),
    dueTextOf(i),
    i.overdue ? i.overdueDays : '',
    i.borrowedAt ? fmtDay(i.borrowedAt) : '',
    i.dueDate ? fmtDay(i.dueDate) : '',
    i.customer ?? '',
    i.customerPhone ?? '',
    i.orderNo ?? '',
    i.sourceWarehouse ?? '',
    i.costCents ? Number((i.costCents / 100).toFixed(2)) : '',
    i.remark ?? '',
  ]);
}

const LOAN_SHEET_HEADER = [
  '序列号',
  '类型',
  '库存状态',
  '型号',
  '配置',
  '到期情况',
  '逾期天数',
  '借出日期',
  '应还日期',
  '借给',
  '联系电话',
  '原出库单号',
  '借出仓库',
  '成本(元)',
  '备注',
];

function fmtDay(v: Date | string): string {
  const d = new Date(v);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export default async function loanRoutes(app: FastifyInstance) {
  /** 外借未还清单（借出 + 送修） */
  app.get('/', { preHandler: requirePermission('stock:read') }, async (req) => {
    const q = listQuery(req);
    const { page, pageSize } = pageParams(q);
    const { items, summary } = await buildLoanRows(q);
    const pageItems = items.slice((page - 1) * pageSize, page * pageSize);
    return { ...paged(pageItems, items.length, page, pageSize), summary };
  });

  /**
   * 导出待还清单（Excel）。
   *
   * 原来只有前端生成的 CSV：界面上就一个「导出 CSV」按钮，想要 Excel 得人自己另存。
   * 现在和出入库记录、机型统计一样走服务端，列定义也收在这里 ——
   * 前端不再自己拼一份，导出和界面看到的是同一套列。
   */
  app.get('/export.xlsx', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const { items } = await buildLoanRows(listQuery(req));
    const taken = items.slice(0, LIMITS.exportRows);
    const sheet: Sheet = {
      name: '待还清单',
      header: LOAN_SHEET_HEADER,
      widths: [16, 8, 10, 30, 30, 14, 10, 12, 12, 24, 14, 18, 12, 12, 24],
      rows: loanSheetRows(taken),
    };
    const buffer = await sheetToXlsx(sheet);
    sendSheet(reply, sheet, 'xlsx', items.length > taken.length);
    return reply.send(buffer);
  });

  /** 同一份数据的 CSV（给脚本、或想用别的软件打开的场合） */
  app.get('/export', { preHandler: requirePermission('stock:read') }, async (req, reply) => {
    const { items } = await buildLoanRows(listQuery(req));
    const taken = items.slice(0, LIMITS.exportRows);
    const sheet: Sheet = {
      name: '待还清单',
      header: LOAN_SHEET_HEADER,
      widths: [16, 8, 10, 30, 30, 14, 10, 12, 12, 24, 14, 18, 12, 12, 24],
      rows: loanSheetRows(taken),
    };
    sendSheet(reply, sheet, 'csv', items.length > taken.length);
    return reply.send(sheetToCsv(sheet));
  });

  /** 归还：自动开一张「借出归还」入库单并确认，机器回到指定库位 */
  app.post('/:id/return', { preHandler: requirePermission('inbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ locationId: z.string().min(1, '请选择归还到哪个库位') }), req.body);
    const user = currentUser(req);

    const serial = await prisma.serialItem.findUnique({ where: { id } });
    if (!serial) throw notFound('机器不存在');
    if (!OUT_ON_LOAN_STATUS.includes(serial.status)) {
      throw badRequest(`这台机器当前状态是「${SERIAL_STATUS[serial.status]?.label ?? serial.status}」，不在外借中`);
    }

    // 借出 → 借出归还；送修 → 维修返库
    const inboundType = RETURN_INBOUND_TYPE[serial.status] ?? 'LOAN_BACK';
    const backLabel = serial.status === 'REPAIR' ? '维修返库' : '借出归还';

    const loc = await prisma.location.findUnique({ where: { id: body.locationId } });
    if (!loc) throw badRequest('库位不存在');

    const src = serial.outboundOrderNo
      ? await prisma.outboundOrder.findUnique({ where: { orderNo: serial.outboundOrderNo } })
      : null;

    // 建草稿 + 确认放进同一个事务（与 /inbound/quick 同一条路子）：
    // 原来分两个事务、靠 catch 里的补偿作废兜底，进程挂在中间就留下一张孤儿 DRAFT 单，
    // 而这张单会一直占着"待还清单已经少了这台"的状态。
    const draft = await writeTx(async (tx) => {
      const orderNo = await nextOrderNo(tx as any, 'RK');
      const created = await tx.inboundOrder.create({
        data: {
          orderNo,
          type: inboundType,
          status: 'DRAFT',
          warehouseId: loc.warehouseId,
          locationId: loc.id,
          partnerId: src?.partnerId ?? null,
          bizDate: new Date(),
          remark: `${backLabel}（原出库单 ${serial.outboundOrderNo ?? '-'}）`,
          // 归还动线不再问一遍"谁收的"——直接沿用这台机器当初的入库人，
          // 否则机器出去一趟，界面上这一列就空了
          handler: await originalInboundHandler(tx, serial),
          operatorId: user.id,
          totalQty: 1,
          totalAmountCents: serial.costCents,
          lines: {
            create: [
              {
                productId: serial.productId,
                qty: 1,
                unitCostCents: serial.costCents,
                serials: { create: [{ sn: serial.sn, heldSn: serial.sn }] },
              },
            ],
          },
        },
      });
      await confirmInboundOrder(created.id, { userId: user.id, username: user.username }, tx);
      return created;
    }, TX_OPTIONS);

    await writeAudit(req, {
      action: serial.status === 'REPAIR' ? 'REPAIR_BACK' : 'LOAN_RETURN',
      targetType: 'InboundOrder',
      targetId: draft.id,
      detail: { sn: serial.sn, orderNo: draft.orderNo, location: loc.code, inboundType },
    });

    return {
      orderId: draft.id,
      orderNo: draft.orderNo,
      sn: serial.sn,
      inboundType,
      kind: serial.status === 'REPAIR' ? 'REPAIR' : 'LOAN',
      backLabel,
      location: { id: loc.id, code: loc.code, name: loc.name },
    };
  });

  /** 续借：改应还日期 */
  app.post('/:id/extend', { preHandler: requirePermission('outbound:write') }, async (req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ dueDate: z.string().min(1, '请选择新的应还日期') }), req.body);

    const due = new Date(body.dueDate);
    if (Number.isNaN(due.getTime())) throw badRequest('应还日期格式不对');

    const serial = await prisma.serialItem.findUnique({ where: { id } });
    if (!serial) throw notFound('机器不存在');
    if (serial.status !== 'LOANED') throw badRequest('只有「借出」的机器可以续借，送修的请修好后直接返库');
    if (!serial.outboundOrderNo) throw badRequest('找不到对应的借出单');

    const order = await prisma.outboundOrder.findUnique({ where: { orderNo: serial.outboundOrderNo } });
    if (!order) throw notFound('借出单不存在');

    await queuedWrite(() => prisma.outboundOrder.update({ where: { id: order.id }, data: { dueDate: due } }));
    await writeAudit(req, {
      action: 'LOAN_EXTEND',
      targetType: 'OutboundOrder',
      targetId: order.id,
      detail: { sn: serial.sn, orderNo: order.orderNo, dueDate: body.dueDate },
    });

    return { ok: true, dueDate: due.toISOString() };
  });
}
