/**
 * 「这台机器经历了什么」——单台机器的履历（`GET /api/stock/serial/:sn`）。
 *
 * 从 `query.ts` 原样搬出（那一文件加进 `business=1` 之后顶破了 400 行）。
 * 搬的理由不是"函数太长"而是**读者不同**：`/serials` 与 `/ledger` 是列表页的取数，
 * 这片是把流水、库位移动、档案变更、当前持有人合成一条时间线，改动几乎总是跟着界面走。
 * 端点注册仍留在 `routes/stock.ts`（`docs-drift-check` 静态扫的就是注册处）。
 */
import type { FastifyRequest } from 'fastify';
import { prisma } from '../../db.ts';
import { notFound } from '../../lib/http.ts';
import { OUTBOUND_TYPES } from '../../../shared/constants.ts';
import { SERIAL_EDIT_LABELS, type SerialEditFieldKey } from '../../../shared/serial-edit.ts';
import { attachHandler } from './query.ts';

export async function serialDetailHandler(req: FastifyRequest) {
  const sn = String((req.params as { sn: string }).sn).toUpperCase();
  const serial = await prisma.serialItem.findUnique({
    where: { sn },
    include: {
      // 显式列出，和 `/serials` 用**同一份字段集**（见上面 select）。
      // 以前这里写 `product: true`，同名字段在两个接口里装着不同的东西：
      // 列表给子集、详情给整张表（含 specKey / active / remark / 内部成本价），
      // 于是"详情比列表多几个字段"这件事只在某台机器点开时才暴露，
      // 而前端 types.ts 是手抄 DTO、少字段不会报错、多字段没人用。
      product: { select: { id: true, sku: true, name: true, brand: true, model: true, cpu: true, gpu: true, ram: true, disk: true } },
      warehouse: { select: { id: true, name: true } },
      location: { select: { id: true, code: true, name: true } },
      ledgers: {
        orderBy: { occurredAt: 'asc' },
        include: {
          warehouse: { select: { name: true } },
          // 型号：机器中途可能被改挂到别的型号（撤销重录、VOIDED 复活），
          // 履历里按"当时挂的型号"记，才能和现在对照出差异
          product: { select: { name: true, sku: true } },
          operator: { select: { displayName: true } },
        },
      },
    },
  });
  if (!serial) throw notFound(`序列号 ${sn} 不存在`);

  // 履历页要回答的是"这台机器经历了什么"，光有流水不够：
  //   - 入库人：口径必须和库位查询/补打一致，所以复用 attachHandler，不在这里再拼一遍
  //   - 库位移动：不在流水里（它是独立业务表 LocationMove），漏掉就等于"搬过架子"查不出来
  //   - 现在在谁手上：已售/借出/送修时，出库单上的客户才是答案，光看状态标签没用
  // 库位：流水上只有 locationId（StockLedger 没有到库位的关系，只有这个标量列），
  // 所以按 id 批量查一次再映射。查不到 = 那个库位后来被删了，
  // 这和"当时没归位"是两回事，必须分开显示，不然历史会被读成"机器乱放"。
  const locIds = [...new Set(serial.ledgers.map((l) => l.locationId).filter(Boolean))] as string[];
  const [moves, outOrder, locRows, editRows] = await Promise.all([
    prisma.locationMove.findMany({
      where: { sn },
      orderBy: { at: 'asc' },
      select: { at: true, fromCode: true, toCode: true, operatorName: true, batch: true },
    }),
    serial.outboundOrderNo
      ? prisma.outboundOrder.findUnique({
          where: { orderNo: serial.outboundOrderNo },
          select: { orderNo: true, type: true, dueDate: true, partner: { select: { name: true } } },
        })
      : Promise.resolve(null),
    locIds.length
      ? prisma.location.findMany({ where: { id: { in: locIds } }, select: { id: true, code: true, name: true } })
      : Promise.resolve([]),
    // 档案变更史（改配置 / 成本 / 备注）。它**不在流水里**：一次换绑确实有两腿流水，
    // 但"从 32G 改成 16G"这句话只有 SerialEdit 说得出（改前的值在流水里根本不存在）。
    // 也不在审计日志里——审计有保留期，业务历史不能寄存（见 SerialEdit 的表注释）。
    prisma.serialEdit.findMany({
      where: { sn },
      orderBy: { at: 'asc' },
      select: {
        batch: true, at: true, field: true, fromText: true, toText: true,
        serialStatus: true, operatorName: true, reason: true,
      },
    }),
  ]);
  const locById = new Map(locRows.map((l) => [l.id, l]));

  // 每一笔事件"关联的是哪个客户/供应商"：流水上只有单号，往来单位在单据那边。
  // 原来只有当前那张出库单显示得出客户，历史上借给过谁、从哪家供应商进的货都查不到。
  const bizNos = [...new Set(serial.ledgers.map((l) => l.bizNo).filter(Boolean))] as string[];
  const [inOrders, outOrders] = bizNos.length
    ? await Promise.all([
        prisma.inboundOrder.findMany({
          where: { orderNo: { in: bizNos } },
          select: { orderNo: true, refNo: true, partner: { select: { name: true } } },
        }),
        prisma.outboundOrder.findMany({
          where: { orderNo: { in: bizNos } },
          select: { orderNo: true, dueDate: true, partner: { select: { name: true } } },
        }),
      ])
    : [[], []];
  const byNo = new Map<string, { partner: string | null; refNo: string | null; dueDate: Date | null }>();
  for (const o of inOrders) byNo.set(o.orderNo, { partner: o.partner?.name ?? null, refNo: o.refNo, dueDate: null });
  for (const o of outOrders) {
    const prev = byNo.get(o.orderNo);
    byNo.set(o.orderNo, { partner: o.partner?.name ?? prev?.partner ?? null, refNo: prev?.refNo ?? null, dueDate: o.dueDate });
  }

  const [withHandler] = await attachHandler([serial]);
  return {
    ...withHandler,
    /** 这台机器当前挂在外面时：哪张出库单、什么类型、借给谁、应还日期 */
    holder: outOrder
      ? {
          orderNo: outOrder.orderNo,
          type: outOrder.type,
          typeLabel: OUTBOUND_TYPES[outOrder.type]?.label ?? outOrder.type,
          partner: outOrder.partner?.name ?? null,
          dueDate: outOrder.dueDate,
        }
      : null,
    timeline: serial.ledgers.map((l) => ({
      id: l.id,
      at: l.occurredAt,
      /**
       * 这笔记进流水的真实时刻。撤销腿的 `at` 是被撤销那一笔的时间（作废单在任何口径净额
       * 才都为零），只看 `at` 分不出「出库」和「撤销这笔出库」谁先发生 —— 时间线就会
       * 在两条同刻的记录之间随机排。带上它，界面才排得对、也才说得清为什么这么排。
       */
      recordedAt: l.createdAt,
      direction: l.direction,
      bizType: l.bizType,
      bizNo: l.bizNo,
      warehouse: l.warehouse?.name ?? '-',
      locationId: l.locationId,
      // 有 locationId 却查不到 = 库位已被删除；没有 locationId = 当时就没归位
      location: l.locationId ? (locById.get(l.locationId)?.code ?? null) : null,
      locationName: l.locationId ? (locById.get(l.locationId)?.name ?? null) : null,
      locationGone: !!l.locationId && !locById.has(l.locationId),
      product: l.product?.name ?? null,
      productSku: l.product?.sku ?? null,
      partner: byNo.get(l.bizNo)?.partner ?? null,
      refNo: byNo.get(l.bizNo)?.refNo ?? null,
      dueDate: byNo.get(l.bizNo)?.dueDate ?? null,
      operator: l.operator?.displayName ?? '-',
      remark: l.remark,
    })),
    moves,
    /**
     * 按批次折叠的档案变更（一次提交同时改内存和硬盘，履历上算一条记录）。
     * 每批带上"当时这台机器是什么状态"，因为它决定那一批有没有配一对流水腿 ——
     * 没有这个信息，看到"型号变了"却查不到台数为什么跟着变，就只能去翻流水猜。
     */
    edits: [...new Set(editRows.map((e) => e.batch))].flatMap((batch) => {
      const items = editRows.filter((e) => e.batch === batch);
      const head = items[0];
      if (!head) return [];
      return [{
        batch,
        at: head.at,
        operator: head.operatorName,
        reason: head.reason,
        serialStatus: head.serialStatus,
        items: items.map((e) => ({
          field: e.field,
          label: SERIAL_EDIT_LABELS[e.field as SerialEditFieldKey] ?? e.field,
          from: e.fromText,
          to: e.toText,
        })),
      }];
    }),
  };
}
