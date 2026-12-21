import type { FastifyInstance } from 'fastify';
import { sheetToCsv, sheetToXlsx, sendSheet } from '../lib/sheet.ts';
import { listQuery } from '../lib/http.ts';
import { requirePermission } from '../lib/auth.ts';
import { verifyBalances } from '../services/stock.ts';
import { summaryHandler, serialsHandler, ledgerHandler, resolveHandler } from './stock/query.ts';
import { serialDetailHandler } from './stock/serial-detail.ts';
import { statsHandler, screenHandler } from './stock/screen.ts';
import { moveLocationHandler } from './stock/movement.ts';
import { serialEditHandler, serialEditUndoHandler } from './stock/serialEdit.ts';
import { modelStatsHandler, buildModelSheet } from './stock/modelStats.ts';
import { optionsHandler } from './stock/options.ts';




export default async function stockRoutes(app: FastifyInstance) {
  /** 按 商品 × 仓库 汇总的库存 */
  app.get('/summary', { preHandler: requirePermission('stock:read') }, summaryHandler);

  /** 序列号级库存明细 —— 回答"这一台现在在哪" */
  app.get('/serials', { preHandler: requirePermission('stock:read') }, serialsHandler);

  /** 单个序列号的完整生命周期 —— 售后追溯的核心接口 */
  app.get('/serial/:sn', { preHandler: requirePermission('stock:read') }, serialDetailHandler);

  /** 库存流水 */
  app.get('/ledger', { preHandler: requirePermission('stock:read') }, ledgerHandler);

  /** 对账：流水汇总 vs 余额表 */
  app.get('/verify', { preHandler: requirePermission('stock:read') }, async () => {
    return verifyBalances();
  });

  /** 出入库统计（首页图表） */
  app.get('/stats', { preHandler: requirePermission('stock:read') }, statsHandler);

  /**
   * 移动库位：把已在库的机器从一个库位挪到另一个库位。
   * 只改库位归属，不产生库存数量变化（同仓库内移动），因此不写 StockLedger，
   * 但必须写审计日志——否则以后谁挪的都查不到。
   */
  app.post('/move-location', { preHandler: requirePermission('stock:adjust') }, moveLocationHandler);

  /**
   * 修改单台机器的档案（配置换绑到另一个型号 + 这台机器自己的成本/备注）。
   *
   * 三条口径决定了它长这样，改动前先读 `services/stock/respec.ts` 的注释：
   * ① 配置住在型号档案上，所以"改这一台" = **换绑**，绝不原地改共享档案（否则同型号其它机器一起变）；
   * ② 在库机器换绑必须补一出一进两条流水并同步两侧余额，否则 A 条对账会把它纠回去；
   * ③ 改前/改后落在 `SerialEdit` 表里（履历要长期读它，不能寄存有保留期的审计日志）。
   */
  app.post('/serial/:sn/edit', { preHandler: requirePermission('stock:adjust') }, serialEditHandler);

  /** 退回某一批修改之前的值（带"这批之后有没有被人再改过"的守卫） */
  app.post('/serial/:sn/edit/:batch/undo', { preHandler: requirePermission('stock:adjust') }, serialEditUndoHandler);

  /**
   * 批量解析序列号。
   * 简化版出库界面靠它实现"扫码即知是哪台机器、在哪个库位"，不用先选商品。
   */
  app.post('/resolve', { preHandler: requirePermission('stock:read') }, resolveHandler);

  /**
   * 库存大屏的聚合数据。
   * 一次请求拿全：总量、各仓库、各库位、各机型，避免大屏轮询时打一堆接口。
   */
  app.get('/screen', { preHandler: requirePermission('stock:read') }, screenHandler);

  /**
   * 在库机型统计（只统计，不改任何数据）。
   *
   * 默认按「型号 + CPU + 显卡」分组；byRam / byDisk 传 1 再按内存、硬盘细分。
   * model / cpu / gpu 是初步筛选，子串匹配，合计与分组数都跟着筛选走。
   * 返回按数量从多到少排好的分组，前端可以自己再切换正序/倒序。
   */
  app.get('/model-stats', { preHandler: requirePermission('stock:read') }, modelStatsHandler);

  /**
   * 在库机型统计导出（Excel / CSV），筛选条件与列表完全一致。
   *
   * docs-endpoints: GET /api/stock/model-stats/export.xlsx, GET /api/stock/model-stats/export
   * ↑ 这两个是循环里动态注册的，scripts/docs-drift-check.mjs 静态扫不出来，
   *   所以在这里显式声明给文档自检看；改路径时这行要一起改，否则自检会报"文档有代码无"。
   */
  for (const [pathname, ext] of [
    ['/model-stats/export.xlsx', 'xlsx'],
    ['/model-stats/export', 'csv'],
  ] as const) {
    app.get(pathname, { preHandler: requirePermission('stock:read') }, async (req, reply) => {
      const q = listQuery(req);
      const byRam = q.byRam === '1' || q.byRam === 'true';
      const byDisk = q.byDisk === '1' || q.byDisk === 'true';
      const sheet = await buildModelSheet({
        warehouseId: q.warehouseId,
        byRam,
        byDisk,
        sort: q.sort,
        model: q.model?.trim() || undefined,
        cpu: q.cpu?.trim() || undefined,
        gpu: q.gpu?.trim() || undefined,
      });

      if (ext === 'xlsx') {
        const buffer = await sheetToXlsx(sheet);
        sendSheet(reply, sheet, 'xlsx');
        return reply.send(buffer);
      }
      sendSheet(reply, sheet, 'csv');
      return reply.send(sheetToCsv(sheet));
    });
  }
}

/**
 * 把在库机型统计拼成一张可导出的表。
 *
 * 与页面显示保持一致：内存/硬盘列只有在勾选了对应细分时才出现；
 * 末尾补一行「合计」，方便直接拿去汇报。
 */

/** 供前端下拉框使用的基础数据 */
export async function optionRoutes(app: FastifyInstance) {
  app.get('/options', { preHandler: requirePermission('stock:read') }, optionsHandler);

}
