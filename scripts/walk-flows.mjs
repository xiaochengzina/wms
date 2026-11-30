/**
 * 笔 2 之二：**真动作流程**（每条都必须落到接口能核对的结果上）。
 *
 * 与 `ui-check` 的分工不是"再点一遍"，而是**换人来点**：`ui-check` 全程以 admin 操作
 * （`ui-check.mjs:211` 是它唯一一次界面登录），而日常用这套系统的是仓管。
 * 同一个按钮在不同角色下的可见性与"做完之后账对不对"，以前没有一支自检从界面层验过。
 *
 * 约定：界面弹了提示不等于账落下了，所以每条流程后面都跟着一次接口回读；
 * 真值一律从接口拿，不从界面拿。工具集（tap / fill / selectOption）会把这次操作记进台账，
 * 记不上就抛错。
 */
import fs from 'node:fs';
import { readNav } from './lib/nav.mjs';

/**
 * 轮询到条件成立为止（返回是否成立）。
 *
 * **写操作之后读结果一律用它，不要用固定 `waitForTimeout`**：`test:browser` 是八支自检连着跑，
 * 机器是忙的，而点下去到"后端真的写完"之间隔着一次排队写（SQLite 单写者）。
 * 2026-11-30 就是这么红过一次：单独跑 `test:walk` 全绿，整批跑就报
 * `界面上停用了「walk_u_528cf」，它却还能登录` —— 那句 1.5 秒固定等待不够，
 * 而**一条会在负载下假的红的判据，教给人的是"红了也别理"**，比没有判据更糟。
 * 反过来"等界面自己重取"的地方也一样（见 ` vanished` 那一段）。
 */
async function until(fn, { timeout = 15_000, every = 600 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, every));
  }
}

export const FLOWS = [
  {
    page: '/screen',
    role: 'WAREHOUSE',
    label: '大屏扫一台机器，定位弹窗必须给出它所在的那一格（回车与「定位库位」两条路径都走）',
    async run(t) {
      const row = await pickInStock(t);
      await t.goto('/screen');
      const box = await t.fill('/screen', '扫描 / 输入序列号后回车', row.sn);
      await box.press('Enter');
      const modal = t.page.locator('.ant-modal', { hasText: '这台机器在库位' }).last();
      await modal.waitFor({ timeout: 20_000 });
      const shown = (await modal.innerText()).replace(/\s+/g, '');
      const want = (row.location?.code ?? '未归位').replace(/\s+/g, '');
      if (!shown.includes(want)) {
        t.fail(`大屏定位「${row.sn}」显示的不是它所在的 ${want}：${shown.slice(0, 80)}`);
      }
      await modal.locator('.ant-modal-close').first().click().catch(() => undefined);
      await t.waitForOverlayGone();

      // 第二条路径：不回车，点 `Input.Search` 那个 enterButton「定位库位」。
      // 它和回车走的是同一个 `onLocate`，但**按钮渲染与点击绑定是另一段代码** ——
      // 台账里这条以前一直算"从没被点过"（2026-11-30）。
      await t.fill('/screen', '扫描 / 输入序列号后回车', row.sn);
      await t.tap('/screen', '定位库位');
      const modal2 = t.page.locator('.ant-modal', { hasText: '这台机器在库位' }).last();
      await modal2.waitFor({ timeout: 20_000 });
      const shown2 = (await modal2.innerText()).replace(/\s+/g, '');
      if (!shown2.includes(want)) {
        t.fail(`点「定位库位」按钮定位「${row.sn}」显示的不是 ${want}：${shown2.slice(0, 80)}`);
      }
      await modal2.locator('.ant-modal-close').first().click().catch(() => undefined);
      await t.waitForOverlayGone();

      // 清除 ×：组件自己的像素、不进台账，但用户靠它复位搜索框，所以要按行为断言一次
      await t.clearField('/screen', '扫描 / 输入序列号后回车');
      return `${row.sn} → ${row.location?.code ?? '未归位'}（回车与按钮两条路径都对、清除 × 能用）`;
    },
  },
  {
    page: '/screen',
    role: 'ADMIN',
    label: '顶栏「切换菜单」折叠：侧栏宽度真的变了，再点一次能展开回原宽',
    async run(t) {
      // 折叠状态会写进 localStorage（`wms.sider.collapsed`），所以这一步必须**点回原状**再退出，
      // 否则后面的步骤是在折叠布局里跑的（窄侧栏会让菜单项文字消失，症状像"入口没了"）
      await t.goto('/screen');
      const w = () => t.page.locator('.ant-layout-sider').first().evaluate((e) => e.getBoundingClientRect().width);
      const before = await w();
      await t.tapHeader('@header', '切换菜单');
      await t.page.waitForTimeout(900);
      const after = await w();
      if (!(after < before)) t.fail(`点「切换菜单」之后侧栏宽度没变（${Math.round(before)} → ${Math.round(after)} px）`);
      await t.tapHeader('@header', '切换菜单');
      await t.page.waitForTimeout(900);
      const back = await w();
      if (Math.abs(back - before) > 2) t.fail(`再点一次没展开回原宽（${Math.round(before)} → ${Math.round(back)} px）`);
      return `侧栏 ${Math.round(before)} → ${Math.round(after)} → ${Math.round(back)} px`;
    },
  },
  {
    page: '/query',
    role: 'WAREHOUSE',
    label: '仓管在库位查询里按 SN 查得到这台机器',
    async run(t) {
      const row = await pickInStock(t);
      await t.goto('/query');
      await t.fill('/query', '扫码或输入', row.sn);
      await t.tap('/query', '查询');
      await t.page.waitForTimeout(1200);
      const text = await t.page.locator('body').innerText();
      if (!text.includes(row.sn)) t.fail(`[WAREHOUSE] 库位查询界面上查不到刚在库的 ${row.sn}`);
      const hit = (await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0];
      if (hit?.sn !== row.sn) t.fail(`界面说查到了 ${row.sn}，接口却没查到（两边各说一套）`);
      return row.sn;
    },
  },
  {
    page: '/machine',
    role: 'WAREHOUSE',
    label: '仓管在单据中心查履历：界面画的条数不得少于接口给的流水数',
    async run(t) {
      const row = await pickInStock(t);
      await t.goto('/machine');
      await t.fill('/machine', '扫码枪扫一下', row.sn);
      await t.tap('/machine', '查履历');
      await t.page.getByText(`机器档案 · ${row.sn}`).waitFor({ timeout: 20_000 });
      await t.page.waitForTimeout(800);
      const items = await t.timelineItems();
      const rec = await t.api(`/stock/serial/${row.sn}`);
      const n = (rec?.timeline ?? []).length;
      if (items.length === 0) t.fail(`[WAREHOUSE] 单据中心里 ${row.sn} 的履历一条都没画`);
      if (n === 0) t.fail(`接口说这台机器有 0 条流水（不对，至少该有一条入库）`);
      // 流水 + 库位移动两块并成一条时间线，界面条数只多不少
      if (items.length && items.length < n) t.fail(`履历界面画了 ${items.length} 条，接口光流水就有 ${n} 条`);
      return `${row.sn}：${items.length} 条 / 接口流水 ${n} 条`;
    },
  },
  {
    page: '/outbound',
    role: 'WAREHOUSE',
    label: '仓管出库一台 → 到出入库记录里点「作废」→ 机器必须回到在库（整条链在界面上走通）',
    async run(t) {
      const row = await pickInStock(t);
      const cust = await pickCustomer(t);
      await t.goto('/outbound');
      await t.fill('/outbound', '把光标放在这里，逐台扫码', row.sn);
      await t.page.waitForTimeout(1500);
      // 「清空」这颗粒以前没人点过：它只在框里有内容时出现，点下去必须真的把内容抹掉
      // （只清文本不清解析结果的话，核对卡和"几台"那颗标签会继续显示上一批 —— 是会被看见的错）
      if ((await t.page.locator('body').innerText()).includes('0 台')) {
        t.fail(`扫码框粘了 ${row.sn} 之后台数标签还是 0 台（解析没跟着输入走）`);
      }
      await t.tap('/outbound', '清空');
      const left = await t.page.locator('textarea').first().inputValue();
      if (left.trim() !== '') t.fail(`点「清空」之后框里还剩「${left.slice(0, 24)}」`);
      if (!(await t.page.locator('body').innerText()).includes('0 台')) {
        t.fail('点「清空」之后台数标签没有回到 0 台');
      }
      await t.fill('/outbound', '把光标放在这里，逐台扫码', row.sn);
      await t.page.waitForTimeout(1200);
      const modelName = row.product?.name ?? '';
      if (modelName && !(await t.page.locator('body').innerText()).includes(modelName)) {
        t.fail(`[WAREHOUSE] 扫码框粘了 ${row.sn}，核对卡却没认出这台机器的型号「${modelName}」`);
      }
      await t.selectOption('/outbound', '选择客户', cust.name);
      await t.tap('/outbound', '确认出库');
      // 出库要**二次确认**（modal.confirm）—— 少了这一刀，机器根本不会被扣减，
      // 而界面上一句"完成，共 N 台"照样弹（这条是我自己踩出来的：第一次跑就在报"机器还是 IN_STOCK"）
      const ok = t.page.locator('.ant-modal-confirm .ant-btn-primary').first();
      await ok.waitFor({ timeout: 15_000 });
      await ok.click();
      await t.page.getByText(/完成，共 \d+ 台/).first().waitFor({ timeout: 25_000 });
      await until(async () => ((((await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0])?.status === 'SOLD')));
      await t.waitForOverlayGone();
      const afterOut = (await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0];
      if (afterOut?.status !== 'SOLD') {
        t.fail(`界面上出库成功，接口里这台机器却是 ${afterOut?.status}（应为已售）`);
        return null;
      }

      await t.goto('/history');
      const rowLoc = t.page.locator('tbody tr').filter({ hasText: row.sn }).first();
      if ((await rowLoc.count()) === 0) throw new Error(`出入库记录第一页找不到含 ${row.sn} 的那一行`);
      await rowLoc.locator('button', { hasText: '作废' }).first().click();
      await t.page.waitForTimeout(800);
      const confirm = t.page.locator('.ant-modal-wrap').filter({ hasText: '作废' }).last();
      await confirm.waitFor({ timeout: 15_000 });
      await confirm.locator('button').filter({ hasText: /确定作废/ }).first().click();
      await until(async () => ((((await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0])?.status === 'IN_STOCK')));
      await t.waitForOverlayGone();
      const back = (await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0];
      if (back?.status !== 'IN_STOCK') {
        t.fail(`界面上作废成功，接口里这台机器却还是 ${back?.status} —— 红冲没把机器放回在库`);
      }
      return `${row.sn} 出库 → 界面作废 → 回到 ${back?.status}`;
    },
  },
  {
    page: '/settings',
    role: 'ADMIN',
    label: '系统设置点「立即备份」，备份文件数必须真的 +1',
    async run(t) {
      await t.goto('/settings');
      const before = ((await t.api('/system/backups'))?.files ?? []).length;
      await t.tap('/settings', '立即备份');
      await until(async () => ((((await t.api('/system/backups'))?.files ?? []).length > before)));
      const after = ((await t.api('/system/backups'))?.files ?? []).length;
      if (after <= before) t.fail(`点「立即备份」之后备份文件还是 ${after} 份（之前 ${before}），界面那句成功是空的`);
      return `备份 ${before} → ${after} 份`;
    },
  },
  {
    page: '/screen',
    role: 'WAREHOUSE',
    label: '顶栏「修改密码」：原密码填错必须当场被拒、弹窗不许自己关、登录态不能被改掉',
    async run(t) {
      // 这条是 2026-11-29 弹窗对账（`test:conventions` 第 16 条）补上的：
      // 「修改密码」以前从来没有被任何自检点开过，接口侧也没有一条断言（`e2e-api` 零命中）。
      // 只走**失败**那一支 —— 成功改密会把后面所有步骤的登录态换掉，那是 ui-check 该管的，不是走查。
      await t.goto('/screen');
      await t.openMenu('@header', '账号菜单', '修改密码');
      await t.fillField('@header', '原密码', '绝不可能是真的旧口令');
      await t.fillField('@header', '新密码', 'walk-new-pass-12345');
      // 这一下 POST 就该被后端拒（拒不了才是缺陷），先登记，免得全局监听器把它记成真问题
      t.planReject?.('POST', /\/auth\/change-password/);
      await t.tapModal('@header', '确认修改');
      await t.page.waitForTimeout(1500);
      const toast = await t.toastText();
      if (!toast.includes('原密码')) {
        t.fail(`原密码填错却没有被拒（提示：${toast.slice(0, 80) || '一条提示都没有'}）`);
      }
      const modal = t.page.locator('.ant-modal-wrap', { hasText: '修改密码' }).last();
      if (!(await modal.isVisible().catch(() => undefined))) {
        t.fail('改密码被拒之后弹窗自己关了 —— 用户得从头再填一遍');
      }
      const me = await t.api('/auth/me');
      // 按**角色**比而不按用户名比：这条流程现在由走查的仓管账号跑（用户名带随机后缀），
      // 而"改密失败不该把人的登录态改掉"这件事与是谁无关
      if (me?.user?.role !== t.role) {
        t.fail(`改密码失败之后登录态出了问题：/auth/me 的 user = ${JSON.stringify(me?.user ?? null).slice(0, 60)}`);
      }
      await t.tapModal('@header', '取 消');
      await t.waitForOverlayGone();
      return toast.slice(0, 24);
    },
  },
  {
    page: '/stocktake',
    role: 'WAREHOUSE',
    label: '盘点抽屉：取消不结束 → 结束报差异 → 按盘亏开单取消不建单 → 收尾作废',
    async run(t) {
      // 这一条补的是 `POPUP_COVER` 里的 gap：`结束盘点` 藏在抽屉里，走查的枚举表不做两级展开，
      // 于是它"界面看得见、没有一条自检点过"（台账与登记台账当时都这么说）。
      // 演示库里的盘点单都是已完成的，抽屉里那一颗「结束盘点」根本不会出现 ——
      // 所以这一步先**用接口建一张进行中的**，点完确认再取消掉，不留残留单据。
      const sc = await t.api('/stock/screen');
      const wh = (sc?.warehouses ?? [])[0];
      if (!wh) throw new Error('临时实例里没有仓库，这一条等于没测');
      const made = await t.apiPost('/stocktakes', { warehouseId: wh.id, remark: '走查自检：结束盘点确认框' });
      if (!made?.id) throw new Error(`建盘点单失败：${JSON.stringify(made).slice(0, 100)}`);
      const row = made;
      await t.goto('/stocktake');
      await t.tap('/stocktake', row.status === 'DRAFT' ? '继续盘点' : '查看', '链接');
      const drawer = t.page.locator('.ant-drawer-open');
      await drawer.waitFor({ timeout: 20_000 });
      await t.tapModal('/stocktake', '结束盘点');
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const text = (await ask.innerText()).replace(/\s+/g, ' ');
      if (!text.includes('结束后不能再扫码')) t.fail(`「结束盘点？」确认框没讲清后果：${text.slice(0, 90)}`);
      if (!/应盘 \d+ 台/.test(text)) t.fail(`确认框没报出差异数（应盘 / 已盘到 / 未盘到 / 多出来）：${text.slice(0, 90)}`);
      await ask.getByRole('button', { name: /再\s*盘\s*一\s*会儿/ }).click();
      await t.page.waitForTimeout(700);
      const after = await t.api(`/stocktakes/${row.id}`);
      if (after?.status !== row.status) t.fail(`取消之后盘点单状态从 ${row.status} 变成 ${after?.status} —— 「再盘一会儿」不该把单结束掉`);
      // ---- 扫码登记：抽屉里那个扫码框与那颗「登记」以前没人真填过（弹窗枚举一律取消），
      // 而"扫进去的号到底进了这张单没有"是盘点抽屉**唯一**的写入。两条路径都要走，
      // 因为它们是两段代码：粘贴进去点「登记」= 一次提交多个；扫码枪以回车收尾 = **当场直接登记**
      // （`onKeyDown` 里 Enter 直接调 `submitScan`，所以按过回车之后"本次待登记"会回到 0，
      // 而不是停在 1 —— 第一版我把这条断言写反了，红在正确行为上）
      const detail0 = await t.api(`/stocktakes/${row.id}`);
      const free = (detail0?.items ?? []).filter((i) => i.expected && !i.scannedAt);
      if (free.length < 2) throw new Error(`这张盘点单只剩 ${free.length} 条未登记的应盘明细，登记这两条腿没法验`);
      const drawerText = () => t.page.locator('.ant-drawer-open');

      // 路径 A：粘贴两个号、**不按回车**，点「登记」
      const pasted = `${free[0].sn} ${free[1].sn}`;
      await t.fill('/stocktake', '光标放这里逐台扫码', pasted);
      await t.page.waitForTimeout(800);
      let hint = (await drawerText().innerText()).replace(/\s+/g, '');
      if (!hint.includes('本次待登记2个')) {
        t.fail(`粘了 2 个号，抽屉里那句"本次待登记"不是 2 个：${hint.slice(hint.indexOf('本次待登记'), hint.indexOf('本次待登记') + 24)}`);
      }
      await t.tapModal('/stocktake', '登记');
      await until(async () => (((await t.api(`/stocktakes/${row.id}`))?.items ?? []).filter((x) => x.scannedAt).length >= 2));
      let detail1 = await t.api(`/stocktakes/${row.id}`);
      for (const it of [free[0], free[1]]) {
        const got = (detail1?.items ?? []).find((x) => x.sn === it.sn);
        if (!got?.scannedAt) t.fail(`点「登记」之后接口里 ${it.sn} 的 scannedAt 还是空（登记没落到库）`);
      }
      hint = (await drawerText().innerText()).replace(/\s+/g, '');
      if (!hint.includes('本次待登记0个')) t.fail(`登记之后"本次待登记"没归零（框里的内容还留着？）：${hint.slice(hint.indexOf('本次待登记'), hint.indexOf('本次待登记') + 24)}`);

      // 路径 B：回车 = 直接登记（扫码枪的用法）
      await t.fill('/stocktake', '光标放这里逐台扫码', free[2] ? free[2].sn : '');
      await t.page.locator('.ant-drawer-open textarea').first().press('Enter');
      await until(async () => ((await t.api(`/stocktakes/${row.id}`))?.items ?? []).filter((x) => x.scannedAt).length >= 3);
      detail1 = await t.api(`/stocktakes/${row.id}`);
      if (free[2]) {
        const got2 = (detail1?.items ?? []).find((x) => x.sn === free[2].sn);
        if (!got2?.scannedAt) t.fail(`按回车之后 ${free[2].sn} 没被登记（扫码枪那种用法走不通）`);
      }
      const exp = detail1?.stat?.expected ?? 0;
      const wantMissing = exp - (free[2] ? 3 : 2);
      if ((detail1?.stat?.scannedExpected ?? 0) !== (free[2] ? 3 : 2)) {
        t.fail(`登记了 ${free[2] ? 3 : 2} 台，接口说的"已盘到"却是 ${detail1?.stat?.scannedExpected}`);
      }

      // 上一段验的是"取消不该结束"。这一段真的把它结束掉 ——
      // `按盘亏开单` 那两颗按钮的出现条件是 `status === 'DONE' && missing > 0`，
      // 也就是**不结束就永远点不到**，这正是它一直挂在 gap 里的原因。
      const scrapBefore = (await t.api('/outbound?type=SCRAP&pageSize=1'))?.total ?? 0;
      await t.tapModal('/stocktake', '结束盘点');
      const askFinish = await t.confirm();
      await askFinish.waitFor({ timeout: 20_000 });
      await askFinish.getByRole('button', { name: /确\s*认\s*结\s*束/ }).click();
      await t.page.waitForTimeout(1600);
      const done = await t.api(`/stocktakes/${row.id}`);
      if (done?.status !== 'DONE') throw new Error(`点「确认结束」之后状态是 ${done?.status}，应当是 DONE`);
      const alertText = (await t.page.locator('.ant-drawer-open .ant-alert').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
      if (!/盘亏（未盘到）\d+ 台/.test(alertText)) {
        t.fail(`结束后抽屉顶部没报出差异数：${alertText.slice(0, 90)}`);
      } else if (!alertText.replace(/\s+/g, '').includes(`盘亏（未盘到）${wantMissing}台`.replace(/\s+/g, ''))) {
        // 上面刚登记了 1 台，未盘到必须是"应盘 - 1"。这条断言同时钉住两件事：
        // **登记的号真的算进来了**，以及**结束时报的差异数与列表用的是同一个口径**
        t.fail(`已登记到 ${detail1?.stat?.scannedExpected} 台（应盘 ${exp}），结束时的差异却没说未盘到 ${wantMissing} 台：${alertText.slice(0, 100)}`);
      }
      // 差异开单：确认框必须点名"未盘到的 N 台"与目标类型，**点取消之后不许多出任何单据**
      if ((await t.page.locator('.ant-drawer-open button', { hasText: '按盘亏开报废' }).count()) === 0) {
        throw new Error(`结束后没有出现「按盘亏开报废」—— 差异 Alert 的 action 或 canOutboundWrite 不满足｜${alertText.slice(0, 80)}`);
      }
      // 用 `tapModal` 而不是裸 locator：这样这一下点击会进台账（覆盖率不能"点了但没人记"）
      await t.tapModal('/stocktake', '按盘亏开报废');
      const askDiff = await t.confirm();
      await askDiff.waitFor({ timeout: 20_000 });
      const diffText = (await askDiff.innerText()).replace(/\s+/g, ' ');
      if (!/把 \d+ 台未盘到的机器开成「报废」/.test(diffText)) {
        t.fail(`盘亏开单的确认框没讲清开的是什么：${diffText.slice(0, 110)}`);
      }
      // 这句承诺是这一支最要紧的文案：点下去就是**真出库**，不是"记录一下差异"
      if (!diffText.includes('这会立刻确认出库并扣减库存')) {
        t.fail(`盘亏开单的确认框没写明会立刻扣库存：${diffText.slice(0, 110)}`);
      }
      // 取消按钮的文案是「再想想」（不是默认的「取消」），写错就会一直等到超时
      await askDiff.getByRole('button', { name: /再\s*想\s*想/ }).click({ timeout: 15_000 });
      await t.page.waitForTimeout(800);
      const scrapAfter = (await t.api('/outbound?type=SCRAP&pageSize=1'))?.total ?? 0;
      const otherBefore = (await t.api('/outbound?type=OTHER&pageSize=1'))?.total ?? 0;
      if (scrapAfter !== scrapBefore) {
        t.fail(`取消之后报废单数量从 ${scrapBefore} 变成 ${scrapAfter} —— 差异开单的确认框点取消不该建单`);
      }
      // 另一颗「按盘亏开其它出库」：同一支确认框的另一种类型，点了也只做取消
      if ((await t.page.locator('.ant-drawer-open button', { hasText: '按盘亏开其它出库' }).count()) > 0) {
        await t.tapModal('/stocktake', '按盘亏开其它出库');
        const askOther = await t.confirm();
        await askOther.waitFor({ timeout: 20_000 });
        const otherText = (await askOther.innerText()).replace(/\s+/g, ' ');
        if (!otherText.includes('开成「其它出库」')) t.fail(`另一颗盘亏按钮的确认框类型不对：${otherText.slice(0, 90)}`);
        await askOther.getByRole('button', { name: /再\s*想\s*想/ }).click({ timeout: 15_000 });
        await t.page.waitForTimeout(700);
        const otherAfter = (await t.api('/outbound?type=OTHER&pageSize=1'))?.total ?? 0;
        if (otherAfter !== otherBefore) t.fail(`取消之后其它出库单数量从 ${otherBefore} 变成 ${otherAfter}`);
      } else {
        t.fail('差异 Alert 上没有「按盘亏开其它出库」那颗按钮（两种差异开单只给了一种？）');
      }
      await t.page.keyboard.press('Escape');
      await t.waitForOverlayGone();
      // 收尾的作废也走界面（`链接|作废` 以前只被弹窗枚举打开过确认框、然后取消，从没点到底）
      await t.goto('/stocktake');
      await t.tapInRow('/stocktake', row.code, '作废', '链接');
      const askCancel = await t.confirm();
      await askCancel.waitFor({ timeout: 20_000 });
      const cText = (await askCancel.innerText()).replace(/\s+/g, ' ');
      if (!cText.includes(row.code)) t.fail(`作废确认框没点出是哪张单：${cText.slice(0, 90)}`);
      if (!cText.includes('不会改动任何库存数据')) t.fail(`作废确认框没说清它不动库存（这句是用户敢不敢点的依据）：${cText.slice(0, 90)}`);
      await askCancel.getByRole('button', { name: /确\s*定\s*作\s*废/ }).click({ timeout: 15_000 });
      await until(async () => ((await t.api(`/stocktakes/${row.id}`))?.status === 'CANCELLED'));
      const cancelled = await t.api(`/stocktakes/${row.id}`);
      if (cancelled?.status !== 'CANCELLED') t.fail(`界面作废之后状态是 ${cancelled?.status}（应为 CANCELLED）`);
      return `${row.code}：取消不结束 → 粘贴 2 台点「登记」+ 回车直接登记 1 台 → 结束报差异（未盘到 ${wantMissing}）→ 盘亏开单取消不建单 → 界面作废收尾`;
    },
  },
  {
    page: '/locations',
    role: 'ADMIN',
    label: '仓库档案展开一行 → 停用某个库位：确认框必须点名那个库位，取消后它还得是启用状态',
    async run(t) {
      // 另一半 gap：`停用库位` 这个入口只有展开一行之后才存在（`按钮|展开行` 以前也没人点过）。
      // 页面上同时有 `停用仓库` 的确认框，**标题里的字样就是区分两者的唯一证据**，所以按它断言。
      await t.goto('/locations');
      // 标签页不是 button 也不是 a，得用 `.ant-tabs-tab`（`tap()` 按 kind 选 'a' 会一直等到超时）
      await t.tapTab('/locations', '仓库与库位档案');
      // 展开图标只能靠 aria-label 认（`展开行` 来自 antd 语言包）。走 `tapAria` 而不是裸 locator：
      // 这一下要进台账，否则覆盖率会假装"这个控件我们没见过"
      if ((await t.page.locator('button[aria-label="展开行"]').count()) === 0) {
        throw new Error('仓库表格里没有可展开的行（展开入口没了？）｜URL ' + t.page.url());
      }
      await t.tapAria('/locations', '展开行');
      await t.page.waitForTimeout(1200);
      const toggle = t.page.locator('.ant-table-expanded-row button', { hasText: '停用' }).first();
      if ((await toggle.count()) === 0) throw new Error('展开行里没有「停用」按钮（库位列表没渲染出来？）');
      await toggle.click({ timeout: 15_000 });
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const text = (await ask.innerText()).replace(/\s+/g, ' ');
      const m = /停用库位\s*(\S+?)？/.exec(text);
      if (!m) t.fail(`确认框点的不是库位（标题应是「停用库位 A-01-01？」）：${text.slice(0, 90)}`);
      if (!text.includes('停用后它会从库位分布和仓库下拉口径里隐藏')) t.fail(`确认框没讲清后果：${text.slice(0, 90)}`);
      await ask.getByRole('button', { name: /取\s*消/ }).click();
      await t.page.waitForTimeout(700);
      if (m) {
        const sc = await t.api('/stock/screen');
        const loc = (sc?.locations ?? []).find((l) => l.code === m[1]);
        if (!loc) t.fail(`确认框里的库位 ${m[1]} 在 /stock/screen 里找不到`);
        else if (loc.active === false) t.fail(`取消之后 ${m[1]} 已经是停用状态 —— 确认框点取消不该改数据`);
      }
      return m ? `${m[1]} 仍启用` : '确认框文案不对（见上）';
    },
  },
  {
    page: '/customers',
    role: 'ADMIN',
    label: '客户管理：建一个 → 改名保存 → 停用（每步都回接口核对）',
    async run(t) {
      // 这条补的是"深层流程"里最典型的一条：客户是出库、归还、对账都要引用的档案，
      // 而界面上**从来没有真点过「创建客户 / 保存」**（弹窗一律取消），
      // 于是"改了名没保存上""停用没落到接口"这类错只能靠接口回归发现，界面层是空的。
      const stamp = Date.now().toString(36).toUpperCase().slice(-5);
      const name1 = `走查客户${stamp}`;
      const name2 = `走查客户${stamp}改`;
      await t.goto('/customers');
      await t.tap('/customers', '新增客户');
      await t.fillField('/customers', '客户名称', name1);
      await t.tapModal('/customers', '创建客户');
      await t.page.waitForTimeout(1500);
      let found = (await t.api(`/partners?q=${encodeURIComponent(name1)}&pageSize=5`))?.items ?? [];
      if (!found.length) throw new Error(`界面上建了「${name1}」，接口里却查不到`);
      const id = found[0].id;
      if (!found[0].code) t.fail(`新建客户没有自动编码（界面那句"编码自动生成"是空的）`);

      // 改名并保存
      await t.tap('/customers', '编辑', '按钮');
      await t.fillField('/customers', '客户名称', name2);
      await t.tapModal('/customers', '保 存');
      await t.page.waitForTimeout(1500);
      found = (await t.api(`/partners?q=${encodeURIComponent(name2)}&pageSize=5`))?.items ?? [];
      if (!found.some((x) => x.id === id)) {
        t.fail(`界面点了「保存」，接口里改名后的客户查不到（原 id ${id}）：${found.map((x) => x.name).join('/')}`);
      }

      // 停用 → 确认框 → 接口必须 active=false；再启用回去；收尾留停用状态
      await t.tap('/customers', '停用', '按钮');
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const askText = (await ask.innerText()).replace(/\s+/g, ' ');
      if (!askText.includes('停用')) t.fail(`停用确认框没讲清后果：${askText.slice(0, 80)}`);
      await ask.getByRole('button', { name: /确\s*认\s*停\s*用/ }).click({ timeout: 15_000 });
      await t.page.waitForTimeout(1200);
      // 没有"按 id 取一个客户"的接口，所以回读走列表（`active=all` 才看得见已停用的）
      const look = async (nm) =>
        ((await t.api(`/partners?q=${encodeURIComponent(nm)}&active=all&pageSize=10`))?.items ?? []).find((x) => x.id === id) ?? null;
      const one = await look(name2);
      if (!one) t.fail(`停用后按名字「${name2}」在接口里查不到了`);
      else if (one.active !== false) t.fail(`界面停用后接口 active 仍是 ${one.active}`);

      // 停用之后默认列表（状态=启用中）里不该再有它。
      // **轮询而不是等固定 1.2 秒**：这一步等的是"失效重取"，机器忙时它会慢，
      // 固定短等待会把正确的行为报成缺陷（本项目在界面自检里已经吃过几次这种亏）。
      let gone = false;
      for (let i = 0; i < 20 && !gone; i += 1) {
        gone = !(await t.page.locator('body').innerText()).includes(name2);
        if (!gone) await t.page.waitForTimeout(500);
      }
      if (!gone) t.fail(`停用之后默认列表里一直能看到「${name2}」（列表没跟着失效重取，或停用没从列表隐藏）`);
      // 「启用」这一腿要先把状态筛到「已停用」才点得到（默认列表把已停用的隐藏掉，就是上面那句断言）。
      // 上一版在这里写的是"做不了"：`selectOption` 只会按下拉自己的文本找，而这个下拉的标签来自
      // Form.Item，于是永远定位不到（45 秒超时）。工装改成"先按 Form.Item 标签、再按自身文本"之后
      // 这一腿就走通了 —— 顺带把"筛到已停用 → 启用 → 回到默认列表"这条真实动线覆盖掉。
      await t.selectOption('/customers', '状态', '已停用');
      await t.tap('/customers', '查询');
      await t.page.waitForTimeout(1600);
      if (!(await t.page.locator('body').innerText()).includes(name2)) {
        t.fail(`把状态筛到「已停用」再查询，列表里反而看不到刚停用的「${name2}」（筛选口径和界面标签不一致）`);
      }
      await t.tapInRow('/customers', name2, '启用');
      const ask2 = await t.confirm();
      await ask2.waitFor({ timeout: 20_000 });
      const onText = (await ask2.innerText()).replace(/\s+/g, ' ');
      if (!onText.includes('重新启用客户')) t.fail(`启用确认框的标题没说是哪个客户：${onText.slice(0, 90)}`);
      if (!onText.includes('启用后它会重新出现在客户下拉里')) t.fail(`启用确认框没讲清后果：${onText.slice(0, 90)}`);
      await ask2.getByRole('button', { name: /确\s*认\s*启\s*用/ }).click({ timeout: 15_000 });
      await t.page.waitForTimeout(1600);
      const on = await look(name2);
      if (on?.active !== true) t.fail(`界面启用后接口 active 仍是 ${on?.active}`);
      return `${on?.code ?? id} 建 → 改名 → 停用（列表隐藏 + active=false）→ 筛「已停用」→ 启用（active=true）；客户没有删除接口，留启用态`;
    },
  },
  {
    page: '/screen',
    role: 'ADMIN',
    label: '每一页的「刷新」都必须真的重新打一次接口',
    async run(t) {
      // 为什么值得单开一条：14 个页面各有一颗「刷新」，全是 `onClick={() => refetch()}` 这种一行代码。
      // 一行代码被改掉（漏了参数、换成 invalidate 却不等、按钮 disabled 条件写反）不会让任何接口回归变红，
      // 用户看到的却是"点了没反应"。台账里这批键长期算"没人碰过"，就是因为它没人点。
      const flat = (v) => String(v ?? '').replace(/\s+/g, '');
      let mode = 'idle';
      let load = [];
      let after = [];
      const onReq = (r) => {
        if (r.method() !== 'GET' || !r.url().includes('/api/')) return;
        const p = new URL(r.url()).pathname;
        if (mode === 'load') load.push(p);
        else if (mode === 'after') after.push(p);
      };
      t.page.on('request', onReq);
      const done = [];
      const none = [];
      try {
        for (const n of readNav()) {
          load = [];
          mode = 'load';
          await t.goto(n.key);
          await t.page.waitForTimeout(700);
          mode = 'idle';
          const items = await t.observe(n.key);
          // 「刷新」在入库页是纯图标按钮（aria-label「刷新草稿列表」），在别处是带文字的按钮 ——
          // 按 `inventory()` 记下的结构标记分流，不按文案猜
          const ref = items.find((i) => i.kind === '按钮' && flat(i.label).startsWith('刷新') && !i.inPagination);
          if (!ref) {
            none.push(n.key);
            continue;
          }
          after = [];
          mode = 'after';
          if (ref.hasOwnText) await t.tap(n.key, '刷新');
          else await t.tapAria(n.key, ref.label);
          await t.page.waitForTimeout(1600);
          mode = 'idle';
          if (!after.length) {
            t.fail(`${n.key} 点「${ref.label}」之后 1.6 秒内一个接口都没发 —— 那颗按钮是死的（或被 loading 卡住了）`);
            continue;
          }
          if (!after.some((p) => load.includes(p))) {
            t.fail(
              `${n.key} 点「${ref.label}」发的是 ${[...new Set(after)].join(' ')}，`
              + `可这一页加载时打的是 ${[...new Set(load)].join(' ') || '（一个都没记到）'} —— 刷的不是这份数据`,
            );
            continue;
          }
          done.push(n.key);
        }
      } finally {
        t.page.off('request', onReq);
      }
      if (done.length < 8) {
        t.fail(`只有 ${done.length} 页验到「刷新」真在重新取数（少于 8 页 = 这一段等于没跑到东西）`
          + `｜没有刷新入口的页：${none.join(' ') || '无'}`);
      }
      return `${done.length} 页的「刷新」都真发了接口；没有该入口的：${none.join(' ') || '无'}`;
    },
  },
  {
    page: '/users',
    role: 'ADMIN',
    label: '每一页筛选区：选条件点「查询」必须把条件带进请求，点「重置」必须退回默认条件',
    async run(t) {
      const flat = (v) => String(v ?? '').replace(/\s+/g, '');
      const qsOf = (u) => {
        try {
          return Object.fromEntries(new URL(u).searchParams.entries());
        } catch {
          return {};
        }
      };
      const pathOf = (u) => {
        try {
          return new URL(u).pathname;
        } catch {
          return String(u);
        }
      };
      const pages = [];
      const skipped = [];
      // 监听器**只装一次**（原来每轮 `on` 一个闭包、`off` 传的却是另一个引用，摘不掉）
      let mode = 'idle';
      const load = [];
      let urls = [];
      const onReq = (r) => {
        if (r.method() !== 'GET' || !r.url().includes('/api/')) return;
        if (mode === 'load') load.push(r.url());
        else if (mode === 'watch') urls.push(r.url());
      };
      // 列表内容的"指纹"：行数 + 正文长度 + 开头一段。
      // **本地筛选的页面**（账号管理就是：接口一次取全、筛在浏览器里做）不会发第二个请求，
      // 那种情况下唯一诚实的证据是"列表真的变了" —— 拿"没发请求"判红就是把正确行为报成缺陷
      const tableSig = async () => {
        const tb = t.page.locator('tbody').first();
        const txt = (await tb.innerText().catch(() => '')).replace(/\s+/g, '');
        return `${await tb.locator('tr').count()}|${txt.length}|${txt.slice(0, 120)}`;
      };
      t.page.on('request', onReq);
      try {
        for (const n of readNav()) {
          load.length = 0;
          mode = 'load';
          await t.goto(n.key);
          await t.page.waitForTimeout(700);
          mode = 'idle';
          const rowsBase = await tableSig();
          const items = await t.observe(n.key);
          const qBtn = items.find((i) => i.kind === '按钮' && flat(i.label) === '查询');
          if (!qBtn) continue;
          // 分页器里的"每页 N 条"不是筛选条件，按结构排除（写 `!label.includes('条/页')` 是猜文案）
          const sels = items.filter((i) => i.kind === '下拉' && !i.inPagination && i.label !== '(无名)');
          if (!sels.length) {
            skipped.push(`${n.key}（有「查询」但没有可选的下拉）`);
            continue;
          }
          const tried = [];
          let hit = null;
          // 一页上往往有好几个"下拉"：`SpecAutoComplete`（型号 / CPU 那几格）要边打字才有候选项，
          // 它不是筛选下拉。读不到选项就换下一个候选，而不是把整页判红 ——
          // 判据失败的原因必须是"筛了等于没筛"，不是"我的通用定位法覆盖不到某种组件"
          for (const cand of sels.slice(0, 3)) {
            const opts = await t.selectOptions(n.key, cand.label).catch((e) => {
              tried.push(`「${cand.label}」${String(e.message).split('\n')[0].slice(0, 70)}`);
              return [];
            });
            if (!opts.length) continue;
            for (let i = 0; i < Math.min(3, opts.length) && !hit; i += 1) {
              urls = [];
              mode = 'watch';
              const want = await t.pickOptionNth(n.key, cand.label, i).catch((e) => {
                tried.push(`「${cand.label}」选「${opts[i]}」失败：${String(e.message).split('\n')[0].slice(0, 80)}`);
                return null;
              });
              if (want === null) {
                mode = 'idle';
                continue;
              }
              await t.tap(n.key, '查询');
              await t.page.waitForTimeout(1500);
              mode = 'idle';
              const now = urls[urls.length - 1];
              const rowsNow = await tableSig();
              // **没有新请求不等于按钮是死的**：选中的值正好等于当前条件时查询键没变，
              // react-query 那份数据还新鲜，它就不发了 —— 那是正确行为，不能报成缺陷。
              // 所以这里两种证据任一算数：**请求带上条件** 或 **列表内容变了**；
              // 候选下拉与选项全试完两样都没有，才是"筛了等于没筛"
              if (!now) {
                if (rowsNow !== rowsBase) {
                  hit = { kind: 'ui', want, cand: cand.label };
                  break;
                }
                tried.push(`「${cand.label}」选「${want}」既没发请求、列表也没变（该值可能就等于当前条件）`);
                continue;
              }
              const base = load.find((u) => pathOf(u) === pathOf(now));
              if (!base) {
                tried.push(`「${cand.label}」选「${want}」打到 ${pathOf(now)}，可这一页加载时没打过这个接口`);
                hit = { kind: 'newpath', key: '(换了接口)', want, now, baseQs: null, cand: cand.label };
                break;
              }
              const bk = Object.entries(qsOf(now)).find(([k, v]) => qsOf(base)[k] !== v);
              if (bk) hit = { kind: 'net', key: bk[0], want, want2: bk[1], now, base, baseQs: qsOf(base), cand: cand.label };
              else if (rowsNow !== rowsBase) hit = { kind: 'ui', want, cand: cand.label };
              else tried.push(`「${cand.label}」选「${want}」之后 ${pathOf(now)}?${new URL(now).search.slice(1)} 与加载时一模一样，列表也没变`);
            }
            if (hit) break;
          }
          if (!hit) {
            t.fail(`${n.key} 的筛选区试了 ${sels.slice(0, 3).map((x) => `「${x.label}」`).join('')}（共 ${tried.length} 次尝试）都没把条件带进请求：${tried.join('；')}`);
            skipped.push(n.key);
            continue;
          }
          if (hit.kind === 'newpath') {
            t.fail(`${n.key} 的筛选换了接口却没在加载时见过：${hit.now}（${tried.join('；')}）`);
            skipped.push(n.key);
            continue;
          }
          // 「重置」有两半证据：请求里的条件要回到默认，**界面上那个下拉也不能还显示刚选的值**。
          // 只查请求会漏掉"resetFields 清了表单但 state 没清"，只查界面会漏掉"state 清了但查询键没跟着变"。
          // 而"重置之后没有新请求"本身不是错 —— 条件退回默认值时查询键和加载时那个一样，
          // react-query 用的是还新鲜的那份缓存（实测 /loans /history 就是这样）
          const resetBtn = items.find((i) => i.kind === '按钮' && /重\s*置/.test(i.label));
          if (resetBtn) {
            urls = [];
            mode = 'watch';
            await t.tap(n.key, '重置');
            await t.page.waitForTimeout(1500);
            mode = 'idle';
            const back = urls[urls.length - 1];
            if (hit.kind === 'net' && back && qsOf(back)[hit.key] !== hit.baseQs[hit.key]) {
              t.fail(`${n.key} 选了「${hit.want}」（${hit.key}=${hit.want2}）再点「重置」，`
                + `请求里 ${hit.key} 还是 ${JSON.stringify(qsOf(back)[hit.key])}，应为默认 `
                + `${JSON.stringify(hit.baseQs[hit.key])}（重置没把条件清回去）`);
            }
            const shown = await t.selectValue(n.key, hit.cand).catch(() => '');
            if (shown.includes(flat(hit.want))) {
              t.fail(`${n.key} 点「重置」之后下拉「${hit.cand}」还显示着「${hit.want}」—— `
                + '界面留着条件、查的却是另一套（`setFieldsValue(INITIAL)` 只清它列出的那几个键，该用 `resetFields()`）');
            }
            if (hit.kind === 'ui') {
              const backSig = await tableSig();
              if (backSig !== rowsBase) t.fail(`${n.key} 点「重置」之后列表还是筛选后那一份（本地筛选没跟着重置清掉）`);
            }
          }
          pages.push(`${n.key}:${hit.kind === 'net' ? hit.key : '本地筛选'}`);
        }
      } finally {
        t.page.off('request', onReq);
      }
      if (pages.length < 3) {
        t.fail(`只有 ${pages.length} 页验到"筛选条件真的进了请求"（少于 3 页 = 这段等于没跑到东西）｜跳过：${skipped.join('、') || '无'}`);
      }
      return `${pages.length} 页的筛选都落到了请求参数上（${pages.join('、')}）；跳过：${skipped.join('、') || '无'}`;
    },
  },
  {
    page: '/users',
    role: 'ADMIN',
    label: '账号全周期：界面建一个 → 停用 → 启用 → 重置密码，每一步都用真登录验一遍进不进得来',
    async run(t) {
      // 这一条把台账里 /users 剩下的功能件一次收完（`保 存`、`停 用`、`继续重置`、行内启用、两个输入框），
      // 但它真正的价值是那句界面承诺：**"停用后该账号的全部登录会话立即下线"、
      // "重置后旧密码立即作废"**。这两句话以前只写在界面上，没有任何一支自检真拿那个账号登录过一次。
      const stamp = Date.now().toString(36).toUpperCase().slice(-5);
      const uname = `walk_u_${stamp.toLowerCase()}`;
      const pwd1 = 'walk-first-12345';
      const pwd2 = 'walk-after-12345';
      const canLogin = async (pw) => (await t.rawFetch('POST', '/api/auth/login', { username: uname, password: pw })).status === 200;

      await t.goto('/users');
      await t.tap('/users', '新增用户');
      await t.fillField('/users', '用户名', uname);
      await t.fillField('/users', '初始密码', pwd1);
      await t.fillField('/users', '姓名', `走查账号${stamp}`);
      await t.tapModal('/users', '保存');
      // 以下每一处都是"点完 → 等结果"，一律**轮询**而不是固定 sleep：
      // 整批自检时机器忙、写要排队，固定等待会把正确行为报成缺陷（11-30 在 test:browser 里红过）
      if (!(await until(async () => (await t.page.locator('body').innerText()).includes(uname)))) {
        t.fail(`界面建了账号「${uname}」，列表里却看不到它（建完没失效重取，用户会以为没建成再点一次）`);
      }
      // `GET /api/users` 返回的是**裸数组**，不是 `{ items: [...] }`。写成 `?.items` 会得到
      // `undefined`，于是"停用没落到接口"被报成 `active 还是 undefined` —— 取不到数据要先分清
      // "接口本来就没这个字段"和"业务上真的没有"，否则报出来的是假缺陷
      const userRow = async () => (((await t.api('/users')) ?? []).find((u) => u.username === uname) ?? null);
      if (!(await until(async () => !!(await userRow())))) throw new Error(`接口里查不到刚建的账号 ${uname}（界面上却说建好了）`);
      const made = await userRow();
      if (!made.active) t.fail(`新建账号默认就是停用状态（${uname}），那初始密码根本登不进`);
      if (!(await until(async () => (await canLogin(pwd1))))) {
        t.fail(`新建账号用初始密码登不进去 —— 界面那句"已保存"是空的`);
      }

      // 停用：确认框要真的说清"会话下线"，且停用之后登录必须被拒
      await t.tapInRow('/users', uname, '停用');
      const askOff = await t.confirm();
      await askOff.waitFor({ timeout: 20_000 });
      const offText = (await askOff.innerText()).replace(/\s+/g, ' ');
      if (!offText.includes(uname)) t.fail(`停用确认框没点出是哪个账号：${offText.slice(0, 90)}`);
      if (!offText.includes('全部会话立即下线')) t.fail(`停用确认框没讲清后果（会话会掉线这件事必须说）：${offText.slice(0, 90)}`);
      await askOff.getByRole('button', { name: /停\s*用/ }).click({ timeout: 15_000 });
      if (!(await until(async () => (await userRow())?.active === false))) {
        t.fail(`界面停用之后接口里这条记录一直是 ${JSON.stringify(await userRow()).slice(0, 70)}（active 应为 false）`);
      }
      if (await canLogin(pwd1)) t.fail(`界面上停用了「${uname}」，它却还能登录 —— 那句"无法登录系统"是假的`);

      // 等那一行的按钮**换成人家该有的那个**再点：`toggleActive` 成功之后是 invalidate → 重取 → 重渲染，
      // **接口写完 ≠ 界面改完**。上一版只等接口就往下走，整批跑时就报
      // `/users 台账里没有按钮「启用」`（又是一条在负载下假红的判据）
      const rowButton = (name) => t.page.locator('tbody tr').filter({ hasText: uname })
        .locator('button', { hasText: name }).first();
      await rowButton('启 用').or(rowButton('启用')).waitFor({ timeout: 15_000 });
      // 启用回去（这一腿以前从没走过：`启用` 只在筛掉已停用时才点得到，见 customers 那条的注释）
      await t.tapInRow('/users', uname, '启用');
      if (!(await until(async () => (await userRow())?.active === true))) {
        t.fail(`界面点了「启用」，接口里 active 仍是 ${JSON.stringify((await userRow())?.active)}`);
      }
      if (!(await until(async () => (await canLogin(pwd1))))) t.fail(`启用之后「${uname}」还是登不进来`);

      // 重置密码：确认框（继续重置）→ 新密码弹窗 → 旧密码必须立刻失效
      await t.tapInRow('/users', uname, '重置密码');
      const askPwd = await t.confirm();
      await askPwd.waitFor({ timeout: 20_000 });
      const pwdText = (await askPwd.innerText()).replace(/\s+/g, ' ');
      if (!pwdText.includes('旧密码立即作废')) t.fail(`重置密码的确认框没讲清后果：${pwdText.slice(0, 90)}`);
      await askPwd.getByRole('button', { name: /继\s*续\s*重\s*置/ }).click({ timeout: 15_000 });
      await t.page.waitForTimeout(900); // 等的是弹窗挂载这一次 DOM 渲染，不是写结果
      await t.fillField('/users', '新密码', pwd2);
      await t.tapModal('/users', '重置密码');
      // 先等新密码能用（一次成功登录会把该 IP 的失败计数清掉，不会误踩防爆破那条闸），
      // 再确认旧密码已被作废 —— 顺序反了会在轮询里堆出多次失败登录
      if (!(await until(async () => (await canLogin(pwd2))))) {
        t.fail(`重置之后新密码登不进去（弹窗点「重置密码」没落到接口？）`);
      }
      if (await canLogin(pwd1)) t.fail(`重置之后旧密码还能登录 —— 界面那句"旧密码立即作废"是假的`);

      // 收尾：账号留在停用状态（没有删除账号的接口），并顺手验一次"停用真的挡住登录"这条最终态
      await rowButton('停 用').or(rowButton('停用')).waitFor({ timeout: 15_000 });
      await t.tapInRow('/users', uname, '停用');
      const askEnd = await t.confirm();
      await askEnd.waitFor({ timeout: 20_000 });
      await askEnd.getByRole('button', { name: /停\s*用/ }).click({ timeout: 15_000 });
      if (!(await until(async () => (await userRow())?.active === false))) t.fail(`收尾停用没落到接口：${uname}`);
      if (await canLogin(pwd2)) t.fail(`收尾停用没生效：${uname} 还能用新密码登录`);
      return `${uname} 建 → 停用挡住登录 → 启用放行 → 旧密码作废 / 新密码可用 → 收尾停用（无删除接口）`;
    },
  },
  {
    page: '/settings',
    role: 'ADMIN',
    label: '备份文件：界面下一份 → 下载它 → 只删自己刚下的这一份',
    async run(t) {
      // 台账里 `按钮|下载`、`按钮|删除` 长期"谁都没碰过"：删除那颗在禁点名单里（`WALK_ASK`），
      // 因为它一刀砍的是服务器上的备份文件。这里改成**只删这一条流程自己刚建的那一份** ——
      // 危险动作的对象由本流程创建，就不会碰到别人的数据，即使在真实例上跑也是安全的。
      const norm = (v) => String(v ?? '').replace(/\s+/g, '');
      await t.goto('/settings');
      const before = ((await t.api('/system/backups'))?.files ?? []).map((f) => f.name);
      await t.tap('/settings', '立即备份');
      // 备份是真写盘，慢机器上一两秒；轮询到"多出一份新文件"为止（固定等待会把正确行为报成缺陷）
      let fresh = null;
      for (let i = 0; i < 20 && !fresh; i += 1) {
        await t.page.waitForTimeout(1000);
        const now = (await t.api('/system/backups'))?.files ?? [];
        fresh = now.find((f) => !before.includes(f.name)) ?? null;
      }
      if (!fresh) throw new Error(`点了「立即备份」之后一直没出现新的备份文件（旧名单 ${before.length} 份）`);

      // 下载：等的是浏览器真的收到一个文件，而不是界面那句"已开始下载"的提示
      const dlPromise = t.page.waitForEvent('download', { timeout: 30_000 });
      await t.tapInRow('/settings', fresh.name, '下载');
      const dl = await dlPromise;
      const got = dl.suggestedFilename();
      if (norm(got) !== norm(fresh.name)) {
        t.fail(`下载到的文件名是「${got}」，不是列表里那一行标的「${fresh.name}」（下载接错了文件？）`);
      }
      const p = await dl.path();
      const bytes = p ? fs.statSync(p).size : -1;
      if (bytes !== fresh.size) {
        t.fail(`下载下来的文件是 ${bytes} 字节，接口却说备份「${fresh.name}」有 ${fresh.size} 字节（内容对不上）`);
      }

      // 删除：确认框必须点出是哪个文件、说清是永久删除，点完接口里那份真的没了
      await t.tapInRow('/settings', fresh.name, '删除');
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const text = (await ask.innerText()).replace(/\s+/g, ' ');
      if (!text.includes(fresh.name)) t.fail(`删除备份的确认框没点出文件名：${text.slice(0, 90)}`);
      if (!text.includes('永久删除')) t.fail(`确认框没讲清这是不可恢复的：${text.slice(0, 90)}`);
      await ask.getByRole('button', { name: /确\s*认\s*删\s*除/ }).click({ timeout: 15_000 });
      let gone = false;
      for (let i = 0; i < 15 && !gone; i += 1) {
        await t.page.waitForTimeout(800);
        const now = (await t.api('/system/backups'))?.files ?? [];
        gone = !now.some((f) => f.name === fresh.name);
      }
      if (!gone) t.fail(`界面上删了「${fresh.name}」，接口列表里它还在`);
      const back = (await t.api('/system/backups'))?.files ?? [];
      if (back.length !== before.length) {
        t.fail(`删掉自己那份之后备份数应是 ${before.length}，实际 ${back.length}（多删了别人的文件？）`);
      }
      return `${fresh.name}（${fresh.size} 字节）下载后字节数一致 → 删除后列表回到 ${before.length} 份`;
    },
  },
  {
    page: '/locations',
    role: 'WAREHOUSE',
    label: '库位全周期：新建库位 → 从有货的库里挑两台移进去 → 移回去 → 删掉这个库位',
    async run(t) {
      // 这一条一次收完四个"界面看得见、没人点过"的入口：新建库位表单的**提交**、
      // 明细表的行勾选、`移动 N 台` 那个批量移位弹窗、以及删除库位的确认框。
      // 移位是仓管最高频的动作之一，而以前只有"取消"被点过（弹窗枚举一律取消）。
      // 编码与名字**必须是定长的固定值**，理由不在业务在台账：
      // 库位格子的标签是 `库位 {code} {name}，{qty} 台`，而 `inventory()` 把标签截到 26 字符。
      // 名字一长，截断点就落在"台"字前面，`normKey()` 那条"数字 + 量词 → N"的规则抓不到，
      // 于是同一个格子在"0 台"和"2 台"时是**两个键**——随机后缀更是每跑一次就多一条基线里
      // 永远对不上的键（2026-11-30 实测：`可点格子|库位 Z-UL-GEO 走查临时库位ULGEO，0`）。
      const code = 'Z-WALK-1';
      const name = '走查位';
      await t.goto('/locations');
      const sc0 = await t.api('/stock/screen');
      const wh0 = (sc0?.warehouses ?? []).find((w) => w.active !== false) ?? (sc0?.warehouses ?? [])[0];
      if (!wh0) throw new Error('临时实例里没有仓库，这一条走不下去');

      // 1) 建一个新库位（容量"无限制"，免得被限容守卫拦住 —— 那是另一条流程在验的）
      // 按钮文案是「新增库位」（不是「新建库位」—— 和「新建盘点」差一个字，写错就是一直等不到）
      await t.tap('/locations', '新增库位');
      await t.fillField('/locations', '库位编码', code);
      await t.fillField('/locations', '库位名称', name);
      await t.tapModal('/locations', '创建');
      await until(async () => (await t.page.locator('body').innerText()).includes(code));
      if (!(await t.page.locator('body').innerText()).includes(code)) {
        t.fail(`建了库位「${code}」，界面上却看不到它（新建完没失效重取？）`);
      }
      const sc1 = await t.api('/stock/screen');
      const created = (sc1?.locations ?? []).find((l) => l.code === code);
      if (!created) throw new Error(`界面上建了库位「${code}」，接口 /stock/screen 里却没有`);

      // 2) 挑一个有两台以上机器的库位，勾两台移过去
      const src = (sc1?.locations ?? []).find((l) => l.warehouseId === wh0.id && (l.qty ?? 0) >= 2 && l.code !== code);
      if (!src) throw new Error(`仓库 ${wh0.name} 里没有"至少两台机器"的库位，批量移位这条没法测`);
      await t.tapCell('/locations', src.code);
      await t.page.waitForTimeout(1200);
      const rows = (await t.api(`/stock/serials?locationId=${src.id}&pageSize=5`))?.items ?? [];
      const picked = rows.slice(0, 2);
      if (picked.length < 2) throw new Error(`库位 ${src.code} 的明细里只取到 ${picked.length} 台，没法测批量移位`);
      await t.checkRow('/locations', 0);
      await t.checkRow('/locations', 1);
      await t.tap('/locations', `移动 ${picked.length} 台`);
      await t.page.waitForTimeout(900);
      await t.selectOption('/locations', '选择目标库位', code);
      await t.tapModal('/locations', '确定移动');
      await until(async () => ((((await t.api(`/stock/serials?sn=${picked[0].sn}`))?.items?.[0])?.location?.code === code)));
      const moved = await t.api(`/stock/serials?sn=${picked[0].sn}`);
      const movedRow = (moved?.items ?? [])[0];
      if (!movedRow) throw new Error(`移位之后接口里查不到 ${picked[0].sn}`);
      if (movedRow.location?.code !== code) {
        t.fail(`界面上把两台移进「${code}」，接口里 ${picked[0].sn} 却在 ${movedRow.location?.code ?? '未归位'}`);
      }
      const nowAt = ((await t.api('/stock/screen'))?.locations ?? []).find((l) => l.id === created.id)?.qty ?? -1;
      if (nowAt !== picked.length) t.fail(`新库位显示 ${nowAt} 台，按流程应该正好是 ${picked.length} 台`);

      // 3) 收尾：机器用接口移回原库位（移回的界面路径与上面同一段代码，不重复走），
      // 再用界面的「删除」把这个空库位删掉 —— 删除按钮在有机器时是 disabled 的，
      // 所以这一步同时也验了"空位才允许删"
      await t.apiPost('/stock/move-location', { serialIds: picked.map((r) => r.id), locationId: src.id });
      // 「删除」那颗在 `active.qty > 0` 时是 disabled 的，而 `qty` 来自 `/stock/screen` 的缓存
      // （`refetchInterval: 30_000`）—— 接口移回去之后界面那份还是"2 台"，直接点会等到超时，
      // 症状长得像"删除按钮坏了"。所以先点一次「刷新」把这一页的数据重新取回来
      await t.tap('/locations', '刷新');
      await t.page.waitForTimeout(1800);
      await t.tapCell('/locations', code);
      await t.page.waitForTimeout(1000);
      await t.tap('/locations', '删除');
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const text = (await ask.innerText()).replace(/\s+/g, ' ');
      if (!text.includes(code)) t.fail(`删除库位的确认框没点出是哪个库位：${text.slice(0, 90)}`);
      if (!text.includes('库位上还有机器时不允许删除')) t.fail(`确认框没讲清删除的前提：${text.slice(0, 90)}`);
      await ask.getByRole('button', { name: /确\s*定\s*删\s*除/ }).click({ timeout: 15_000 });
      await t.page.waitForTimeout(1800);
      const sc2 = await t.api('/stock/screen');
      if ((sc2?.locations ?? []).some((l) => l.id === created.id)) t.fail(`界面删了「${code}」，接口里它还在`);
      const back = (await t.api(`/stock/serials?sn=${picked[0].sn}`))?.items?.[0];
      if (back?.location?.code !== src.code) t.fail(`收尾没把 ${picked[0].sn} 移回 ${src.code}（现在在 ${back?.location?.code}）`);
      return `${code} 建 → 收 ${picked.length} 台 → 删；两台已移回 ${src.code}`;
    },
  },
  {
    page: '/machine',
    role: 'WAREHOUSE',
    label: '补打标签：扫两个号 + 一个不存在的号 → 打印按钮只算查得到的那两张，且打印队列真的动起来',
    async run(t) {
      // `按钮|打印 N 张` 从来没被点过（弹窗枚举一律取消）。这里真点，并且**不看提示看证据**：
      // 打印引擎（`LabelPrintProvider`）是把标签渲染进 `#print-root` 再调 `window.print()`，
      // 自检里 `window.print` 是个会记数的替身（见 `lib/walk.mjs` 的 addInitScript），
      // 于是"点了打印却什么都没驱动"这种错能被抓出来，而不是只看到一句"正在打印"。
      const rows = (await t.api('/stock/serials?status=IN_STOCK&pageSize=2'))?.items ?? [];
      if (rows.length < 2) throw new Error('在库机器不足两台，补打标签这条没法测');
      const bogus = `WALKNOTEXIST${Date.now().toString(36).toUpperCase()}`;
      await t.goto('/machine');
      await t.tapAria('/machine', '补打标签');
      await t.fill('/machine', '逐台扫码，或粘贴多个序列号', `${rows[0].sn},${rows[1].sn},${bogus}`);
      await t.page.waitForTimeout(1800);
      const modal = t.page.locator('.ant-modal-wrap').filter({ hasText: '补打标签' }).last();
      const text = (await modal.innerText()).replace(/\s+/g, ' ');
      if (!/已识别\s*3\s*个号/.test(text)) t.fail(`贴了 3 个号，弹窗里的"已识别"不是 3：${text.slice(0, 120)}`);
      if (!text.includes(bogus)) t.fail(`系统里查不到的那个号「${bogus}」没被单独列出来（用户不知道是哪个号打不了）`);
      if (!/1\s*个号系统里查不到/.test(text)) t.fail(`"查不到不打印"那句提醒的台数不对：${text.slice(0, 120)}`);
      const before = await t.page.evaluate(() => (window.__prints ?? []).length);
      await t.tapModal('/machine', `打印 ${rows.length} 张`);
      // 打印引擎是"一张打完再打下一张"（每张 250ms），等它把两张都走完
      await t.page.waitForTimeout(2500);
      // `window.print` 的替身会记下"被打印那一刻打印区里是什么"（见 `lib/walk.mjs`）——
      // 光数次数只能证明"驱动了打印"，证明不了"打的是这两台机器的标签"
      const snaps = await t.page.evaluate(() => window.__prints ?? []);
      const prints = snaps.length;
      if (prints - before < rows.length) {
        t.fail(`点「打印 ${rows.length} 张」只驱动了 ${prints - before} 次打印 —— 队列没真的动起来（提示却会说"正在打印"）`);
      }
      const sheet = snaps.slice(before).join(' / ');
      for (const r of rows) {
        if (!sheet.includes(r.sn)) t.fail(`打印的那几张标签里没有 ${r.sn} 的序列号（打的是别的内容？）：${sheet.slice(0, 120)}`);
      }
      if (sheet.includes(bogus)) t.fail(`系统里查不到的那个号也一起打了（界面明明说"查不到的不打印"）`);
      const toast = await t.toastText();
      if (!toast.includes(`正在打印 ${rows.length} 张`)) t.fail(`打印之后没给出张数提示：${toast.slice(0, 80) || '一条提示都没有'}`);
      return `已识别 3 / 查不到 1 → 真打 ${prints - before} 次`;
    },
  },
  {
    page: '/screen',
    role: 'WAREHOUSE',
    label: '大屏侧栏的「查看全部」「全部记录」必须真的把人带到那一页（它们是没有 href 的 a）',
    async run(t) {
      // `Typography.Link` 渲染成**没有 href 的 `<a>`**：`getByRole('button')` 数不到它，
      // 右键"在新标签打开"也做不到 —— 但更要紧的是"点了到底去不去得了"这一条，以前没人验过。
      await t.goto('/screen');
      await t.tap('/screen', '查看全部', '链接');
      await t.page.waitForTimeout(1200);
      if (!t.page.url().endsWith('/models')) t.fail(`点「查看全部」之后停在 ${t.page.url()}，应去机型统计 /models`);
      const models = await t.api('/stock/model-stats?pageSize=5');
      if (!models) throw new Error('/stock/model-stats 没返回数据（机型统计页现在是空的？）');
      await t.goto('/screen');
      await t.tap('/screen', '全部记录', '链接');
      await t.page.waitForTimeout(1200);
      if (!t.page.url().endsWith('/history')) t.fail(`点「全部记录」之后停在 ${t.page.url()}，应去出入库记录 /history`);
      if (!(await t.page.locator('body').innerText()).includes('出入库')) {
        t.fail('跳到 /history 之后页面上连"出入库"都没有（导航过去了但页面没渲染？）');
      }
      return '查看全部 → /models；全部记录 → /history';
    },
  },
  {
    page: '/inbound',
    role: 'WAREHOUSE',
    label: '仓管办一台客户退货入库：选一台已售出的机器入回我指定那一格，再撤销这张退货单',
    async run(t) {
      // 退货入库是仓管写得最勤的入库形态（销售的「出库」那条已经有了，反过来这一条以前
      // 只有弹窗枚举点开过、一律取消）。它一次动三处：SN 状态、库位归属、库存余额与流水。
      const sold = (await t.api('/stock/serials?status=SOLD&pageSize=1'))?.items?.[0];
      if (!sold) throw new Error('演示库里没有「已售出」的机器，退货入库这条没法测');
      const sc = await t.api('/stock/screen');
      const whId = (sc?.locations ?? []).find((l) => l.code === sold.location?.code)?.warehouseId
        ?? (sc?.warehouses ?? [])[0]?.id;
      const wh = (sc?.warehouses ?? []).find((w) => w.id === whId) ?? (sc?.warehouses ?? [])[0];
      if (!wh) throw new Error('临时实例里没有仓库，退货入库这条走不下去');
      // 挑一格"放得下"的：限容货架满了会被容量守卫拦下（那是另一条流程在验的，不是这里的错）
      const target = (sc?.locations ?? []).find((l) => l.warehouseId === wh.id
        && l.code !== sold.location?.code && (l.capacity == null || (l.qty ?? 0) < l.capacity));
      if (!target) throw new Error(`仓库 ${wh.name} 里没有"还有位置"的库位，退货入库这条没法测`);

      await t.goto('/inbound');
      await t.tap('/inbound', '客户退货入库');
      await t.fillField('/inbound', '序列号', sold.sn);
      await t.selectOption('/inbound', '退回哪个仓库', wh.name);
      await t.page.waitForTimeout(800);
      await t.selectOption('/inbound', '放到哪个库位', target.code);
      await t.tapModal('/inbound', '确认退货入库');
      await until(async () => ((((await t.api(`/stock/serials?sn=${sold.sn}`))?.items?.[0])?.status === 'IN_STOCK')));

      const back = (await t.api(`/stock/serials?sn=${sold.sn}`))?.items?.[0];
      if (back?.status !== 'IN_STOCK') {
        t.fail(`界面上退货入库成功，接口里 ${sold.sn} 却是 ${back?.status}（应为在库）`);
      }
      if (back?.location?.code !== target.code) {
        t.fail(`退货入库没落在我选的那一格：期望 ${target.code}，接口给的是 ${back?.location?.code ?? '未归位'}`);
      }
      // 单据侧：退货入库直接生成已确认单（只有 CONFIRMED 才动库存），且合计就是一台
      const last = (await t.api('/inbound?pageSize=1'))?.items?.[0];
      if (!last) throw new Error('退货入库之后 /inbound 列表第一页是空的（单子没建出来？）');
      if (last.status !== 'CONFIRMED') t.fail(`退货入库单状态是 ${last.status}，应当直接 CONFIRMED（只有已确认才动库存）`);
      if (last.totalQty !== 1) t.fail(`退货入库一台，单据合计却是 ${last.totalQty} 台`);
      // 对账：这一入必须让"余额 == 在库 SN 数 / 流水重算"仍然成立（底线 2 与哨兵 G）。
      // 界面提示与接口状态都对、账却歪了，是这套系统最难被看见的一类错
      const v1 = await t.api('/stock/verify');
      if (!v1?.ok) {
        t.fail(`退货入库之后账实对不上（核了 ${v1?.checked} 条余额）：${JSON.stringify(v1?.issues ?? []).slice(0, 170)}`);
      }

      // 收尾：撤销这张退货单，机器必须回到「已售出」，不能留在库里占一格
      const cancelled = await t.apiPost(`/inbound/${last.id}/cancel`, {});
      if (!(cancelled?.status === 'CANCELLED' || cancelled?.ok)) {
        t.fail(`撤销退货单没成功：${JSON.stringify(cancelled).slice(0, 90)}`);
      }
      await until(async () => (((await t.api(`/stock/serials?sn=${sold.sn}`))?.items?.[0])?.status === 'SOLD'));
      const undone = (await t.api(`/stock/serials?sn=${sold.sn}`))?.items?.[0];
      if (undone?.status !== 'SOLD') {
        t.fail(`撤销退货之后 ${sold.sn} 的状态是 ${undone?.status}（应回到已售出）—— 撤销没把库存冲回去`);
      }
      const v2 = await t.api('/stock/verify');
      if (!v2?.ok) {
        t.fail(`撤销退货之后账实对不上：${JSON.stringify(v2?.issues ?? []).slice(0, 170)}`);
      }
      const still = (sc?.locations ?? []).find((l) => l.id === target.id);
      const afterQty = ((await t.api('/stock/screen'))?.locations ?? []).find((l) => l.id === target.id)?.qty ?? -1;
      if (still && afterQty !== (still.qty ?? 0)) {
        t.fail(`撤销之后 ${target.code} 的台数是 ${afterQty}，开局是 ${still.qty}（一入一出没对冲干净）`);
      }
      return `${sold.sn} 已售出 → 入回 ${target.code}（单 ${last.orderNo} 已确认）→ 撤销 → 回 ${undone?.status}`;
    },
  },
  {
    page: '/locations',
    role: 'WAREHOUSE',
    label: '仓管「按序列号移位」：扫一台在库的机器移到另一格，台数与落点都要跟着变，再移回原格',
    async run(t) {
      // 这个弹窗以前只被"推开看一眼"过（`DIALOGS:/locations:按序列号移位`），
      // 而它是仓管整理货架最常用的入口：贴一串号 → 选目标格 → 一次移完。
      // 移位不改库存数量，只改归属，所以断言落点是"台账与在库 SN 对得上"那一类。
      const row = await pickInStock(t);
      if (!row.location?.code) throw new Error(`${row.sn} 没有归属库位（未归位），移位这条没法测`);
      const sc = await t.api('/stock/screen');
      // `/stock/serials` 的 `location` 里**没有 warehouseId**（只有 id/code/name），
      // 所以仓库要拿库位 id 回 `/stock/screen` 查 —— 直接读 `row.location.warehouseId`
      // 会得到 undefined，筛出来的"可用库位"永远是空，症状长得像"这个仓库只有一个库位"
      const homeLoc = (sc?.locations ?? []).find((l) => l.id === row.location.id)
        ?? (sc?.locations ?? []).find((l) => l.code === row.location.code);
      if (!homeLoc) throw new Error(`接口说 ${row.sn} 在 ${row.location.code}，但 /stock/screen 里没有这个库位`);
      const target = (sc?.locations ?? []).find((l) => l.warehouseId === homeLoc.warehouseId
        && l.id !== homeLoc.id && (l.capacity == null || (l.qty ?? 0) < l.capacity));
      if (!target) throw new Error(`${homeLoc.code} 所在仓库没有别的可用库位，移位这条没法测`);
      const fromQty = homeLoc.qty ?? -1;

      await t.goto('/locations');
      await t.tap('/locations', '按序列号移位');
      await t.fill('/locations', '逐台扫码，或粘贴多个序列号', row.sn);
      await t.page.waitForTimeout(900);
      const modalText = (await t.page.locator('.ant-modal-wrap').filter({ hasText: '按序列号移位' }).last().innerText()).replace(/\s+/g, ' ');
      if (!modalText.includes(row.sn)) t.fail(`贴了 ${row.sn}，弹窗里却没回显这台机器：${modalText.slice(0, 100)}`);
      await t.selectOption('/locations', '选择目标库位', target.code);
      await t.tapModal('/locations', '移动 1 台');
      await until(async () => ((((await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0])?.location?.code === target.code)));

      const moved = (await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0];
      if (moved?.location?.code !== target.code) {
        t.fail(`界面上移完了，接口里 ${row.sn} 却在 ${moved?.location?.code ?? '未归位'}（应为 ${target.code}）`);
      }
      if (moved?.status !== 'IN_STOCK') t.fail(`移位不该改状态，接口却给 ${moved?.status}`);
      const sc2 = await t.api('/stock/screen');
      const tAfter = (sc2?.locations ?? []).find((l) => l.id === target.id)?.qty ?? -1;
      const fAfter = (sc2?.locations ?? []).find((l) => l.id === homeLoc.id)?.qty ?? -1;
      if (tAfter !== (target.qty ?? 0) + 1) {
        t.fail(`移进来一台之后目标库位 ${target.code} 是 ${tAfter} 台（开局 ${target.qty}）—— 台数没跟着归属变`);
      }
      if (fAfter !== fromQty - 1) {
        t.fail(`移走一台之后原库位 ${homeLoc.code} 还是 ${fAfter} 台（开局 ${fromQty}）—— 热力块台数没跟着归属变`);
      }
      // 收尾：移回原格（走接口，同一段服务代码，不再开一次弹窗）
      await t.apiPost('/stock/move-location', { serialIds: [row.id], locationId: homeLoc.id });
      await until(async () => (((await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0])?.location?.code === homeLoc.code));
      const home = (await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0];
      if (home?.location?.code !== homeLoc.code) {
        t.fail(`收尾没把 ${row.sn} 移回 ${homeLoc.code}（现在在 ${home?.location?.code ?? '未归位'}）`);
      }
      return `${row.sn}：${homeLoc.code} → ${target.code} → 移回（原格 ${fromQty} → ${fAfter} → 回位）`;
    },
  },
  {
    page: '/inbound',
    role: 'WAREHOUSE',
    label: '入库页草稿那一行的「作废」真点到底：建一张草稿再作废，单据要变已作废并从草稿卡消失',
    async run(t) {
      // `ui-check` 的 `inbound-drafts` 只做到"点开确认框 → 看清文案 → 点**取消** → 仍是 DRAFT"，
      // 真点到底那一半没人走过；台账里这颗 `作废` 也一直算"没人碰过"。
      // 草稿用接口建：演示库里那 2 张草稿是给人看状态用的，不能拿去消耗掉。
      const sc = await t.api('/stock/screen');
      const wh = (sc?.warehouses ?? [])[0];
      const loc = (sc?.locations ?? []).find((l) => l.warehouseId === wh?.id);
      const prod = (await t.api('/products?pageSize=1'))?.items?.[0];
      if (!wh || !loc || !prod) throw new Error('演示数据不够（仓库 / 库位 / 型号），建不出草稿');
      const stamp = Date.now().toString(36).toUpperCase().slice(-5);
      const made = await t.apiPost('/inbound', {
        type: 'PURCHASE',
        warehouseId: wh.id,
        locationId: loc.id,
        lines: [{ productId: prod.id, qty: 1, unitCostCents: 100000, snList: [`WALKD${stamp}A`] }],
      });
      if (made?.status !== 'DRAFT') throw new Error(`建草稿失败：${JSON.stringify(made).slice(0, 120)}`);

      await t.goto('/inbound');
      // 那一列是 `Typography.Link`（没有 href 的 `<a>`），按 `链接` 找才点得到
      await t.tapInRow('/inbound', made.orderNo, '作废', '链接');
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const text = (await ask.innerText()).replace(/\s+/g, ' ');
      if (!text.includes(made.orderNo)) t.fail(`作废确认框没点出是哪张单：${text.slice(0, 100)}`);
      if (!text.includes('作废后不能恢复')) t.fail(`确认框没讲清后果（这是一刀不可撤销的操作）：${text.slice(0, 100)}`);
      await ask.getByRole('button', { name: /确\s*认\s*作\s*废/ }).click({ timeout: 15_000 });
      await t.page.waitForTimeout(2000);
      const after = await t.api(`/inbound/${made.id}`);
      if (after?.status !== 'CANCELLED') t.fail(`界面作废之后接口状态是 ${after?.status}（应为已作废）`);
      // 已作废的单不能还留在"待确认入库单"那张卡里 —— 留着用户会以为还能确认入库
      let gone = false;
      for (let i = 0; i < 12 && !gone; i += 1) {
        gone = !(await t.page.locator('body').innerText()).includes(made.orderNo);
        if (!gone) await t.page.waitForTimeout(500);
      }
      if (!gone) t.fail(`作废之后界面上还看得到 ${made.orderNo}（草稿卡没跟着失效重取）`);
      const stillDraft = ((await t.api('/inbound?status=DRAFT&pageSize=50'))?.items ?? [])
        .some((o) => o.id === made.id);
      if (stillDraft) t.fail(`接口按"草稿"筛还能查到 ${made.orderNo}（状态没落到库）`);
      return `${made.orderNo} 建草稿 → 界面作废 → ${after?.status}（草稿卡不再显示它）`;
    },
  },
  {
    page: '/loans',
    role: 'WAREHOUSE',
    label: '待还清单的导出真下载：Excel 走主按钮、CSV 走下拉那一项，文件名/字节数/内容与接口口径都要对得上',
    async run(t) {
      // 这颗以前只被断言过"按钮在不在、菜单文案一不一致"（`ui-check` 的 models / loans 两段），
      // **文件到底下没下来、导的是不是这批数据，没人验过**。
      const list = await t.api('/loans?pageSize=5');
      const rows = list?.items ?? [];
      if (!rows.length) throw new Error('待还清单是空的，导出这条没法验内容');
      const total = list?.total ?? 0;
      await t.goto('/loans');
      const norm = (v) => String(v ?? '').replace(/\s+/g, '');
      const take = async (open) => {
        const dp = t.page.waitForEvent('download', { timeout: 30_000 });
        await open();
        const dl = await dp;
        const p = await dl.path();
        return { name: dl.suggestedFilename(), bytes: p ? fs.statSync(p).size : -1, p };
      };

      const xls = await take(() => t.tap('/loans', '导出 Excel'));
      if (!/^待还清单_.*\.xlsx$/.test(xls.name)) t.fail(`Excel 导出的文件名是「${xls.name}」（应是 待还清单_<时间>.xlsx）`);
      if (xls.bytes <= 0) t.fail(`导出的 xlsx 是 ${xls.bytes} 字节（空文件？）`);
      // xlsx 是个 zip：头两字节必须是 PK。这一问能把"接口回了个 JSON 错误体、浏览器照样下载"抓出来
      const head = Buffer.alloc(2);
      const fd = fs.openSync(xls.p, 'r');
      fs.readSync(fd, head, 0, 2, 0);
      fs.closeSync(fd);
      if (head.toString('latin1') !== 'PK') {
        t.fail(`「${xls.name}」不是合法的 xlsx（头两字节 ${JSON.stringify(head.toString('latin1'))}，应为 PK）`);
      }
      await t.page.waitForTimeout(900);
      const toast1 = norm(await t.toastText());
      if (!toast1.includes(`已导出${total}条`)) {
        t.fail(`导出 Excel 的提示条数与接口 total 不一致：提示「${toast1.slice(0, 40)}」，接口说 ${total} 条`);
      }

      // CSV 走旁边那个小箭头（`aria-label="选择导出格式"`）—— 用 `openMenu` 才把触发体和菜单项都记进台账
      const csv = await take(() => t.openMenu('/loans', '选择导出格式', '导出 CSV'));
      if (!/\.csv$/.test(csv.name)) t.fail(`CSV 导出的文件名是「${csv.name}」（扩展名没对上）`);
      if (csv.bytes <= 0) t.fail(`导出的 csv 是 ${csv.bytes} 字节（空文件？）`);
      // CSV 带 UTF-8 BOM（Excel 友好），但它只影响首行首列的字节，不影响这里的两问：
      // 内容里有没有那台机器、行数对不对得上
      const body = fs.readFileSync(csv.p, 'utf8');
      if (!body.includes(rows[0].sn)) t.fail(`导出的 CSV 里没有列表第一行那台 ${rows[0].sn}（导的不是这批数据？）`);
      const lines = body.split('\n').filter((x) => x.trim() !== '');
      if (lines.length - 1 !== total) {
        t.fail(`CSV 有 ${lines.length - 1} 行数据（不含表头），接口 /loans 的 total 是 ${total} —— 导出与列表口径不一致`);
      }
      // 同一颗按钮在出入库记录页还有一份（`ExportButton` 是全站唯一实现，但每页各自接线）：
      // 那里只验"下得来、不是空文件、提示报了条数"，内容口径由上面那两问负责
      await t.goto('/history');
      const h = await take(() => t.tap('/history', '导出 Excel'));
      if (!/\.xlsx$/.test(h.name)) t.fail(`出入库记录导出的文件名是「${h.name}」（扩展名不对）`);
      if (h.bytes <= 0) t.fail(`出入库记录的导出文件是 ${h.bytes} 字节（空文件？）`);
      await t.page.waitForTimeout(900);
      const toast2 = norm(await t.toastText());
      if (!toast2.includes('已导出')) t.fail(`出入库记录导出之后没报条数：${toast2.slice(0, 60) || '一条提示都没有'}`);
      return `xlsx ${xls.bytes} 字节 / csv ${csv.bytes} 字节 ${lines.length - 1} 行（= 接口 total ${total}）/ 记录页 xlsx ${h.bytes} 字节`;
    },
  },
  {
    page: '/loans',
    role: 'WAREHOUSE',
    label: '仓管在待还清单归还一台：自动落一张已确认入库单、机器进我选的库位，再撤销这张归还单',
    async run(t) {
      // 「归还」不是改一个字段：它**自动生成并确认一张入库单**（`POST /loans/:id/return`）。
      // `ui-check` 那一支以 admin 身份做，这里换成仓管做一遍，收尾再**撤销归还** ——
      // 撤销归还这条链此前只在接口层测过，界面上没人走回来。
      const list = await t.api('/loans?pageSize=5');
      const loan = (list?.items ?? [])[0];
      if (!loan) throw new Error('待还清单里没有借出的机器，归还这条没法测');
      const verb = loan.kind === 'REPAIR' ? '返库' : '归还';
      const sc = await t.api('/stock/screen');
      const target = (sc?.locations ?? []).find((l) => l.capacity == null || (l.qty ?? 0) < l.capacity);
      if (!target) throw new Error('没有还有余位的库位（全仓都满？），归还没法落点');
      const beforeQty = target.qty ?? 0;

      await t.goto('/loans');
      await t.tapInRow('/loans', loan.sn, verb);
      // 下拉的**台账身份**是 Form.Item 标签（`${verb}到的库位`），不是占位符 `选一个归还库位` ——
      // 占位符在选中之后会消失（见 `walk.mjs` 里那条键漂移的教训），所以按标签找
      await t.selectOption('/loans', `${verb}到的库位`, target.code);
      await t.tapModal('/loans', `确认${verb}`);
      await until(async () => ((((await t.api(`/stock/serials?sn=${loan.sn}`))?.items?.[0])?.status === 'IN_STOCK')));

      const back = (await t.api(`/stock/serials?sn=${loan.sn}`))?.items?.[0];
      if (back?.status !== 'IN_STOCK') t.fail(`界面归还之后 ${loan.sn} 的状态是 ${back?.status}（应为在库）`);
      if (back?.location?.code !== target.code) {
        t.fail(`归还没落在我选的 ${target.code}，接口给的是 ${back?.location?.code ?? '未归位'}`);
      }
      const order = (await t.api('/inbound?pageSize=1'))?.items?.[0];
      if (!order) throw new Error('归还之后 /inbound 列表是空的（入库单没自动建出来？）');
      if (order.status !== 'CONFIRMED') t.fail(`归还自动建的入库单是 ${order.status}，应当直接 CONFIRMED（只有已确认才动库存）`);
      if (order.totalQty !== 1) t.fail(`归还一台，入库单合计却是 ${order.totalQty} 台`);
      const v = await t.api('/stock/verify');
      if (!v?.ok) t.fail(`归还之后账实对不上：${JSON.stringify(v?.issues ?? []).slice(0, 170)}`);

      // 界面那半句承诺是"从待还清单里消失"。**这里刻意不 goto / 不 reload**：
      // 重进页面会让 react-query 全部重新取一遍，于是"写完没失效重取"这个 bug 被自检自己抹掉了
      // （第一版就是加了 goto，于是拿掉 `refreshStockViews` 的变异照样绿）。
      // 轮询而不是等固定时长：等的是失效重取，机器忙时它会慢。
      let vanished = false;
      for (let i = 0; i < 14 && !vanished; i += 1) {
        vanished = !(await t.page.locator('body').innerText()).includes(loan.sn);
        if (!vanished) await t.page.waitForTimeout(600);
      }
      if (!vanished) {
        t.fail(`接口说这台机器已经入库，可它还挂在待还清单第一页上（写完之后没失效重取，用户会再点一次归还）`);
      }

      const cancelled = await t.apiPost(`/inbound/${order.id}/cancel`, {});
      if (!(cancelled?.status === 'CANCELLED' || cancelled?.ok)) {
        t.fail(`撤销归还入库单失败：${JSON.stringify(cancelled).slice(0, 90)}`);
      }
      await until(async () => (((await t.api(`/stock/serials?sn=${loan.sn}`))?.items?.[0])?.status === 'LOANED'));
      const undone = (await t.api(`/stock/serials?sn=${loan.sn}`))?.items?.[0];
      if (undone?.status !== 'LOANED') {
        t.fail(`撤销归还之后 ${loan.sn} 是 ${undone?.status}（应回到借出）—— 撤销没把它放回待还清单`);
      }
      // 撤销之后它必须**重新出现**在待还清单上（这才是"走回来"的证据，只看接口状态不够：
      // 清单那一页有自己的筛选口径，撤销了却不在列表里，用户就是"找不到那台机器"）
      // 撤销是**从接口侧**做的，页面那份列表当然是旧的 —— 于是这里必须先点一次「刷新」
      // （用户的动作）再看列表，而不是直接断言"它回来了"（那会把工具自己的重取当成产品的行为）
      await t.tap('/loans', '刷新');
      let reappeared = false;
      let rowText = '';
      for (let i = 0; i < 14 && !reappeared; i += 1) {
        rowText = await t.page.locator('tbody tr').filter({ hasText: loan.sn }).first().innerText().catch(() => '');
        reappeared = rowText.includes(loan.sn);
        if (!reappeared) await t.page.waitForTimeout(600);
      }
      if (!reappeared) t.fail(`撤销归还之后待还清单里找不到 ${loan.sn}（接口状态回借出了，列表却没回来 —— 用户就是"找不到那台机器"）`);
      else if (!/还\s*剩|逾\s*期|今\s*天\s*到\s*期/.test(rowText)) {
        // 那一行的「到期情况」那一格必须又变成一个正常的借出状态（而不是空标签 / 已归还之类）
        t.fail(`撤销后那一行的到期情况不对：${rowText.replace(/\s+/g, ' ').slice(0, 90)}`);
      }
      const afterQty = ((await t.api('/stock/screen'))?.locations ?? []).find((l) => l.id === target.id)?.qty ?? -1;
      if (afterQty !== beforeQty) t.fail(`一还一撤之后 ${target.code} 是 ${afterQty} 台，开局 ${beforeQty}（没对冲干净）`);
      const v2 = await t.api('/stock/verify');
      if (!v2?.ok) t.fail(`撤销归还之后账实对不上：${JSON.stringify(v2?.issues ?? []).slice(0, 170)}`);
      // 续借（这台机器刚被撤销回待还清单，正好接着用）：界面上这一颗以前也只"取消"过。
      // **没有"取消续借"的接口**，所以这条会留下一句被推迟的应还日期 —— 在临时实例上无所谓，
      // 在真实例上也就是一次正常的续借操作。
      const dueBefore = (await t.api('/loans?pageSize=20'))?.items?.find((x) => x.sn === loan.sn)?.dueDate ?? null;
      await t.tap('/loans', '刷新');
      await t.tapInRow('/loans', loan.sn, '续借');
      const extModal = t.page.locator('.ant-modal-wrap').filter({ hasText: '续借 ' }).last();
      await extModal.waitFor({ timeout: 20_000 });
      await t.tapModal('/loans', '确认续借');
      if (!(await until(async () => {
        const r = ((await t.api('/loans?pageSize=20'))?.items ?? []).find((x) => x.sn === loan.sn);
        return !!r && !!r.dueDate && r.dueDate !== dueBefore;
      }, { timeout: 20_000 }))) {
        t.fail(`点「确认续借」之后应还日期没变（还是 ${dueBefore}）—— 弹窗那句"已把 … 改到 …"是空的`);
      }
      const after = (await t.api('/loans?pageSize=20'))?.items?.find((x) => x.sn === loan.sn);
      if (after?.dueDate && dueBefore && new Date(after.dueDate) <= new Date(dueBefore)) {
        t.fail(`续借之后的应还日期 ${after.dueDate} 不比原来 ${dueBefore} 晚（推后才是续借）`);
      }
      return `${loan.sn} 借出 → 入回 ${target.code}（单 ${order.orderNo}）→ 撤销 → 回借出 → 续借到 ${after?.dueDate?.slice(0, 10) ?? '?'}；台数 ${beforeQty} → ${beforeQty + 1} → ${afterQty}`;
    },
  },
  {
    page: '/models',
    role: 'WAREHOUSE',
    label: '在库机型页的筛选是即时生效的（没有「查询」按钮）：切仓库必须换接口参数或换列表内容',
    async run(t) {
      // 「每一页筛选区」那条只处理**有「查询」按钮**的页。这一页选完就生效、没有提交那一步；
      // 把它混进通用判据会误伤入库页 —— 那里的下拉是**入库表单的字段**，不是筛选条件。
      // 所以单独一条，判据仍是同一件事：条件要落到请求或列表上。
      const urls = [];
      let mode = 'idle';
      let hit = null;
      const onReq = (r) => {
        if (mode === 'watch' && r.method() === 'GET' && r.url().includes('/api/')) urls.push(r.url());
      };
      t.page.on('request', onReq);
      try {
        await t.goto('/models');
        const items = await t.observe('/models');
        const sel = items.find((i) => i.kind === '下拉' && !i.inPagination && i.label !== '(无名)');
        if (!sel) throw new Error('在库机型页没找到筛选下拉（页面改版了？这条判据要跟着改）');
        const rowsOf = async () => (await t.page.locator('tbody').first().innerText().catch(() => '')).replace(/\s+/g, '');
        const base = await rowsOf();
        const opts = await t.selectOptions('/models', sel.label);
        const tried = [];
        for (let i = 0; i < Math.min(3, opts.length) && !hit; i += 1) {
          urls.length = 0;
          mode = 'watch';
          const want = await t.pickOptionNth('/models', sel.label, i).catch((e) => {
            tried.push(`选「${opts[i]}」失败：${String(e.message).split('\n')[0].slice(0, 70)}`);
            return null;
          });
          if (want === null) {
            mode = 'idle';
            continue;
          }
          await t.page.waitForTimeout(1600);
          mode = 'idle';
          const req = urls[urls.length - 1];
          if (req || (await rowsOf()) !== base) hit = { want, req };
          else tried.push(`选「${want}」之后既没发请求、表格内容也没变`);
        }
        if (!hit) {
          t.fail(`在库机型的筛选下拉「${sel.label}」试了 ${tried.length} 次都没生效：${tried.join('；')}`
            + '（这一页是即时生效的筛选，没有「查询」那一步兜着）');
          return '筛选没生效（见上）';
        }
        // 切完回到默认那一项，别把演示库的筛选状态留在非默认上
        await t.pickOptionNth('/models', sel.label, 0).catch(() => undefined);
        return `筛到「${hit.want}」立即生效（${hit.req ? `打到 ${new URL(hit.req).pathname}` : '列表内容变了'}）`;
      } finally {
        t.page.off('request', onReq);
      }
    },
  },

  {
    page: '/inbound',
    role: 'WAREHOUSE',
    label: '仓管确认一张草稿入库单再撤销：草稿不许动库存、确认后 +1、撤销后 SN 转作废档案而不是删掉',
    async run(t) {
      // 「确认入库」是底线 3（**只有 CONFIRMED 才动库存**）那一道闸，界面上以前没人真点过：
      // `ui-check` 的 `inbound-drafts` 只验了按钮在不在、以及作废点**取消**之后的状态。
      const sc = await t.api('/stock/screen');
      const wh = (sc?.warehouses ?? [])[0];
      const loc = (sc?.locations ?? []).find((l) => l.warehouseId === wh?.id
        && (l.capacity == null || (l.qty ?? 0) < l.capacity));
      const prod = (await t.api('/products?pageSize=1'))?.items?.[0];
      if (!wh || !loc || !prod) throw new Error('演示数据不够（仓库 / 有余位的库位 / 型号），这条没法测');
      const stamp = Date.now().toString(36).toUpperCase().slice(-5);
      const sn = `WALKC${stamp}`;
      const qtyBefore = loc.qty ?? 0;
      const made = await t.apiPost('/inbound', {
        type: 'PURCHASE',
        warehouseId: wh.id,
        locationId: loc.id,
        lines: [{ productId: prod.id, qty: 1, unitCostCents: 880000, snList: [sn] }],
      });
      if (made?.status !== 'DRAFT') throw new Error(`建草稿失败：${JSON.stringify(made).slice(0, 120)}`);

      // 草稿阶段那一问是这条流程最值钱的部分：**没确认就不许进库存**
      const atDraft = (await t.api(`/stock/serials?sn=${sn}`))?.items?.[0];
      if (atDraft?.status === 'IN_STOCK') {
        t.fail(`草稿还没确认，${sn} 已经是在库了（违反"只有已确认才动库存"这条底线）`);
      }
      const qtyAtDraft = ((await t.api('/stock/screen'))?.locations ?? []).find((l) => l.id === loc.id)?.qty ?? -1;
      if (qtyAtDraft !== qtyBefore) t.fail(`草稿阶段 ${loc.code} 的台数就从 ${qtyBefore} 变成 ${qtyAtDraft} 了`);

      await t.goto('/inbound');
      await t.tapInRow('/inbound', made.orderNo, '确认入库', '链接');
      if (!(await until(async () => ((await t.api(`/inbound/${made.id}`))?.status === 'CONFIRMED'), { timeout: 20_000 }))) {
        t.fail(`点「确认入库」之后接口里单据一直是 ${JSON.stringify((await t.api(`/inbound/${made.id}`))?.status)}`);
      }
      const order = await t.api(`/inbound/${made.id}`);
      if (!(order?.lines ?? []).length) t.fail(`已确认的入库单 ${made.orderNo} 没有明细行（确认之后反而丢了行？）`);
      await until(async () => (((await t.api(`/stock/serials?sn=${sn}`))?.items?.[0])?.status === 'IN_STOCK'));
      const inStock = (await t.api(`/stock/serials?sn=${sn}`))?.items?.[0];
      if (inStock?.status !== 'IN_STOCK') t.fail(`确认入库之后 ${sn} 是 ${inStock?.status}（应在库）`);
      if (inStock?.location?.code !== loc.code) t.fail(`确认入库后 ${sn} 没落在 ${loc.code}，而在 ${inStock?.location?.code ?? '未归位'}`);
      const qtyAfter = ((await t.api('/stock/screen'))?.locations ?? []).find((l) => l.id === loc.id)?.qty ?? -1;
      if (qtyAfter !== qtyBefore + 1) t.fail(`确认入库之后 ${loc.code} 是 ${qtyAfter} 台，应为 ${qtyBefore + 1}`);
      const v1 = await t.api('/stock/verify');
      if (!v1?.ok) t.fail(`确认入库之后账实对不上：${JSON.stringify(v1?.issues ?? []).slice(0, 170)}`);

      // 撤销采购入库：底线 4 —— **不删 SN 档案，转 VOIDED**，库存退回原样
      await t.apiPost(`/inbound/${made.id}/cancel`, {});
      await until(async () => (((await t.api(`/stock/serials?sn=${sn}`))?.items?.[0])?.status === 'VOIDED'), { timeout: 20_000 });
      const voided = (await t.api(`/stock/serials?sn=${sn}&status=VOIDED`))?.items?.[0];
      if (voided?.status !== 'VOIDED') {
        t.fail(`撤销之后 ${sn} 是 ${voided?.status ?? '查不到'}（应为 VOIDED：档案要留着，不能删也不能留在库）`);
      }
      const qtyBack = ((await t.api('/stock/screen'))?.locations ?? []).find((l) => l.id === loc.id)?.qty ?? -1;
      if (qtyBack !== qtyBefore) t.fail(`撤销之后 ${loc.code} 是 ${qtyBack} 台，应为 ${qtyBefore}`);
      const v2 = await t.api('/stock/verify');
      if (!v2?.ok) t.fail(`撤销入库之后账实对不上：${JSON.stringify(v2?.issues ?? []).slice(0, 170)}`);
      return `${made.orderNo} 草稿不动库存 → 确认 +1 → 撤销 → VOIDED（档案留着），台数 ${qtyBefore}→${qtyAfter}→${qtyBack}`;
    },
  },
];
async function pickInStock(t) {
  const d = await t.api('/stock/serials?status=IN_STOCK&pageSize=1');
  const row = (d?.items ?? [])[0];
  if (!row) throw new Error('临时实例里没有一台在库机器，走查流程走不下去');
  return row;
}

async function pickCustomer(t) {
  const d = await t.api('/partners');
  const list = d?.items ?? d ?? [];
  const cust = list.find((p) => p.type === 'CUSTOMER' && p.active !== false);
  if (!cust) throw new Error('演示库里没有可用客户，出库这条流程走不下去');
  return cust;
}
