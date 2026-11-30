/**
 * 「修改这台机器」的两个端点实现（注册语句在 `routes/stock.ts`，那边才有字面量路径 ——
 * `test:docs` 的端点识别只扫顶层路由文件）。
 *
 * 权限用 `stock:adjust`（仓管 / 主管 / admin 有）而不是 `product:write`：
 * 日常场景就是仓管扫码发现配置录错了要当场改。代价是**这条路可能会自动补建一个型号档案**
 * （目标配置在系统里还不存在时），而"新建型号"通常要 `product:write`。
 * 这是有意开的例外，写清楚在三处：这里、`docs/接口清单.md` 的拒绝条件、以及
 * `services/stock/respec.ts` 的注释 —— 藏起来的权限松动最容易被下一个人当成 bug 修掉。
 * 例外只到"按 specKey 补建一条空档案（成本 0、不定价）"为止，不修改任何已有档案。
 */
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parse } from '../../lib/http.ts';
import { currentUser } from '../../lib/auth.ts';
import { writeAudit } from '../../lib/audit.ts';
import { editSerial, undoSerialEdit } from '../../services/stock/respec.ts';

/**
 * 白名单只有这些字段（`SERIAL_EDIT_FIELDS` 里 `kind:'spec'` + `kind:'serial'` 那两项）。
 *
 * **写法有两处讲究**（都是 `test:param-contract` 决定的，它靠正则展开 zod 表达式，
 * 只认 `z.object(` 开头与 `.extend/.omit/.pick/.partial/.required/.strict` 这些链式；
 * 遇到不认识的写法只打印一句「无证据（schema 展不开）」—— 那等于这个端点的入参契约从此没人对账，
 * 而它不算失败，很容易一路绿着过去）：
 * ① 不用 `.refine(...)`（展不开）；② 不用 `z.strictObject({...})`（同样展不开），
 * 改成 `.strict()` 挂在链尾——效果一样，门禁也还能看。
 *
 * 为什么要 `.strict()`：`model`（机型列）/ 品牌 / 屏幕 / 颜色**故意不收**（它们不参与 specKey 匹配，
 * 改了要么落在共享的型号档案上影响同型号其它机器，要么无处可落）。默认写法是**静默丢掉**未知键，
 * 那正好是本仓库反复拦的那个形状——"界面上有这一格、后端偷偷没存，用户以为改好了"。
 * 拒收会明确报错，界面把这几格显示成只读并写明去哪儿改。
 * SN 也不收（全局唯一 = 实物身份）；状态 / 仓库 / 库位走各自的单据，不在这里开第二个入口。
 *
 * "一个字段都没传"由服务层兜（`runEdit` 里没有真改动就不写任何记录、也不发流水）。
 */
const editSchema = z.object({
  name: z.string().trim().max(60).optional().nullable(),
  cpu: z.string().trim().max(60).optional().nullable(),
  gpu: z.string().trim().max(60).optional().nullable(),
  ram: z.string().trim().max(30).optional().nullable(),
  disk: z.string().trim().max(30).optional().nullable(),
  costCents: z.number().int().min(0).max(99_999_900).optional().nullable(),
  remark: z.string().trim().max(500).optional().nullable(),
  reason: z.string().trim().max(200).optional().nullable(),
}).strict();

export async function serialEditHandler(req: FastifyRequest) {
  const sn = String((req.params as { sn?: string }).sn ?? '');
  const body = parse(editSchema, req.body);
  const user = currentUser(req);
  const r = await editSerial(sn, body, { userId: user.id, username: user.username });
  if (r.batch) {
    await writeAudit(req, {
      action: 'SERIAL_EDIT',
      targetType: 'SerialItem',
      targetId: sn,
      detail: { batch: r.batch, changes: r.changes, reason: body.reason ?? null },
    });
  }
  return r;
}

export async function serialEditUndoHandler(req: FastifyRequest) {
  const sn = String((req.params as { sn?: string }).sn ?? '');
  const batch = String((req.params as { batch?: string }).batch ?? '');
  const user = currentUser(req);
  const r = await undoSerialEdit(sn, batch, { userId: user.id, username: user.username });
  await writeAudit(req, {
    action: 'SERIAL_EDIT_UNDO',
    targetType: 'SerialItem',
    targetId: sn,
    detail: { undone: r.undone, batch: r.batch, changes: r.changes },
  });
  return r;
}
