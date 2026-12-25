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
import { RESPEC_LEG_BIZ_TYPES, SERIAL_EDIT_LABELS } from '../src/shared/serial-edit.ts';
import { LABEL_SIZE_DEFAULT } from '../src/shared/label-size.ts';
import { specLine } from '../src/shared/spec.ts';
import { pagesForRole } from './lib/walk.mjs';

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
      // 口径必须和界面同一份：换绑的两腿流水在履历里**折进「修改档案」那一条**（一次改动
      // 在时间线上出现三遍只会让人不知道信哪条），所以两侧都要"去掉两腿、加上变更批次"。
      // 少写这一层，任何一台改过配置的机器都会把这条报成"界面少画了几条"——
      // 而判据两侧口径不一致正是本仓库写过两次的那类坑（断言自己错，报的是产品）。
      const legs = new Set(RESPEC_LEG_BIZ_TYPES);
      const n = (rec?.timeline ?? []).filter((l) => !legs.has(l.bizType)).length;
      const nEdit = new Set((rec?.edits ?? []).map((e) => e.batch)).size;
      if (items.length === 0) t.fail(`[WAREHOUSE] 单据中心里 ${row.sn} 的履历一条都没画`);
      if (n === 0) t.fail(`接口说这台机器有 0 条流水（不对，至少该有一条入库）`);
      // 流水 + 库位移动 + 档案变更三块并成一条时间线，界面条数只多不少
      if (items.length && items.length < n + nEdit) {
        t.fail(`履历界面画了 ${items.length} 条，接口按同一口径该有 ${n + nEdit} 条（流水 ${n} + 变更 ${nEdit}）`);
      }
      return `${row.sn}：${items.length} 条 / 接口同口径 ${n + nEdit} 条（流水 ${n} + 档案变更 ${nEdit}）`;
    },
  },
  {
    page: '/machine',
    role: 'WAREHOUSE',
    label: '仓管改一台机器的配置：抽屉当场给出改前改后 → 保存 → 履历看得见旧值 → 退回，账还是平的',
    async run(t) {
      // 这一条补三层覆盖面，缺一层都是漏：
      // ① 入口要 `stock:adjust`，而 `ui-check` 全程以 admin 操作 —— 仓管**能不能看见**这颗按钮，
      //    以前只有权限矩阵那张表说过，没人从界面点过；
      // ② 抽屉里那一批控件（型号名 / 四项配置 / 成本 / 备注 / 原因 + 保存与取消）不点一遍，
      //    就会作为"新冒出来没人碰过"卡在台账上（那是工装欠的账，不是产品的）；
      // ③ 换绑的账要当场核对：改完对账平、退回之后还平 —— 少核对一次就是"界面说改好了，账其实歪了"。
      const row = await pickInStock(t);
      const before = await t.api(`/stock/serial/${row.sn}`);
      if (!(before?.product?.name ?? '').trim()) {
        throw new Error(`${row.sn} 的型号名是空的：换绑会被后端按"组合键第一槽"拒掉，这条流程等于没测`);
      }
      // 目标必须是**已有**的另一份档案：新建一份会在库里留一条 0 台的型号，
      // 而"换绑命中不到已有档案、一路新建重复档案"正是第①笔在真机上犯过的错 ——
      // 这条流程盯的就是"命中得到"，所以断言落在目标那一行的身份（sku/名字）上，不是"值变了"
      const SPEC_FIELDS = ['name', 'cpu', 'gpu', 'ram', 'disk'];
      const others = ((await t.api('/stock/serials?status=IN_STOCK&pageSize=60'))?.items ?? [])
        .filter((s) => s.productId !== row.productId && (s.product?.name ?? '').trim());
      // 必须挑到一个**真的会变**的目标：两份档案只差在没提交的那几列上，等于换绑了个寂寞
      // （第一次跑就撞上这个：MacBook Air 16G/512G → 惠普 16G/512G，内存与硬盘一模一样，
      //  于是"履历里看得见改之前的内存"那条判据报的是判据自己的错）
      const differs = (p) => SPEC_FIELDS.filter((k) => String(p?.[k] ?? '') !== String(before.product?.[k] ?? ''));
      const dstRow = others.find((s) => differs(s.product).length > 0);
      const dst = dstRow?.product;
      const changed = dst ? differs(dst) : [];
      if (!dst) throw new Error('临时实例里找不到第二份"配置确实不同"的在库档案，"换绑到既有型号"这条分支等于没测');

      await t.goto('/machine');
      await t.fill('/machine', '扫码枪扫一下', row.sn);
      await t.tap('/machine', '查履历');
      await t.page.getByText(`机器档案 · ${row.sn}`).waitFor({ timeout: 20_000 });
      await t.tap('/machine', '修改这台机器');
      const drawer = t.page.locator('.ant-drawer-open');
      await drawer.waitFor({ timeout: 20_000 });

      const dtext = (await drawer.innerText()).replace(/\s+/g, ' ');
      // 这句说明是这一屏最要紧的文案：最怕的误解是"我把整个型号都改了"
      if (!dtext.includes('这里改的是这一台')) t.fail('抽屉没说明"改的是这一台、不是整个型号"');
      // 同一条假指引的界面侧证据（判据由 `test:conventions` 第 23 条静态守着，这里量渲染结果）
      if (!dtext.includes('没有型号档案页') || !dtext.includes('API')) {
        t.fail(`抽屉没写明品牌/机型这类字段在本系统里没有能改的地方：${dtext.slice(0, 150)}`);
      }
      // 预填：仓管扫码进来是要改一个值，不是重新录一遍档案；空表单会被读成"这台机器没配置"
      for (const [label, want] of [['内存', before.product?.ram ?? ''], ['型号名', before.product?.name ?? '']]) {
        const got = await drawer.locator('.ant-form-item').filter({ hasText: label }).locator('input').first().inputValue();
        if (got !== want) t.fail(`抽屉里「${label}」预填成「${got}」，接口给的是「${want}」`);
      }
      if ((await drawer.locator('.ant-form-item').filter({ hasText: '序列号' }).locator('input').count()) > 0) {
        t.fail('序列号成了可编辑字段 —— 它是实物身份，全局唯一，改了等于换成另一台机器');
      }

      for (const k of SPEC_FIELDS) await t.fillField('/machine', SERIAL_EDIT_LABELS[k], dst[k] ?? '');
      // 成本与备注一起改：这两格是本功能新加的控件，不点就正好卡在"没人碰过"那笔账上，
      // 而它们是**真写进本机档案**的（成本不进组合键，所以不该带出流水腿）
      await t.fillField('/machine', '入库成本', '6543.21');
      await t.fillField('/machine', '备注', '走查改过的备注');
      await t.fillField('/machine', '改动原因', '走查：把录错的配置改回来');
      const preview = (await drawer.innerText()).replace(/\s+/g, ' ');
      if (!preview.includes('换绑后的配置')) {
        t.fail(`填完之后抽屉没给出换绑后的整行配置（改动预览没了，等于点下去之前不知道会改成什么）：${preview.slice(0, 110)}`);
      }
      await t.tap('/machine', '保存');
      // 注意 `until` 返回的是"成立与否"，不是那句提示 —— 提示要另外读一次
      const saved = await until(async () => (await t.toastText()).includes('已修改'), { timeout: 15_000 });
      const toast1 = await t.toastText();
      if (!saved) t.fail(`保存之后没有"已修改"提示（当前提示：${toast1.slice(0, 90) || '一条都没有'}）`);
      else if (!toast1.includes('已挂到型号')) {
        t.fail(`换绑的目标 ${dst.name} 是已有档案，提示却没说"已挂到型号"（说了"新建"就是在长重复档案）：${toast1.slice(0, 150)}`);
      }
      await t.waitForOverlayGone();

      const mid = await t.api(`/stock/serial/${row.sn}`);
      if (mid?.product?.name !== dst.name) t.fail(`保存后接口读回来的型号是 ${mid?.product?.name}，应为 ${dst.name}`);
      if (mid?.costCents !== 654321) {
        t.fail(`抽屉里填 6543.21 元，接口记成 ${mid?.costCents} 分（元与分之间又差一次换算）`);
      }
      if (mid?.remark !== '走查改过的备注') t.fail(`备注没落库，读回来是「${mid?.remark}」`);
      if (mid?.location?.code !== before.location?.code) {
        t.fail(`改配置把库位也动了（${before.location?.code ?? '未归位'} → ${mid?.location?.code ?? '未归位'}）—— 这个入口只管属性，位置归移位`);
      }
      if (mid?.status !== before.status) t.fail(`改配置把状态也改了（${before.status} → ${mid.status}）`);
      const v1 = await t.api('/stock/verify');
      if (!v1?.ok) t.fail(`换绑之后账实对不上：${JSON.stringify(v1?.issues ?? []).slice(0, 170)}`);

      const batch = (mid?.edits ?? []).slice(-1)[0]?.batch;
      if (!batch) throw new Error('接口没带出这次的变更批次，履历里那条「修改档案」无从对照');
      await until(async () => (await t.page.locator('.ant-timeline-item').filter({ hasText: batch }).count()) > 0, { timeout: 15_000 });
      const line = ((await t.page.locator('.ant-timeline-item').filter({ hasText: batch }).first().innerText().catch(() => ''))).replace(/\s+/g, ' ');
      if (!line.includes('修改档案')) t.fail(`履历里那一条没被叫成「修改档案」：${line.slice(0, 100)}`);
      // 用户提这个需求的原话是"我也要在履历中能查到之前的配置" ——
      // 断言取**真的变了的那一项**的旧值，不是碰巧挑内存（内存没变时旧值压根不该出现）
      const probe = changed[0];
      const oldValue = String(before.product?.[probe] ?? '');
      if (!oldValue || !line.includes(oldValue)) {
        t.fail(`履历里看不到改之前的${SERIAL_EDIT_LABELS[probe]}「${oldValue}」：${line.slice(0, 130)}`);
      }
      if (line.includes('换绑型号')) {
        t.fail('换绑的两腿流水在履历里各画了一条（一次改动出现三遍，读的人不知道信哪条）');
      }

      await t.tap('/machine', '退回这次之前');
      const ask = await t.confirm();
      await ask.waitFor({ timeout: 20_000 });
      const askText = (await ask.innerText()).replace(/\s+/g, ' ');
      if (!askText.includes('拒绝而不是直接覆盖')) {
        t.fail(`「退回这次之前」的确认框没说清"之后又有人改过会拒绝"（这是防悄悄盖掉别人的修改）：${askText.slice(0, 110)}`);
      }
      // 必须走 `tapModal` 而不是裸 click：裸的那一下**不进台账**，
      // 于是确认框关掉之后留在 DOM 里的那个（antd 只 display:none）会被后面的观察
      // 记成"看见过、没人点过" —— 2026-12-01 整批 verify 就是红在这里，
      // 而红的是工装的记账，不是产品：按钮明明刚被这条流程点过。
      await t.tapModal('/machine', '确认退回');
      const undone = await until(async () => (await t.toastText()).includes('已退回'), { timeout: 15_000 });
      if (!undone) t.fail(`点「确认退回」之后没有"已退回"提示（当前提示：${(await t.toastText()).slice(0, 90) || '一条都没有'}）`);
      await until(async () => {
        const now = await t.api(`/stock/serial/${row.sn}`);
        return now?.product?.name === before.product.name;
      }, { timeout: 15_000 });
      const back = await t.api(`/stock/serial/${row.sn}`);
      if (back?.product?.name !== before.product.name) {
        t.fail(`退回之后型号还是 ${back?.product?.name}，应回到 ${before.product.name}`);
      }
      if (back?.location?.code !== before.location?.code) t.fail('退回之后库位变了');
      if (back?.costCents !== before.costCents || back?.remark !== before.remark) {
        t.fail(`退回之后成本或备注没还原（成本 ${back?.costCents} / 原 ${before.costCents}；备注「${back?.remark}」/ 原「${before.remark}」）`);
      }
      const v2 = await t.api('/stock/verify');
      if (!v2?.ok) t.fail(`退回之后账实对不上：${JSON.stringify(v2?.issues ?? []).slice(0, 170)}`);
      const undoBatch = (back?.edits ?? []).slice(-1)[0]?.batch;
      const undoLine = ((await t.page.locator('.ant-timeline-item').filter({ hasText: undoBatch }).first().innerText().catch(() => ''))).replace(/\s+/g, ' ');
      if (!undoLine.includes('退回这次修改')) {
        t.fail(`退回那一批在履历里没被叫成「退回这次修改」（它本身也是一次改动，不该伪装成原始记录）：${undoLine.slice(0, 100)}`);
      }
      // 「刷新」：改完之后必须还能把这页重新拉起来（履历里那两条变更不许消失）
      await t.tap('/machine', '刷新');
      await until(async () => (await t.page.locator('.ant-timeline-item').filter({ hasText: batch }).count()) > 0, { timeout: 12_000 });
      if ((await t.page.locator('.ant-timeline-item').filter({ hasText: batch }).count()) === 0) {
        t.fail(`点「刷新」之后批次 ${batch} 那条变更从履历里消失了`);
      }
      // 「打印这张标签」：打印引擎由 `window.print` 替身记账，光看提示证明不了打的是这台机器
      const pBefore = await t.page.evaluate(() => (window.__prints ?? []).length);
      await t.tap('/machine', '打印这张标签');
      await t.page.waitForTimeout(1_600);
      const snaps = await t.page.evaluate(() => window.__prints ?? []);
      if (snaps.length <= pBefore) {
        t.fail(`点「打印这张标签」一次打印都没驱动（提示却可能写着"正在打印"）`);
      } else if (!String(snaps[snaps.length - 1]).includes(row.sn)) {
        t.fail(`打印出来的标签里没有这台机器的序列号 ${row.sn}：${String(snaps[snaps.length - 1]).slice(0, 80)}`);
      }
      return `${row.sn}：${before.product.name} → ${dst.name}（含成本与备注）→ 退回，两腿流水折进一条变更，全程对账平；顺手真点了刷新与打印`;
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
      // 「出库客户」是这只下拉的 aria-label（2026-11-30 补的）：以前台账只能按占位符
      // 「选择客户」命名它，而占位符在选中之后会消失 —— 同一个控件两个键，基线跟着时序漂
      await t.selectOption('/outbound', '出库客户', cust.name);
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
    page: '/settings',
    role: 'ADMIN',
    label: '系统设置 → 纸面内容与入库习惯：四只开关点得动、状态真的翻转、关回原样',
    async run(t) {
      // 0.2.1 起这四只是**服务器上的全局设置**（`POST /system/ui-settings`），不再是 localStorage。
      // 所以这里除了"界面翻转"，还顺手验了写接口通不通 —— 写失败会被 ui-settings 回滚成原值，
      // 表现正是"点了没变"，这条流程能抓住。
      //
      // 判据改成"相对自己的初值翻转"而不是"点一下就该是 true"：
      // 纸面印备注 0.2.1 起默认开，写死期望的旧断言会红成"关回之后还是 true"（本轮就红了）。
      //
      // **"勾上之后纸上真的多那几行"不在这里验** —— 设置页没有预览卡（按他的要求撤了），
      // 那条行为断言住在 `scripts/label-check.mjs` ②（开开关 → 补打 → 数打印正文的行）。
      await t.goto('/settings');
      await t.tapTab('/settings', '标签打印');
      const sw = (label) => t.page.getByRole('switch', { name: label });
      const names = ['纸面印价格', '纸面印入库人', '纸面印备注', '允许不指定库位入库'];
      const state = async (n) => (await sw(n).getAttribute('aria-checked')) === 'true';
      const before = {};
      for (const n of names) before[n] = await state(n);
      for (const n of names) await t.tapSwitch('/settings', n);
      for (const n of names) {
        if (!(await until(async () => (await state(n)) !== before[n]))) {
          t.fail(`点了「${n}」，状态没从 ${before[n]} 翻过去（写服务器的请求失败会回滚成原值，正是这个症状）`);
        }
      }
      for (const n of [...names].reverse()) await t.tapSwitch('/settings', n);
      for (const n of names) {
        if (!(await until(async () => (await state(n)) === before[n]))) {
          t.fail(`关回「${n}」之后状态没回到初值 ${before[n]}`);
        }
      }
      // 0.2.1 起这里**没有**「标签版式」可选：旧版（横放）档已删除，只留一档。
      //
      // 纸的尺寸（0.2.2 起可以在这里改）：填一个新值 → 点「应用」→ 读接口确认写进去了 →
      // 再点「恢复 W×H」（文案由 `LABEL_SIZE_DEFAULT` 拼出来）回到出厂值。这四格（两个输入框 +
      // 应用 + 恢复）都是那一轮新增的，
      // 不点就会变成"界面看得见却没人操作过"的欠账，而它们恰恰是换纸这件事的唯一入口。
      // 走 `fillAria` 而不是 `getByRole('spinbutton')` 裸填：后者填得上但台账不知道，
      // 这两格就会被棘轮算成"没人操作过"（本轮实测红在这里）
      const readSize = async () => {
        const s = await t.api('/system/ui-settings');
        return [s?.labelWidthMm, s?.labelHeightMm];
      };
      const [w0, h0] = await readSize();
      // **填一格就提交一格**：两格都填完再点「应用」是点不到的 —— 填第二格时第一格失焦，
      // 失焦本身就触发保存，于是「应用」因为"与服务器一致"变成禁用态（第一版就是这么超时 45 秒）。
      await t.fillAria('/settings', '标签纸长边（毫米）', 80);
      await t.tap('/settings', '应用');
      const appliedW = await until(async () => {
        const [w] = await readSize();
        return w === 80;
      });
      if (!appliedW) t.fail(`填了长边 80 点应用，接口里还是 ${(await readSize()).join('×')}`);
      // 短边这一格靠回车提交（`onPressEnter` 就是为此准备的）；只 fill 不提交不会保存
      const heightBox = await t.fillAria('/settings', '标签纸短边（毫米）', 40);
      await heightBox.press('Enter');
      const appliedH = await until(async () => {
        const [, h] = await readSize();
        return h === 40;
      });
      if (!appliedH) t.fail(`填了短边 40 按回车之后接口里还是 ${(await readSize()).join('×')}`);
      await t.tap('/settings', `恢复 ${LABEL_SIZE_DEFAULT.widthMm}×${LABEL_SIZE_DEFAULT.heightMm}`);
      const restored = await until(async () => {
        const [w, h] = await readSize();
        return w === w0 && h === h0;
      });
      if (!restored) t.fail(`点「恢复」之后没回到出厂尺寸（现在 ${(await readSize()).join('×')}，应为 ${w0}×${h0}）`);
      return `四只开关各自相对初值翻转再翻回（含从入库页搬过来的「允许不指定库位」）；`
        + `纸尺寸改成 80×40 生效、点「恢复」回到 ${w0}×${h0}`;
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
      // **轮询等界面归零**，不是读完就断言：上面那条 `until` 打的是接口，
      // 页面自己的响应回调（`setSnText('')`）可能还排在事件循环后面 ——
      // 整批自检负载下这个窗口会拉开，于是"接口已经写进去了、界面还没清空"被报成缺陷
      // （2026-12-21 全档就是这么红过一次，读到的仍是"本次待登记 2 个"）
      const cleared = await until(async () => ((await drawerText().innerText()).replace(/\s+/g, '')).includes('本次待登记0个'));
      hint = (await drawerText().innerText()).replace(/\s+/g, '');
      if (!cleared) t.fail(`登记之后"本次待登记"没归零（框里的内容还留着？）：${hint.slice(hint.indexOf('本次待登记'), hint.indexOf('本次待登记') + 24)}`);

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
      const row2 = await t.api(`/stocktakes/${row.id}`);
      const mDiff = /把 (\d+) 台未盘到的机器开成「报废」/.exec(diffText);
      if (!mDiff) {
        t.fail(`盘亏开单的确认框没讲清开的是什么：${diffText.slice(0, 110)}`);
      } else if (Number(mDiff[1]) !== (row2?.stat?.missing ?? -1)) {
        // 标题那个台数必须是**真的会开出去**的台数。以前它写的是"未盘到"总数，
        // 而分组时会静默跳过没有商品档案的行（审查 P1-33）—— 说开 800 台、实际开 798 台
        t.fail(`确认框说开 ${mDiff[1]} 台，接口这一单的未盘到是 ${row2?.stat?.missing} 台，两个数必须同源`);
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
    page: '/stocktake',
    role: 'WAREHOUSE',
    label: '专项盘点：弹窗填机型 → 预览台数与库位 → 建单 → 范围内/外各扫一台 → 列表认出「专项」→ 收尾作废',
    async run(t) {
      // 这一条补的是三件"只有真点才验得到"的事：
      // ① 弹窗那句命中预览的数字必须等于 `/stocktakes/match-preview` 给的数字
      //    （接口那侧另有断言，但"界面显示 == 接口返回"只有在这儿比得成）；
      // ② 扫到**系统里有、但不在本次范围**的机器时，界面要当场说清楚，
      //    否则它只是安静地"没加上"，人会站在架子前反复扫同一台；
      // ③ 列表那一列要让人一眼看出这是专项单（两张 3 台的单在列表里本来长得一样）。
      const sc = await t.api('/stock/screen');
      const wh = (sc?.warehouses ?? [])[0];
      if (!wh) throw new Error('临时实例里没有仓库，这一条等于没测');
      const pool = await t.api(`/stock/serials?warehouseId=${wh.id}&pageSize=60`);
      const rows = (pool?.items ?? []).filter((x) => x.product?.name);
      const model = rows[0]?.product?.name ?? '';
      const inRow = rows.find((x) => x.product.name === model);
      const outRow = rows.find((x) => x.product.name !== model);
      if (!model || !inRow || !outRow) {
        throw new Error(`造不出专项条件｜机型「${model}」范围内 ${inRow?.sn ?? '无'} / 范围外 ${outRow?.sn ?? '无'}`);
      }
      // **五项全填**，不只填机型：一是"条件叠加"本来就是这一支的语义（只填一项测不到 AND），
      // 二是那五个输入框都是新控件，走查台账只点一个的话另外四个会当成"冒出来的欠账"。
      // 值从这台机器自己的档案里取，只留数字段（`16G` → `16`），模糊匹配才稳
      const digits = (v) => (String(v ?? '').match(/\d+/g) ?? []).join('');
      const fill5 = {
        机型: model,
        CPU: String(inRow.product.cpu ?? '').trim(),
        显卡: String(inRow.product.gpu ?? '').trim(),
        内存: digits(inRow.product.ram),
        硬盘: digits(inRow.product.disk),
      };
      const used = Object.fromEntries(Object.entries(fill5).filter(([, v]) => v));
      const q = new URLSearchParams({
        model,
        ...(fill5.CPU ? { cpu: fill5.CPU } : {}),
        ...(fill5.显卡 ? { gpu: fill5.显卡 } : {}),
        ...(fill5.内存 ? { ram: fill5.内存 } : {}),
        ...(fill5.硬盘 ? { disk: fill5.硬盘 } : {}),
      });
      const pv = await t.api(`/stocktakes/match-preview?warehouseId=${wh.id}&${q.toString()}`);
      if (!pv?.qty) {
        throw new Error(`专项条件 ${JSON.stringify(used)} 命中 ${pv?.qty} 台，构造不出数据`);
      }

      await t.goto('/stocktake');
      await t.tap('/stocktake', '新建盘点');
      const modal = t.page.locator('.ant-modal', { hasText: '新建盘点' }).last();
      await modal.waitFor({ timeout: 20_000 });
      await t.selectOption('/stocktake', '仓库', wh.name);
      for (const [label, value] of Object.entries(fill5)) {
        if (value) await t.fillField('/stocktake', label, value);
      }
      await t.fillField('/stocktake', '备注', '走查自检：专项盘点（收尾会作废这张单）');
      // 预览是防抖取数（改一个字就重算），所以轮询等它出结果而不是固定等
      const okPreview = await until(async () => /专项条件命中\s*\d+\s*台/.test((await modal.innerText()).replace(/\s+/g, ' ')));
      const pvText = (await modal.innerText()).replace(/\s+/g, ' ');
      if (!okPreview) {
        throw new Error(`填了机型之后弹窗没有出现"专项条件命中 N 台"：${pvText.slice(0, 140)}`);
      }
      const shown = Number(/专项条件命中\s*(\d+)\s*台/.exec(pvText)?.[1] ?? -1);
      if (shown !== pv.qty) t.fail(`弹窗预览说命中 ${shown} 台，接口给的是 ${pv.qty} 台（界面上自己算了一遍？）`);
      if (!pvText.includes(`${pv.locationCount} 个库位`)) {
        t.fail(`接口说分布在 ${pv.locationCount} 个库位，界面上却没这么写：${pvText.slice(0, 140)}`);
      }
      const firstLoc = (pv.locations ?? [])[0]?.code ?? '';
      if (!firstLoc || !pvText.includes(firstLoc)) {
        t.fail(`弹窗预览没列出库位「${firstLoc || '?'}」的标签（人要按它决定从哪排架子开始盘）`);
      }
      // 自动完成的候选浮层会盖住底部那颗「开始盘点」，先点标题把它收掉
      await t.page.locator('.ant-modal-title').first().click({ timeout: 10_000 }).catch(() => undefined);
      await t.page.waitForTimeout(400);
      await t.tapModal('/stocktake', '开始盘点');
      const drawer = t.page.locator('.ant-drawer-open');
      await drawer.waitFor({ timeout: 20_000 });

      const made = (await t.api('/stocktakes?pageSize=1'))?.items?.[0];
      if (!made) throw new Error('点了「开始盘点」之后列表里没有新单');
      const detail = await t.api(`/stocktakes/${made.id}`);
      const gotFilter = Object.fromEntries(Object.entries(detail?.filter ?? {}).filter(([, v]) => v));
      if (Object.keys(gotFilter).length !== Object.keys(used).length) {
        t.fail(`建单存下的专项条件是 ${JSON.stringify(gotFilter)}，界面上填的是 ${JSON.stringify(used)}（有字段没落库？）`);
      }
      if (!detail?.filter?.model) {
        t.fail(`建单回话/详情里没有专项条件（filter = ${JSON.stringify(detail?.filter ?? null).slice(0, 60)}）—— 单子会退化成整仓盘点`);
      }
      if ((detail?.stat?.expected ?? -1) !== pv.qty) {
        t.fail(`预览说 ${pv.qty} 台，建完单的应盘却是 ${detail?.stat?.expected} 台（预览与建单用了两套口径？）`);
      }
      const dText = (await drawer.innerText()).replace(/\s+/g, ' ');
      if (!dText.includes(`专项：机型 ${model}`) || !dText.includes(`内存 ${fill5.内存}`)) {
        t.fail(`抽屉的"范围"那句没写专项条件：${dText.slice(dText.indexOf('范围：'), dText.indexOf('范围：') + 90)}`);
      }
      if (!dText.includes('去这几个库位')) {
        throw new Error(`专项单抽屉里没有「去这几个库位」导航（散在多个架子的专项单最需要它）｜${dText.slice(0, 120)}`);
      }
      // 「配置」列的取值来源是"详情里那份去重的 products + 行内 productId"（审查 P2-20，
      // 以前是接口逐行挂的 product 对象）。映射接错不会报错，只会画一整列「—」，
      // 而这一列正是仓管确认"手上这台是不是那台"的依据。
      //
      // **别按 `nth(k)` 数格子**：抽屉里那张表在 `scroll.x` 下会多出一份隐藏的表头行，
      // 数下标会读到表头自己 —— 第一版（`td.nth(2)` 非空即通过）就是这么假绿的，
      // 第二版（按表头算下标）红是红了，报的却是"画的是「配置」"。
      // 改成整行文本对接口真值：那一行里除了「配置」列没有别处会出现这串（型号列只写名字）。
      // 真值从接口的 `products` 算，不从界面拿（本文件的规矩）。
      if (!(await drawer.locator('.ant-table-thead th', { hasText: '配置' }).count())) {
        throw new Error('抽屉明细的表头里没有「配置」这一列（盘点时靠它确认"手上这台是不是那台"）');
      }
      const firstItem = (detail?.items ?? [])[0] ?? {};
      const wantSpec = specLine((detail?.products ?? []).find((p) => p.id === firstItem.productId));
      if (!wantSpec) {
        throw new Error(`接口的 products 里拼不出 ${firstItem.sn ?? '?'} 的配置（去重表没覆盖这一行？）`);
      }
      const rowText = ((await drawer
        .locator('.ant-table-tbody tr.ant-table-row')
        .first()
        .innerText()
        .catch(() => '')).replace(/\s+/g, ' ')).trim();
      if (!rowText.includes(wantSpec)) {
        throw new Error(`抽屉明细第一行（${firstItem.sn}）没画出配置「${wantSpec}」，界面上是「${rowText.slice(0, 120)}」`
          + '（行内 productId 没接上去重的 products 表？）');
      }
      const hints = detail?.locationHints?.locations ?? [];
      const hintQty = hints.reduce((a, l) => a + l.qty, 0) + (detail?.locationHints?.unassigned ?? 0);
      if (hintQty !== (detail?.stat?.expected ?? 0)) {
        t.fail(`库位导航各格子加起来 ${hintQty} 台，应盘却是 ${detail?.stat?.expected} 台（按导航走会漏盘）`);
      }

      // 扫范围内的一台：正常登记
      await t.fill('/stocktake', '光标放这里逐台扫码', inRow.sn);
      await t.tapModal('/stocktake', '登记');
      const okIn = await until(async () => ((await t.api(`/stocktakes/${made.id}`))?.stat?.scannedExpected ?? 0) >= 1);
      if (!okIn) t.fail(`扫了范围内的 ${inRow.sn} 之后"已盘到"仍是 0（登记没生效）`);

      // 扫范围外的一台：必须**当场说明**且不进清单
      await t.fill('/stocktake', '光标放这里逐台扫码', outRow.sn);
      await t.tapModal('/stocktake', '登记');
      // 轮询等这条 toast 出现：上一句「已登记 1 台」还在屏上挂着时，
      // 立刻读会读到它（`toastText` 是把所有可见提示拼起来的，所以出现之后一定包含目标那句）
      const gotHint = await until(async () => ((await t.toastText()) ?? '').includes('不在本次专项范围内'), { timeout: 9000 });
      const toast = (await t.toastText()) ?? '';
      if (!gotHint) {
        t.fail(`扫范围外的机器没有当场说明（提示是「${toast.slice(0, 40)}」）—— 只会安静地没加上`);
      } else if (!toast.includes(outRow.sn)) {
        t.fail(`拦截提示没点出是哪一个号：${toast.slice(0, 70)}`);
      } else if (!toast.includes(outRow.product.name)) {
        t.fail(`拦截提示没说那台机器是什么配置（不报出"它是别的机型"，人无法判断是不是扫错了）：${toast.slice(0, 80)}`);
      }
      await until(async () => {
        const d2 = await t.api(`/stocktakes/${made.id}`);
        return (d2?.items ?? []).every((x) => x.sn !== outRow.sn) && (d2?.stat?.extra ?? 0) === 0;
      });
      const after = await t.api(`/stocktakes/${made.id}`);
      if ((after?.items ?? []).some((x) => x.sn === outRow.sn)) {
        t.fail(`范围外的 ${outRow.sn} 还是进了这张单的明细（拦而不住）`);
      }
      if ((after?.stat?.extra ?? 0) !== 0) t.fail(`范围外的机器被记成了盘盈（extra = ${after?.stat?.extra}）—— 它不是多出来的机器，是扫错了范围`);

      // 列表那一列：不看抽屉也得知道这是专项单
      await t.page.keyboard.press('Escape');
      await t.waitForOverlayGone();
      await t.goto('/stocktake');
      const line = t.page.locator('.ant-table-row', { hasText: made.code }).first();
      await line.waitFor({ timeout: 20_000 });
      if (!(await line.innerText()).includes('专项')) {
        t.fail(`列表里 ${made.code} 那一行没有「专项」标记 —— 过两周没人记得它只盘了某个机型`);
      }
      // 收尾：接口作废。界面作废那颗按钮由上一条流程负责，这里重复点一次只会多一遍等待
      await t.apiPost(`/stocktakes/${made.id}/cancel`, {});
      await until(async () => ((await t.api(`/stocktakes/${made.id}`))?.status === 'CANCELLED'));
      return `${made.code}（机型 ${model}，预览 ${pv.qty} 台）：预览=接口 → 建单带专项条件 → 库位导航 ${hintQty} 台对得上 → 范围内登记成功 → 范围外拦下并说明 → 列表见「专项」→ 作废收尾`;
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
    tier: 'full',
    why: '逐页横切：13 页各进一次页面各点一次刷新，实测 36 秒。它守的是"按钮是死的"这一类，'
      + '而同一批键名钉在两条棘轮里（只有全档比对），漏掉的改动在发版前一定被抓住',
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
          // 轮询而不是睡 1.6 秒：机器忙时 1.6 秒会假红（"死的按钮"和"慢的按钮"长得一样），
          // 机器空时 300 毫秒就够了 —— 13 页省下的是三分之一条流程
          const fired = await until(async () => after.length > 0, { timeout: 5_000, every: 250 });
          // 第一个请求出现之后再多收 800 毫秒：有的页面一次刷新打好几个接口，
          // 立刻摘掉监听会把"刷的是别的接口"这条判据的证据收漏（原来是固定睡 1.6 秒顺带覆盖的）
          await t.page.waitForTimeout(800);
          mode = 'idle';
          if (!fired) {
            t.fail(`${n.key} 点「${ref.label}」之后 5 秒内一个接口都没发 —— 那颗按钮是死的（或被 loading 卡住了）`);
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
    tier: 'full',
    why: '全流程里最贵的一条（分段计时实测 147 秒，占整段流程的 44%）：每页都要开下拉、挑选项、'
      + '等请求、再点重置。它抓过的那个真缺陷（`setFieldsValue(INITIAL)` 只清它列出的键）'
      + '现在有 `test:conventions` 第 22 条静态规则天天守着，所以行为这一半挪到发版前跑',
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
      // **一批一个打印作业**（2026-12-21 改的：以前每台调一次 `window.print()`，
      // 一批 500 张就弹 500 个确认框）。所以这里断言的是作业数 = 1，
      // "两张都真打到了"由下面那两条按 SN 的断言负责 —— 它们看的是打印区快照的内容。
      // 这条判据原来写的是"作业数 ≥ 张数"，改完批量打印之后它一直红，
      // 而它只在**全档**走查里跑（`test:browser` 用快档、不比这条），所以拖到今天才报出来。
      if (prints - before !== 1) {
        t.fail(`点「打印 ${rows.length} 张」驱动了 ${prints - before} 个打印作业 —— 一批应当只有一个（多个就是又弹回 N 个确认框）`);
      }
      const sheet = snaps.slice(before).join(' / ');
      for (const r of rows) {
        if (!sheet.includes(r.sn)) t.fail(`打印的那几张标签里没有 ${r.sn} 的序列号（打的是别的内容？）：${sheet.slice(0, 120)}`);
      }
      if (sheet.includes(bogus)) t.fail(`系统里查不到的那个号也一起打了（界面明明说"查不到的不打印"）`);
      const toast = await t.toastText();
      if (!toast.includes(`正在打印 ${rows.length} 张`)) t.fail(`打印之后没给出张数提示：${toast.slice(0, 80) || '一条提示都没有'}`);
      return `已识别 3 / 查不到 1 → 一个作业打满 ${rows.length} 张`;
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
    label: '批量入库：粘三行 → 一张单三台；再粘一行重复的 → 整批一台都不入',
    async run(t) {
      // 这条盯的是批量入口的**语义**，不只是"按钮点得动"：
      // 一次提交必须是一张单（撤销才能整单撤），而预检失败时必须一台都不落库
      // —— "入了 87 台、剩 13 台不知道去哪"是这类功能最坏的失败形状。
      const stamp = Date.now().toString(36).toUpperCase().slice(-5);
      // **复用库里已有的型号**，不新造一个：大屏的机型格子只列按台数排序的前 8 个，
      // 新造型号会把未覆盖清单里那条机型格挤出去、把自己挤进来 —— 表现是台账"冒出"一个键，
      // 根因却在造数（上一版就是这么红的）。顺带这条也在验底线：同一配置再次入库必须复用原型号。
      const seed = (await t.api('/stock/serials?pageSize=1'))?.items?.[0];
      const prod = seed?.product;
      if (!prod?.name) throw new Error('演示库里没有可复用的型号，批量入库这条走不下去');
      // 内存/硬盘要拼回粘贴表里那一列（`16+512` 这种形状），拼错就会建出一个新配置
      const stripG = (v) => (/^[0-9]+G$/.test(String(v ?? '')) ? String(v).slice(0, -1) : String(v ?? ''));
      const memCell = [stripG(prod.ram), stripG(prod.disk)].filter(Boolean).join('+');
      const gpuCell = prod.gpu && prod.gpu !== '核显' ? prod.gpu : '';
      const rowOf = (sn, who) =>
        ['2026-11-22', prod.name, prod.cpu ?? '', gpuCell, memCell, '3000', sn, who, '', '', '', '批量走查'].join('\t');
      const sns = [`WK${stamp}A`, `WK${stamp}B`, `WK${stamp}C`];
      const sc = await t.api('/stock/screen');
      const cell = (sc?.locations ?? []).find((l) => l.capacity == null || (l.qty ?? 0) + 3 <= l.capacity);
      if (!cell) throw new Error('临时实例里没有装得下 3 台的库位，批量入库这条走不下去');

      await t.goto('/inbound');
      // 前两行张三收、第三行李四收：一批不止一个人，入库人必须逐行记住
      await t.fill('/inbound', '在这里按', [rowOf(sns[0], '张三'), rowOf(sns[1], '张三'), rowOf(sns[2], '李四')].join('\n'));
      await t.page.waitForTimeout(700);
      if (!(await t.page.getByText('批量核对').count())) t.fail('粘了三行，界面却没切成「批量核对」面板');
      // 核对表要**完整**列出解析出来的每一列（含日期与入库人）：粘错表头时这里就该看得见
      const firstRowText = await t.page.locator('.ant-table-row').first().innerText();
      for (const want of ['2026-11-22', prod.name, '张三']) {
        if (!firstRowText.includes(want)) t.fail(`核对表第一行没列出「${want}」，解析内容显示不全：${firstRowText.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
      await t.tapCell('/inbound', cell.code);
      const ordersBefore = (await t.api('/inbound?pageSize=1'))?.total ?? 0;
      await t.tap('/inbound', '批量入库');
      // 结果卡 3 秒就自己收（2026-12-21 他要求的：留着会被下一批读成上一批的结果）。
      // 所以**先点卡上那颗补打，再去做接口轮询**——反过来写的话，"等那台机器出现在库位查询里"
      // 一旦超过 3 秒（整批自检负载下真会），卡已经没了，这条会红在"找不到按钮「打印这」"，
      // 症状长得像界面坏了，其实是自检自己慢了。
      await t.page.getByRole('button', { name: /打印这/ }).first().waitFor({ timeout: 20_000 });
      await t.tap('/inbound', '打印这');
      await until(async () => (((await t.api(`/stock/serials?sn=${sns[0]}`))?.items?.length ?? 0) > 0));
      const got = (await t.api(`/stock/serials?q=WK${stamp}`))?.items ?? [];
      if (got.length !== 3) t.fail(`批量入库说成功了，接口里却只找到 ${got.length} 台（应为 3）`);
      if (got.some((x) => x.location?.code !== cell.code)) {
        t.fail(`三台没都落在我选的那一格：${got.map((x) => x.location?.code).join('/')}`);
      }
      // 入库人逐行落库：第三台必须是李四，前两台必须是张三（都读单据那一份的话三台会同名）
      const who = Object.fromEntries(got.map((x) => [x.sn, x.handler]));
      if (who[sns[2]] !== '李四' || who[sns[0]] !== '张三' || who[sns[1]] !== '张三') {
        t.fail(`逐行入库人没记住：${JSON.stringify(who)}`);
      }
      const newest = ((await t.api('/inbound?pageSize=1'))?.items ?? [])[0];
      if (!newest || newest.totalQty !== 3) t.fail(`批量入库没落成一张 3 台的单（拿到 ${JSON.stringify(newest?.orderNo ?? null)} / ${newest?.totalQty}）`);
      if (newest && (await t.api(`/inbound/${newest.id}`))?.lines?.length !== 2) {
        t.fail('同型号同价但入库人不同，应拆成两条明细（挤成一行就分不清谁收的）');
      }
      if (((await t.api('/inbound?pageSize=1'))?.total ?? 0) !== ordersBefore + 1) {
        t.fail('一次批量入库建了不止一张单');
      }
      // （补打那颗按钮在上面卡片刚出现时就点了，理由见那里）

      // 第二批：一行是刚入过的 SN → 整批拦下，另一行也不许进库
      const dup = [rowOf(sns[1], '张三'), rowOf(`WK${stamp}D`, '张三')].join('\n');
      await t.fill('/inbound', '在这里按', dup);
      await t.page.waitForTimeout(700);
      // 这一次 400 **就是**要验的行为（整批拒收），但走查那条"写请求不许 4xx"的判据分不清
      // "被拒是对的"和"界面发了个坏请求"，所以先登记 —— 不登记它会被记成一条问题
      t.planReject?.('POST', /\/inbound\/batch/);
      await t.tap('/inbound', '批量入库');
      await t.page.waitForTimeout(1800);
      if (!(await t.page.getByText('一台都没有入库').count())) t.fail('重复那批没被整批拦下（界面没报"一台都没有入库"）');
      if ((await t.api(`/stock/serials?sn=WK${stamp}D`))?.items?.length) t.fail('整批拦下，可那台没重复的还是进了库');
      if (((await t.api('/inbound?pageSize=1'))?.total ?? 0) !== ordersBefore + 1) t.fail('被拦下的那批仍然建了单');

      // 换一批干净数据之后，上一批的预检错误必须消失、按钮必须重新可点。
      // 他实机报的就是这条：`rowErrors` 原来只在下次提交时才重置，于是红框挂在屏幕上
      // 写着上一批的 SN，而按钮的禁用条件包含它 —— 新数据看着"不能录入"。
      await t.fill('/inbound', '在这里按', [rowOf(`WK${stamp}E`, '王五'), rowOf(`WK${stamp}F`, '王五')].join('\n'));
      await t.page.waitForTimeout(800);
      if ((await t.page.getByText('一台都没有入库').count()) > 0) {
        t.fail('换了数据之后，上一批的预检红框还挂在界面上');
      }
      if (!(await t.page.getByRole('button', { name: /批量入库/ }).isEnabled())) {
        t.fail('换了干净数据，「批量入库」仍然是禁用态 —— 看起来不能录入');
      }

      // 收尾：撤销这张批量单，别把三台机器留在演示库里影响后面的台数断言。
      // **必须断言撤销真的成功了**：上一版没断言，撤销没生效也没人知道，
      // 于是三台机器留在库里，后面进大屏的流程把它们那个机型格子登记成"没人点过"——
      // 表现是棘轮红，根因在这里（红在别处、病在这一条）
      if (newest?.id) await t.apiPost(`/inbound/${newest.id}/cancel`, {});
      // 断言落在**结果**上而不是 HTTP 码：`t.apiPost` 回的是响应体，
      // 上一版写 `cancelled.status >= 400` 等于永远不成立（拿到的是单据状态字符串），
      // 撤销被 409 拒了也看不见 —— 于是三台机器留在库里，红的是别处的台账
      const gone = await until(async () => ((await t.api(`/stock/serials?sn=${sns[0]}`))?.items ?? []).length === 0);
      if (!gone) {
        const nowOrder = ((await t.api(`/inbound?q=${encodeURIComponent(newest?.orderNo ?? '')}`))?.items ?? [])[0];
        t.fail(`收尾撤销没生效：${sns[0]} 还在库里（单据 ${newest?.orderNo} 状态 ${nowOrder?.status}）—— 三台机器会污染后面的台数与台账`);
      }
      await t.tap('/inbound', '清空');
      return `${newest?.orderNo}：3 台入 ${cell.code} → 重复那批整批被拦 → 撤销收尾`;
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
    label: '作废过的机器在入库页必须能重新入库：不许被「已经在系统里」拦死',
    async run(t) {
      // 2026-12-22 他实测报的。后端一直允许：撤销采购入库按底线 4 把档案转 VOIDED（不删），
      // 而 `services/stock/inbound.ts` 只在 `existing.status !== 'VOIDED'` 时报重复。
      // 拦人的是入库页那句 `disabled={!!dupHit?.found}` —— 它把"档案存在"当成"重复入库"。
      // 这条流程当时不存在、接口也没有 VOIDED 重新入库的断言，所以整条链是死的却没人红。
      // 前置状态自己造，不靠演示库里"恰好有可撤销的机器"：
      // 建一张采购入库 → 确认 → 撤销 ⇒ 一台 VOIDED 档案（临时实例跑完随实例消失）。
      // 上一版是去在库清单里找现成的撤销，实测临时实例那 9 台全被后续单据挡住，
      // 于是这条流程红在工装自己的前置上，而不是红在产品上。
      const stamp = Date.now().toString(36).toUpperCase().slice(-5);
      const sn = `WKV${stamp}`;
      const prod = (await t.api('/products?pageSize=1'))?.items?.[0];
      const sc = await t.api('/stock/screen');
      const wh = (sc?.warehouses ?? [])[0];
      const room = (l) => (l.capacity == null ? Infinity : (l.capacity ?? 0) - (l.qty ?? 0));
      const loc = (sc?.locations ?? []).filter((l) => l.warehouseId === wh?.id).sort((a, b) => room(b) - room(a))[0];
      if (!prod || !wh || !loc) throw new Error('造不出前置：演示库里没有「型号 / 仓库 / 有余位的库位」');
      const made = await t.apiPost('/inbound', {
        type: 'PURCHASE',
        warehouseId: wh.id,
        locationId: loc.id,
        lines: [{ productId: prod.id, qty: 1, unitCostCents: 530000, snList: [sn] }],
      });
      if (!made?.id) throw new Error(`造前置建单失败：${JSON.stringify(made).slice(0, 160)}`);
      await t.apiPost(`/inbound/${made.id}/confirm`, {});
      await t.apiPost(`/inbound/${made.id}/cancel`, {});
      const isVoid = await until(async () => ((await t.api(`/stock/serials?sn=${sn}&status=VOIDED`))?.items?.[0]?.status === 'VOIDED'));
      if (!isVoid) throw new Error(`${sn} 建 → 确认 → 撤销之后不是 VOIDED 档案（前置造不出来，底线 4 出问题了？）`);
      const row = { sn, product: prod };

      const p = row.product ?? {};
      const dg = (v) => (String(v ?? '').match(/\d+/g) ?? []).join('+');
      const line = [
        '2026-11-24', p.name ?? '', p.cpu ?? '', p.gpu ?? '', dg(p.ram) && dg(p.disk) ? `${dg(p.ram)}+${dg(p.disk)}` : '',
        '5300', row.sn, '走查自检', '', '', '', '重新入库检查',
      ].join('\t');
      await t.goto('/inbound');
      await t.fill('/inbound', '在这里按 Ctrl+V 粘贴', line);
      // 必须选库位：单机入库不选格子时提交是走不下去的（label-shot 也是这么走的）。
      // 上一版漏了这一步，症状长得像"点了确认入库没反应"，其实是表单没填完。
      await t.tapCell('/inbound', `库位 ${loc.code}`);
      const body = () => t.page.locator('body').innerText();

      // 先等"这是一份作废档案"出现 —— 它同时是"查重确实跑完了"的证据。
      // 顺序不能反：反过来先查"没有报错框"会在请求还没回来时就通过，等于没测。
      if (!(await until(async () => (await body()).includes('是一份作废档案')))) {
        t.fail(`粘了作废档案的序列号，界面却没说"这是一份作废档案、确认入库会把它重新启用"（查重没跑或口径没分）`);
      }
      // ① 不能再报"已经在系统里"——那是把复活当成重复
      const dupText = await body();
      if (dupText.includes('已经在系统里')) {
        t.fail(`作废档案仍被报成「已经在系统里」，机器入不进来（界面比后端严 = 这台实物从此没法再入库）`);
      }
      // ③ 那颗按钮必须可点（缺陷就长在这：disabled 条件里带着 dupHit.found）
      const submit = t.page.getByRole('button', { name: '确认入库' }).first();
      if (await submit.isDisabled()) {
        t.fail(`「确认入库」是禁用状态 —— 作废过的机器在界面上被锁死了（后端其实允许）`);
        return null;
      }
      // 点之前先把表单里那几格的值抄下来：真出问题时"哪一格是空的"比"没生效"有用得多
      const fieldDump = async () => {
        const dump = await t.page.evaluate(() =>
          [...document.querySelectorAll('.ant-form-item')]
            .map((it) => {
              const lab = it.querySelector('label')?.textContent?.trim() ?? '?';
              const inp = it.querySelector('input, textarea');
              const err = it.querySelector('.ant-form-item-explain-error')?.textContent?.trim() ?? '';
              return `${lab}=${inp?.value ?? ''}${err ? `（${err}）` : ''}`;
            })
            .join(' | '),
        );
        return String(dump ?? '').slice(0, 420);
      };
      const before = await fieldDump();
      await t.tap('/inbound', '确认入库');
      const back = await until(async () => ((await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0]?.status === 'IN_STOCK'));
      if (!back) {
        const now = (await t.api(`/stock/serials?sn=${row.sn}&status=VOIDED`))?.items?.[0]?.status;
        const toast = await t.toastText?.().catch(() => '');
        const after = await fieldDump();
        t.fail(
          `界面上点了确认入库，接口里 ${row.sn} 却还是 ${now}｜提示「${toast || '无'}」｜点之前表单「${before}」｜点之后表单「${after}」`,
        );
        return null;
      }
      const verify = await t.api('/stock/verify');
      if (!verify?.ok) t.fail(`重新入库之后对账不平：${JSON.stringify(verify?.issues ?? []).slice(0, 160)}`);

      // 清场：撤掉这张新单，让那台机器回到 VOIDED（别把自检造的态留在演示库里）
      const newNo = (await t.api(`/stock/serials?sn=${row.sn}`))?.items?.[0]?.inboundOrderNo;
      const newOid = newNo ? (await t.api(`/inbound?q=${encodeURIComponent(newNo)}`))?.items?.[0]?.id : null;
      if (newOid) await t.apiPost(`/inbound/${newOid}/cancel`, {});
      return `${row.sn}：撤销成 VOIDED → 入库页不再拦（说得出"是一份作废档案"）→ 确认入库可点 → 真回到在库 → 对账平${newOid ? ' → 已清场' : ''}`;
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
  {
    page: '/query',
    role: 'WAREHOUSE',
    tier: 'full',
    why: '逐页横切（含造 21 张单据再撤销，见 `seedInStockBulk`）：每条流程实测 39 秒，两条一共。'
      + '分页本身的行为网在 `test:ui` 的 pagination-size 那一步（验的是界面自己发出的 page/pageSize），'
      + '这一条补的是**另外几页各自的 setPage/setPageSize 接线**',
    label: '每一页的分页器（仓管能进的那些页）：下一页 → 页 1 → 上一页都要真的换一批行，「每页条数」也要真的换页大小',
    async run(t) {
      // **先造够一页的数据再翻页**：自检用的演示库很小（实测 /query 只有 9 台在库、
      // /history 5 条），20 条/页之下所有页面都只有一页 —— 那样这条流程只会一直"跳过"，
      // 判据绿着却什么都没测（同一个坑在 `test:demo-data` 那节写过：形状不对的演示库
      // 会让所有围绕它的验证变成假绿）。造 25 台一张单，翻完页再撤销 —— 撤销是反向冲销，
      // SN 转 VOIDED 不删档案（底线 4），所以对账仍然平。
      const undo = await seedInStockBulk(t, 21);
      // 草稿也要造：`/inbound` 的待确认列表在临时实例里本来是空的（表空 → 横扫跳过这一页），
      // 那 P1-30 补的分页与「每页条数」就一次都没被真点过
      const undoDrafts = await seedDrafts(t, 21);
      try {
        return await pagerSweep(t, pagesForRole(t.role));
      } finally {
        await undoDrafts();
        await undo();
      }
    },
  },
  {
    page: '/users',
    role: 'ADMIN',
    tier: 'full',
    why: '上一条的同一段代码，只是范围换成**仓管进不去的那几页**（账号管理 / 系统设置）。'
      + '不分两条的话，那两页的「每页条数」永远没人点、会作为新键卡在棘轮上；'
      + '两条合起来实测 40 秒，都只在发版前跑',
    label: '每一页的分页器（只有 admin 进得去的页）：同一套翻页与改条数判据',
    async run(t) {
      const wh = new Set(pagesForRole('WAREHOUSE').map((n) => n.key));
      // 这两页（账号管理 / 系统设置的审计）本来就几行，不要求它们翻得动页 ——
      // 这一条的存在只为了一件事：**那两页的「每页条数」也得有人真点过**，
      // 否则它会作为"新冒出来没人碰过的控件"卡在棘轮上（而那张账是工装欠的，不是产品的）
      return pagerSweep(t, readNav().filter((n) => !wh.has(n.key)), { minSized: 1, minFlipped: 0 });
    },
  },
  {
    page: '/screen',
    role: 'WAREHOUSE',
    label: '大屏每个格子都点得开：库位格的明细必须是那一格的机器，机型格必须跳到机型统计',
    async run(t) {
      // 大屏是仓管核对库存的第一屏，这些格子是全站唯一"从台数点进明细"的入口（`<div role="button">`）。
      // 二十来个格子共用一个 `onSelect`，但**传进去的是各自那一格** —— 传错一个参数就是
      // "点 A 格看到 B 格的货"，而接口回归完全看不出来（后端每个库位都是对的）。
      // 真值一律取接口，格子上的台数、弹窗的行数、"只列出前 N 台"那条提示三方对齐。
      const data = await t.api('/stock/screen');
      const byCode = new Map((data?.locations ?? []).map((l) => [l.code, l]));
      if (byCode.size < 6) throw new Error(`/stock/screen 只给了 ${byCode.size} 个库位，这条流程等于没测`);
      await t.goto('/screen');
      const items = await t.observe('/screen');
      const cells = items.filter((i) => i.kind === '可点格子' && i.label.startsWith('库位'));
      if (cells.length < 6) throw new Error(`大屏上只扫到 ${cells.length} 个库位格（台账瞎了？还是这一屏不画格子了）`);
      let ok = 0;
      const unmatched = [];
      for (const c of cells) {
        const code = c.label.replace(/^库位\s*/, '').split(/\s/)[0];
        const l = byCode.get(code);
        if (!l) { unmatched.push(code); continue; }
        const shownQty = Number((c.label.match(/，(\d+)\s*台/) ?? [])[1] ?? '');
        if (Number.isFinite(shownQty) && shownQty !== l.qty) {
          t.fail(`${code} 格子上写着 ${shownQty} 台，接口给的是 ${l.qty} 台`);
        }
        await t.tapCell('/screen', code);
        const modal = t.page.locator('.ant-modal').last();
        await modal.waitFor({ timeout: 15_000 }).catch(() => undefined);
        if ((await modal.count()) === 0) { t.fail(`点 ${code} 那一格没弹出明细弹窗`); continue; }
        const title = (await modal.locator('.ant-modal-title').innerText().catch(() => '')).replace(/\s+/g, '');
        if (!title.includes(code.replace(/\s+/g, ''))) {
          t.fail(`点 ${code} 弹出的明细标题是「${title}」—— 明细串到别的库位了`);
        } else {
          // 与界面同一个 pageSize（`useScreenState.tsx:31` 的 `LOCATION_ROWS` 就是 200），
          // 否则"行数对不上"会是工装造成的，不是产品的
          const truth = await t.api(`/stock/serials?locationId=${l.id}&pageSize=200`);
          const rows = await modal.locator('.ant-table-row').count();
          const list = truth?.items ?? [];
          if (rows !== list.length) t.fail(`${code} 的明细表画了 ${rows} 行，接口给 ${list.length} 行`);
          if (list.length && !(await until(async () => (await modal.innerText()).includes(list[0].sn)))) {
            t.fail(`${code} 的明细里没有接口给的这台 ${list[0].sn}`);
          }
          if ((truth?.total ?? 0) > list.length && (await modal.locator('.ant-alert').count()) === 0) {
            t.fail(`${code} 共 ${truth?.total} 台、只列了 ${list.length} 台，界面上却没有"只列出前 N 台"那条提示`
              + '（仓管会把"就这几台"读成"这个库位就这些货"）');
          }
          if (!list.length && !(await modal.innerText()).includes('这个库位目前是空的')) {
            t.fail(`${code} 是个空库位，明细却没写"目前是空的"（那个分支和"取数失败"必须分开）`);
          }
          ok += 1;
        }
        await modal.locator('.ant-modal-close').first().click().catch(() => undefined);
        await t.waitForOverlayGone();
      }
      if (unmatched.length) {
        t.fail(`${unmatched.length} 个格子在大屏上有、接口里没有：${unmatched.slice(0, 5).join(' ')}`);
      }
      if (ok < 6) t.fail(`只有 ${ok} 个库位格验到明细（扫到 ${cells.length} 格）`);

      // 机型格子是另一段代码：它不弹窗，整块 `navigate('/models')`，而且**没有 aria-label**
      //（库位格有），所以台账靠可见文本命名它 —— 点它必须走 `tapTextCell`。
      const modelCells = (await t.observe('/screen')).filter((i) => i.kind === '可点格子' && i.label.startsWith('机型 '));
      let jumped = 0;
      for (const c of modelCells) {
        await t.goto('/screen');
        // 走 `tapCell`（按 aria-label）而不是 `tapTextCell`（按可见文本）：
        // 这一格的可见文本是"型号名 + 台数"两段拼起来的，黏在一起读不出边界，
        // 台账键会随台数变化（`…Gen 124` 其实是 Gen 12 那款有 4 台）—— 键名跟着数据漂，
        // 棘轮就会红在"冒出没人点过的机型格"上，而那既不是回归也不是欠账。
        // 现在 aria-label 写全了，键名归一成 `机型 X · 在库 N 台`
        await t.tapCell('/screen', c.label);
        await t.page.waitForURL(/\/models/, { timeout: 15_000 }).catch(() => undefined);
        if (!t.page.url().includes('/models')) t.fail(`点机型格「${c.label}」没跳到机型统计（当前 ${t.page.url()}）`);
        else jumped += 1;
      }
      if (modelCells.length && jumped < modelCells.length) {
        t.fail(`${modelCells.length} 个机型格子里只有 ${jumped} 个真跳到了机型统计`);
      }
      return `${ok}/${cells.length} 个库位格明细对得上；${jumped}/${modelCells.length} 个机型格跳到机型统计`;
    },
  },
  {
    page: '/locations',
    role: 'WAREHOUSE',
    tier: 'full',
    why: '逐格横切：十来个格子每个点一次再读右侧卡。和大屏那条走的是同一个判据形状，'
      + '大屏那一屏（仓管核对库存的第一屏）留在快档，这一页挪到发版前',
    label: '库位总览逐格选中：右侧明细卡的标题与台数必须跟着换成那一格',
    async run(t) {
      // 与大屏那条是同一类判据、不同一段代码：这里的 `onSelect(l.id)` 只换 `activeId`，
      // 右侧卡片的标题是 `库位 ${active.code}`。串位的症状比大屏更麻烦 ——
      // 这一页是能动手移位的，"点 B 格、照着 A 格的清单搬家"会移错货。
      await t.goto('/locations');
      await t.tapTab('/locations', '库位总览');
      const data = await t.api('/stock/screen');
      const byCode = new Map((data?.locations ?? []).map((l) => [l.code, l]));
      const cells = (await t.observe('/locations')).filter((i) => i.kind === '可点格子' && i.label.startsWith('库位'));
      if (cells.length < 6) throw new Error(`库位总览只扫到 ${cells.length} 个格子，这条流程等于没测`);
      let ok = 0;
      for (const c of cells) {
        const code = c.label.replace(/^库位\s*/, '').split(/\s/)[0];
        const l = byCode.get(code);
        if (!l) { t.fail(`库位总览画了 ${code} 这一格，接口 /stock/screen 里却没有`); continue; }
        await t.tapCell('/locations', code);
        const card = t.page.locator('.ant-card').filter({ hasText: `库位 ${code}` }).first();
        if (!(await until(async () => (await card.count()) > 0, { timeout: 8_000 }))) {
          t.fail(`点 ${code} 之后右侧没有出现标题「库位 ${code}」的明细卡（选中的还是上一格？）`);
          continue;
        }
        const truth = await t.api(`/stock/serials?locationId=${l.id}&pageSize=200`);
        const first = (truth?.items ?? [])[0];
        if (first && !(await until(async () => ((await card.innerText()).includes(first.sn)), { timeout: 8_000 }))) {
          t.fail(`点 ${code} 之后明细卡里没有接口给的第一台 ${first.sn}（卡片画的还是上一格？）`);
        } else if (!first && l.qty) {
          t.fail(`${code} 的格子上写着 ${l.qty} 台，按 locationId 查却一台都没有`);
        }
        ok += 1;
      }
      if (ok < 6) t.fail(`库位总览只验了 ${ok} 格（扫到 ${cells.length} 格）`);
      return `${ok} 格点得开，标题与台数都跟着换`;
    },
  },
  {
    page: '/inbound',
    // 0.2.1 起「允许不指定库位」是服务器上的全局设置，写权限 `setting:write` ——
    // 仓管在这一页只看到状态标签，能给开关的是管理员/主管。所以这条流程换 ADMIN 跑。
    role: 'ADMIN',
    label: '批量核对表满一页要真能翻页；「允许不指定库位」开关点得动、说清后果、关回去',
    async run(t) {
      // 这两件控件都是 0.2.0 加进来的，界面上看得见、**没有一条自检点过**（走查棘轮报出来的）：
      // 核对表的分页是"粘 500 行能不能看到第 21 行之后"的答案，那个开关是"未归位入库"这条路的闸门。
      // 这一条只看不提交：翻页验的是解析出来的表，开关验的是那句说明。
      const TAB = String.fromCharCode(9);
      const LF = String.fromCharCode(10);
      const seed = (await t.api('/stock/serials?pageSize=1'))?.items?.[0]?.product;
      if (!seed?.name) throw new Error('演示库里没有可复用的型号，这一条构造不出来');
      const stripG = (v) => (/^[0-9]+G$/.test(String(v ?? '')) ? String(v).slice(0, -1) : String(v ?? ''));
      const memCell = [stripG(seed.ram), stripG(seed.disk)].filter(Boolean).join('+');
      const gpuCell = seed.gpu && seed.gpu !== '核显' ? seed.gpu : '';
      const stamp = Date.now().toString(36).toUpperCase().slice(-4);
      const snOf = (i) => `PG${stamp}${String(i).padStart(2, '0')}`;
      const rows = Array.from({ length: 21 }, (_, i) => [
        '2026-12-21', seed.name, seed.cpu ?? '', gpuCell, memCell, '3000', snOf(i), '张三', '', '', '', '翻页自检',
      ].join(TAB));

      await t.goto('/inbound');
      await t.fill('/inbound', '在这里按', rows.join(LF));
      const table = t.page.locator('.ant-card', { hasText: '批量核对' }).locator('.ant-table-tbody').first();
      if (!(await until(async () => (await table.locator('.ant-table-row').count()) > 0))) {
        throw new Error('粘了 21 行，界面却没画出批量核对表');
      }
      const perPage = await table.locator('.ant-table-row').count();
      if (perPage !== 20) t.fail(`核对表一页应是 20 行，实际 ${perPage} 行`);
      const top = async () => (await table.locator('.ant-table-row').first().innerText()).replace(/\s+/g, ' ');
      const page1 = await top();
      if (!page1.includes(snOf(0))) t.fail(`核对表第一行不是粘贴的第一台：${page1.slice(0, 80)}`);

      await t.tapCell('/inbound', '下一页');
      const page2 = await top();
      if (page2 === page1) t.fail('点「下一页」之后第一行没换（分页器只是长得像能点）');
      if (!page2.includes(snOf(20))) t.fail(`第 2 页第一行应是第 21 台 ${snOf(20)}：${page2.slice(0, 80)}`);
      await t.tapCell('/inbound', '上一页');
      if (!(await top()).includes(snOf(0))) t.fail('点「上一页」没回到第一页');
      // 页码格本身也要点一次：`下一页 / 上一页 / 页 N` 在台账里是三个不同的控件，
      // 点过前两个不等于第三个"覆盖到了"（键名已按 `页 N` 归一，第几页都是同一个控件）
      await t.tapCell('/inbound', '下一页');
      if ((await top()) !== page2) t.fail('第二次点「下一页」没回到第 2 页');
      await t.tapCell('/inbound', '页 1');
      if (!(await top()).includes(snOf(0))) t.fail('点页码格「1」没回到第一页');

      // 开关：点下去要**当场说清后果**，再点回来（它存 localStorage，留着会影响后面的流程）
      const hint = () =>
        t.page.locator('text=/默认必须先选一格|没选库位也能入库/').first().innerText().catch(() => '');
      const before = await hint();
      if (!before.includes('默认必须先选一格')) t.fail(`开关默认关着，说明却不是"必须先选一格"：${before.slice(0, 60)}`);
      await t.tapSwitch('/inbound', '允许不指定库位');
      const on = await hint();
      if (!on.includes('没选库位也能入库')) t.fail(`打开开关后说明没跟着变：${on.slice(0, 60)}`);
      await t.tapSwitch('/inbound', '允许不指定库位');
      const off = await hint();
      if (!off.includes('默认必须先选一格')) t.fail(`关回去之后说明没变回来：${off.slice(0, 60)}`);

      await t.fill('/inbound', '在这里按', '');
      return `21 行 → 每页 ${perPage} 行 → 下一页到第 21 台 → 上一页回位；开关开→关各一次，说明跟着翻`;
    },
  },  {
    page: '/history',
    role: 'WAREHOUSE',
    label: '出入库记录的「列」开关：勾掉几列表头就少几列、刷新仍保持、全部显示能还原',
    async run(t) {
      // 这一条管"所见"那一半：导出的跟随由 test:api + unit 钉，界面这边没人验过；
      // 而那颗按钮与它弹出的勾选面板，在加进来之前是"界面看得见、没有一条自检点过"。
      const heads = async () => (await t.page.locator('.ant-table-thead th').allInnerTexts()).filter(Boolean);
      await t.goto('/history');
      const before = await heads();
      if (before.length < 14) throw new Error(`流水表只有 ${before.length} 列，这一条等于没测`);
      await t.tap('/history', '列');
      const pop = t.page.locator('.ant-popover:not(.ant-popover-hidden)').first();
      await pop.waitFor({ timeout: 20_000 });
      const n = await pop.locator('.ant-checkbox-wrapper').count();
      // 14 = 界面 14 列去掉锁定的「操作时间」「序列号」= 12，再加 0.2.1 补进来的
      // 「业务日期」「往来单位」（它们只在导出里出现，面板中标着「仅导出」）
      if (n !== 14) {
        t.fail(`勾选面板应有 14 个可勾的列（12 个界面列 + 2 个仅导出列），实际 ${n} 个`);
      }
      for (const label of ['状态', '备注']) {
        await pop.locator('.ant-checkbox-wrapper', { hasText: label }).first().click({ timeout: 10_000 });
        await t.page.waitForTimeout(500);
      }
      const after = await heads();
      if (after.includes('状态') || after.includes('备注')) t.fail(`勾掉之后表头里还有它们：${after.join('|')}`);
      if (after.length !== before.length - 2) t.fail(`表头应从 ${before.length} 列降到 ${before.length - 2}，实际 ${after.length}`);
      const btn = await t.page.getByRole('button', { name: /列/ }).first().innerText();
      if (!btn.includes('已藏 2 个')) t.fail(`按钮没说清藏了几列：「${btn.replace(/\s+/g, '')}」`);

      // 选择存这台浏览器：刷新之后必须还藏着，否则"记这台浏览器"那句话是假的
      await t.goto('/history');
      if ((await heads()).includes('状态')) t.fail('刷新之后藏掉的列又回来了（localStorage 没生效？）');

      // 还原：不还原会让后面的流程在"少两列"的界面上跑，也会把这条变成一次性副作用
      await t.tap('/history', '列');
      const pop2 = t.page.locator('.ant-popover:not(.ant-popover-hidden)').first();
      await pop2.waitFor({ timeout: 20_000 });
      // 走 `tapOverlay` 而不是裸 click：这颗按钮以前被点了却从不记账，
      // 于是它一旦进入台账扫描就成了"没人操作过的控件"（红的是工装漏记，不是界面缺功能）
      await t.tapOverlay('/history', '全部显示');
      await t.page.waitForTimeout(700);
      const back = await heads();
      if (back.length !== before.length) t.fail(`点「全部显示」之后是 ${back.length} 列，应回到 ${before.length}`);
      await t.page.keyboard.press('Escape');
      await t.waitForOverlayGone();
      return `${before.length} 列 → 勾掉状态/备注 → ${after.length} 列（按钮写「已藏 2 个」）→ 刷新仍保持 → 全部显示还原`;
    },
  },

  {
    page: '/history',
    role: 'WAREHOUSE',
    label: '出入库记录的「批量序列号」：粘一列只列命中的那几台，清空之后恢复原样',
    async run(t) {
      // 这一条是 0.2.1 加那个框时欠下的：接口那边 9 条断言都绿，界面上却没有任何自检往框里写过东西。
      const d = await t.api('/stock/serials?status=IN_STOCK&pageSize=3');
      const sns = (d?.items ?? []).map((r) => r.sn).filter(Boolean);
      if (sns.length < 3) throw new Error(`临时实例里在库机器不足 3 台（拿到 ${sns.length}），这一条等于没测`);

      const rowsNow = async () => (await t.page.locator('.ant-table-tbody tr.ant-table-row').count());
      await t.goto('/history');
      const allRows = await rowsNow();
      if (allRows < 3) throw new Error(`出入库记录首屏只有 ${allRows} 行，证明不了"过滤真的生效"`);

      // 填完必须点「查询」：这一格故意不参与"一改即查"（几百个号每按一次键就发一遍大查询）
      await t.fill('/history', '粘贴一列序列号', sns.join('\n'));
      await t.tap('/history', '查询');
      const hinted = await until(async () => {
        // 空白必须归一化再比：那句文案是「按 <b class="wms-num">3</b> 个序列号查」，
        // 而 `innerText` 会在数字两侧多吐一个空格（实测本轮：行数和接口条数都对上了，
        // 只有这一句判据红 —— 红的是断言的写法，不是界面）。
        const txt = (await t.page.locator('.ant-card').first().innerText()).replace(/\s+/g, '');
        return txt.includes(`按${sns.length}个序列号查`);
      });
      if (!hinted) t.fail(`粘了 ${sns.length} 个号，界面那句"按 ${sns.length} 个序列号查"没出现`);

      // 真值从接口拿：界面上的行数必须等于接口按同一批号查出来的条数
      const truth = await t.api(`/history?page=1&pageSize=20&sns=${encodeURIComponent(sns.join(','))}`);
      if (!truth?.total) t.fail(`接口按这 ${sns.length} 个号查不到任何流水（演示库的形状变了？）`);
      const rowsTxt = await t.page.locator('.ant-table-tbody tr.ant-table-row').allInnerTexts();
      if (rowsTxt.length !== Math.min(truth.total, 20)) {
        t.fail(`界面 ${rowsTxt.length} 行，接口说 ${truth.total} 条（每页 20）—— 两边口径不一致`);
      }
      const stray = rowsTxt.filter((r) => !sns.some((s) => r.includes(s)));
      if (stray.length) t.fail(`过滤后的表里冒出 ${stray.length} 行没粘贴过的机器：${stray[0].replace(/\s+/g, ' ').slice(0, 60)}`);

      // 还原：不把这一格清掉，后面的流程就都跑在"只剩几行"的界面上
      await t.fill('/history', '粘贴一列序列号', '');
      await t.tap('/history', '查询');
      const back = await until(async () => (await rowsNow()) === allRows);
      if (!back) t.fail(`清掉序列号之后没恢复原样（现在 ${await rowsNow()} 行，原本 ${allRows} 行）`);
      return `粘 ${sns.length} 个号 → 界面 ${rowsTxt.length} 行 = 接口 ${truth.total} 条 → 清空恢复 ${allRows} 行`;
    },
  },

  {
    page: '/outbound',
    role: 'WAREHOUSE',
    label: '出库客户下拉里直接打一个档案里没有的名字：候选冒出「＋ 新建客户」，选完框里显示的是这个名字，且档案此刻还没建',
    async run(t) {
      const name = `走查新建客户${Date.now() % 1_000_000}`;
      const partners = async () => {
        const d = await t.api('/partners?pageSize=500');
        return d?.items ?? d ?? [];
      };
      await t.goto('/outbound');
      if ((await partners()).some((p) => p.name === name)) {
        throw new Error(`演示库里已经有「${name}」，这条流程"档案里没有"的前提不成立`);
      }
      await t.typeSelectOption('/outbound', '出库客户', name, '＋ 新建客户');
      // 选中之后框里必须还看得见这单发给谁 —— 早先的实现把 partnerId 清成空，
      // 于是框回落到「选择客户」，人以为没选中（2026-12-22 这条流程第一次跑就抓到了）
      const shown = await t.selectValue('/outbound', '出库客户');
      if (!shown.includes(name)) {
        t.fail(`选了「＋ 新建客户」之后下拉里显示的是「${shown.slice(0, 40)}」，没带上新输入的名字`);
      }
      // 另一半：档案要等到确认出库那一刻、在同一个写事务里建（分两步会留下孤儿客户）
      if ((await partners()).some((p) => p.name === name)) {
        t.fail(`还没确认出库就把客户「${name}」建出来了 —— 建档案应当落在出库那笔事务里`);
      }
      return `打「${name}」→ 候选出现 → 选中后框里显示「${shown.slice(0, 24)}」→ 客户档案未创建`;
    },
  },

  {
    page: '/history',
    role: 'WAREHOUSE',
    label: '改一次档案 → 出入库记录里出现「库内操作」那一行 → 点「查档案」落到单据中心并自动查出这台',
    async run(t) {
      // 这一条管的是"改档案这件事在核对入口看得见"。以前它只住在单据中心，
      // 日常翻出入库记录的人看不见；界面层也一条判据都没有。
      const picked = await pickInStock(t);
      const sn = picked.sn;
      const stamp = Date.now().toString(36);
      // 只改备注：改配置五项会顺手新建一份型号档案，走查不该在演示库里留垃圾型号；
      // 而"改任何字段都算一条"正是要验的口径
      const edit = await t.apiPost(`/stock/serial/${encodeURIComponent(sn)}/edit`, {
        remark: `走查改档案 ${stamp}`,
        reason: '走查：出入库记录要能看到这次修改',
      });
      if (!edit?.batch) throw new Error(`改档案没落批次（返回 ${JSON.stringify(edit).slice(0, 120)}），这一条走不下去`);

      await t.goto('/history');
      await t.fill('/history', '粘贴一列序列号', sn);
      await t.tap('/history', '查询');
      // `until()` 返回的是**成不成立**（布尔），不是那行文本 —— 直接把它的返回值当字符串用会
      // 炸在 `.replace` 上（本轮第一次跑就是这么红的，症状还是"查档案没人点过"，看着像界面问题）
      let rowText = '';
      const shown = await until(async () => {
        const rows = await t.page.locator('.ant-table-tbody tr.ant-table-row').allInnerTexts();
        rowText = rows.find((r) => r.includes(sn) && r.includes('修改档案')) ?? '';
        return rowText.length > 0;
      });
      if (!shown) {
        const seen = (await t.page.locator('.ant-table-tbody tr.ant-table-row').allInnerTexts())
          .map((r) => r.replace(/\s+/g, ' ').slice(0, 70));
        t.fail(`改了档案，出入库记录里却没有那一行｜界面行：${seen.join(' ／ ') || '（表是空的）'}`);
      } else if (!rowText.replace(/\s+/g, '').includes('库内')) {
        t.fail(`那一行的方向没写「库内」：${rowText.replace(/\s+/g, ' ').slice(0, 80)}`);
      }

      await t.tap('/history', '查档案');
      if (!t.page.url().includes('/machine')) t.fail(`点「查档案」之后停在 ${t.page.url()}，应落到单据中心 /machine`);
      const landed = await until(async () => (await t.page.locator('body').innerText()).includes(sn));
      if (!landed) t.fail(`落到单据中心了，但没自动查出这台 ${sn}（带 sn 那一步没生效？）`);

      // 收尾：退回那次修改，别在演示库里留一条假备注
      await t.apiPost(`/stock/serial/${encodeURIComponent(sn)}/edit/${encodeURIComponent(edit.batch)}/undo`, {});
      return `改备注（批次 ${edit.batch}）→ 记录里出现「库内 / 修改档案」那一行 → 「查档案」落到 /machine 并自动查出 ${sn} → 已退回`;
    },
  },

  {
    page: '/inbound',
    role: 'WAREHOUSE',
    label: '连扫收回：扫已售机器 → 一次生成一张退货单、未归位要当面说清、撤销后回到已售',
    async run(t) {
      const sold = await t.api('/stock/serials?status=SOLD&pageSize=2');
      const sns = (sold?.items ?? []).map((x) => x.sn).filter(Boolean);
      if (!sns.length) throw new Error('演示库里没有「已售」机器，连扫收回这条走不下去');

      await t.goto('/inbound');
      await t.tap('/inbound', '客户退货入库');
      // Segmented 的选项是 div，不在台账扫描范围里 → 直接点 DOM（要验的是切过去之后那条路能用）
      await t.page.locator('.ant-modal .ant-segmented-item', { hasText: '连扫收回' }).first().click({ timeout: 20_000 });
      await t.page.waitForTimeout(700);
      await t.fill('/inbound', '每行一个序列号', sns.join('\n'));

      const counted = await until(async () => {
        const txt = (await t.page.locator('.ant-modal').innerText()).replace(/\s+/g, '');
        return txt.includes(`已识别${sns.length}个号`);
      });
      if (!counted) {
        const txt = (await t.page.locator('.ant-modal').innerText()).replace(/\s+/g, ' ').slice(0, 160);
        t.fail(`扫了 ${sns.length} 个号，弹窗没写「已识别 ${sns.length} 个号」：${txt}`);
      }
      const listed = await t.page.locator('.ant-modal .ant-table-tbody tr.ant-table-row').count();
      if (listed !== sns.length) t.fail(`逐台清单应有 ${sns.length} 行，实际 ${listed} 行`);

      await t.tapModal('/inbound', `收回 ${sns.length} 台`);
      const done = await until(async () => {
        const txt = (await t.page.locator('.ant-modal').innerText()).replace(/\s+/g, ' ');
        return txt.includes('已收回') && txt.includes('单号');
      });
      const modalText = (await t.page.locator('.ant-modal').innerText()).replace(/\s+/g, ' ');
      if (!done) t.fail(`提交后没看到"已收回 N 台，单号 …"：${modalText.slice(0, 200)}`);
      // 没选库位时必须当面说"未归位"，否则人会以为已经上架了
      if (!modalText.replace(/\s+/g, '').includes('未归位')) {
        t.fail(`没选库位收回，成功提示里没说这批未归位：${modalText.slice(0, 200)}`);
      }

      /** 第一轮生成的那张单，收尾要撤掉 */
      const firstOrder = (await t.api('/inbound?type=RETURN&pageSize=1'))?.items?.[0];
      if ((await t.api(`/inbound/${firstOrder?.id}`))?.lines?.length !== sns.length) {
        t.fail(`单上明细 ${(await t.api(`/inbound/${firstOrder?.id}`))?.lines?.length} 行 ≠ 扫的 ${sns.length} 台`);
      }
      await t.apiPost(`/inbound/${firstOrder?.id}/cancel`, {});

      // 第二轮：选库位 + 填经手人与备注。这三格是新弹窗的一部分，
      // 不点就会被台账棘轮红出来（而它们确实该被点：那是人日常要填的东西）
      await t.tapModal('/inbound', '再扫一批');
      await t.fill('/inbound', '每行一个序列号', sns.join('\n'));
      await until(async () => (await t.page.locator('.ant-modal .ant-table-tbody tr.ant-table-row').count()) === sns.length);
      await t.pickOptionNth('/inbound', '放到哪个库位', 0);
      await t.fill('/inbound', '谁收的这批机器', '走查仓管');
      await t.fill('/inbound', '退货批次、原单据号等', '走查连扫第二批');
      await t.tapModal('/inbound', `收回 ${sns.length} 台`);
      // 轮询而不是读一次：提交到后端写完之间隔着一次排队写（SQLite 单写者），
      // 上一版这里直接读文本，读到的还是提交前的那一屏 → 把成功的界面报成缺陷
      const placed = await until(async () => {
        const txt = (await t.page.locator('.ant-modal').innerText()).replace(/\s+/g, ' ');
        return txt.includes('已全部放到') ? txt : null;
      });
      if (!placed) {
        t.fail(`选了库位收回，提示却没写"已全部放到某一格"：${(await t.page.locator('.ant-modal').innerText()).replace(/\s+/g, ' ').slice(0, 200)}`);
      }
      const secondOrder = (await t.api('/inbound?type=RETURN&pageSize=1'))?.items?.[0];
      if (secondOrder?.id && secondOrder.id !== firstOrder?.id) {
        await t.apiPost(`/inbound/${secondOrder.id}/cancel`, {});
      }

      // 两轮都撤干净之后，机器应回到已售（演示库不该被自检改动状态）
      const after = await t.api('/stock/serials?status=SOLD&pageSize=50');
      const stillSold = (after?.items ?? []).map((x) => x.sn);
      if (!sns.every((sn) => stillSold.includes(sn))) {
        t.fail(`撤销后这些号没回到已售：${sns.filter((sn) => !stillSold.includes(sn)).join('、')}`);
      }
      // 用「完成」收尾而不是按 Esc：那颗按钮是新弹窗的一部分，
      // 不点就会被台账棘轮红出来（`按钮|完 成`），而"点完成后弹窗该关掉"本身也值得验
      await t.tapModal('/inbound', '完成');
      await t.waitForOverlayGone();
      return `不选库位 → 提示写明未归位；选库位 + 经手人备注 → 提示写明已全部放到那格；点「完成」关窗；两轮都撤销后回到已售`;
    },
  },

  {
    page: '/history',
    role: 'WAREHOUSE',
    label: '两张日报表：每日入库表与每日出货表都下得来，列与接口那份口径一致',
    async run(t) {
      await t.goto('/history');
      const origin = new URL(t.page.url()).origin;
      const notes = [];
      for (const [btn, kind, head] of [['每日入库表', 'IN', '入库人'], ['每日出货表', 'OUT', '往来单位']]) {
        const dp = t.page.waitForEvent('download', { timeout: 30_000 });
        await t.tap('/history', btn);
        const dl = await dp;
        const p = await dl.path();
        const bytes = p ? fs.statSync(p).size : -1;
        if (!dl.suggestedFilename().startsWith(btn)) {
          t.fail(`「${btn}」下载的文件名是「${dl.suggestedFilename()}」（应以「${btn}」开头）`);
        }
        if (bytes <= 1000) t.fail(`「${btn}」导出 ${bytes} 字节（空表？）`);
        // 表头读接口那份 CSV：按钮说的是"这张表"，文件里就得是这张表
        const r = await t.page.request.get(`${origin}/api/history/daily?kind=${kind}`);
        const first = ((await r.text()) ?? '').split('\n')[0] ?? '';
        if (!first.replace(/^\uFEFF/, '').includes(head)) {
          t.fail(`「${btn}」的 CSV 表头里没有「${head}」：${first.slice(0, 80)}`);
        }
        notes.push(`${btn} ${bytes} 字节`);
      }
      return notes.join('；') + '；表头与接口一致';
    },
  },

  {
    page: '/history',
    role: 'WAREHOUSE',
    label: '日报表跟随隐藏列：勾掉「型号」之后那颗按钮发出去的请求带着 hidden，文件里也没有这一列',
    async run(t) {
      await t.goto('/history');
      await until(async () => (await t.page.locator('.ant-table-tbody tr.ant-table-row').count()) > 0);

      // 在界面上真勾掉一列（不是自己拼参数）—— 要验的就是"按钮有没有把这份状态带上"
      await t.tap('/history', '列');
      const pop = t.page.locator('.ant-popover:not(.ant-popover-hidden)').first();
      await pop.waitFor({ timeout: 20_000 });
      await pop.locator('.ant-checkbox-wrapper', { hasText: '型号' }).first().click({ timeout: 10_000 });
      await t.page.waitForTimeout(600);
      await t.page.keyboard.press('Escape');
      await t.waitForOverlayGone();

      // 下载走的是前端 Blob（`dl.url()` 是 blob:…，看不到参数），所以这里监听**真实请求**
      const reqP = t.page.waitForRequest((r) => r.url().includes('/api/history/daily'), { timeout: 30_000 });
      const dlP = t.page.waitForEvent('download', { timeout: 30_000 });
      await t.tap('/history', '每日入库表');
      const req = await reqP;
      await dlP;
      const url = decodeURIComponent(req.url());
      if (!url.includes('hidden=')) {
        t.fail(`「每日入库表」的请求没带 hidden：${url.slice(0, 140)}`);
      } else if (!url.includes('model')) {
        t.fail(`勾掉了「型号」，请求里的 hidden 却没有它：${url.slice(0, 160)}`);
      }
      // 文件内容里也不该有那一列（读接口那份 CSV 的同一参数，避免解析 xlsx）
      const origin = new URL(t.page.url()).origin;
      const hiddenKeys = (url.match(/hidden=([^&]*)/) ?? [])[1] ?? 'model';
      const r = await t.page.request.get(`${origin}/api/history/daily?kind=IN&hidden=${hiddenKeys}`);
      const head = ((await r.text()) ?? '').split('\n')[0] ?? '';
      if (head.replace(/^\uFEFF/, '').includes('型号')) {
        t.fail(`藏掉之后日报表头里还有「型号」：${head.slice(0, 90)}`);
      }

      // 还原：不还原会让后面的流程跑在少一列的界面上。
      // 这里**刻意不点「全部显示」** —— 那颗按钮平时藏在收起的浮层里、从不进台账，
      // 点它一次就把它暴露成"界面看得见却没人记账的新控件"，棘轮会红在它身上
      // （第一版就是这么红的）。改成把刚才那一格反选回来。
      await t.tap('/history', '列');
      const pop2 = t.page.locator('.ant-popover:not(.ant-popover-hidden)').first();
      await pop2.waitFor({ timeout: 20_000 });
      await pop2.locator('.ant-checkbox-wrapper', { hasText: '型号' }).first().click({ timeout: 10_000 });
      await t.page.waitForTimeout(700);
      await t.page.keyboard.press('Escape');
      await t.waitForOverlayGone();
      return `勾掉「型号」→ 日报请求带 hidden=${hiddenKeys} → 表头确实没有那一列 → 已还原`;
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

/**
 * 造 `orders` 张**已确认**的采购入库单（每张一台），返回把它们**全部撤销**的函数。
 *
 * 只给"界面自检需要数据形状"的流程用（目前是翻页那一条）。为什么是"多张各一台"而不是
 * "一张二十台"：翻页流程同时要撑开**两张**表，而 /query 数的是机器、/history 从 2026-12-02 起
 * 也数机器（一张 25 台的单在出入库记录里就是 25 行）—— 两种造法现在都能凑出行数，
 * 但按单造顺带把"多张单各自的分页器"也压到了，所以仍走多张各一台。
 *
 * 撤销走 `/inbound/:id/cancel`：反向冲销 + SN 转 VOIDED、**不删档案**（底线 4），
 * 所以撤完之后对账仍平、台账仍查得到这批号。库位挑有余位的那一格：演示库里有一格是
 * "正好放满"的限容货架（那是给满位拦截用的），塞进去会被容量守卫拒掉 —— 那不是 bug，
 * 但会让这条流程一直红在工装自己头上。
 */
async function seedInStockBulk(t, orders) {
  const sc = await t.api('/stock/screen');
  const wh = (sc?.warehouses ?? [])[0];
  const room = (l) => (l.capacity == null ? Infinity : (l.capacity ?? 0) - (l.qty ?? 0));
  const loc = (sc?.locations ?? [])
    .filter((l) => l.warehouseId === wh?.id)
    .sort((a, b) => room(b) - room(a))[0];
  const prod = (await t.api('/products?pageSize=1'))?.items?.[0];
  if (!wh || !loc || !prod) throw new Error('演示库里没有「仓库 / 有余位的库位 / 型号」，造不出翻页要的数据');
  if (room(loc) < orders) throw new Error(`最大余位的库位 ${loc.code} 只剩 ${room(loc)} 台空间，造不出 ${orders} 台`);
  const stamp = Date.now().toString(36).toUpperCase().slice(-4);
  const ids = [];
  for (let i = 0; i < orders; i += 1) {
    const sn = `WALKP${stamp}${String(i).padStart(3, '0')}`;
    const made = await t.apiPost('/inbound', {
      type: 'PURCHASE',
      warehouseId: wh.id,
      locationId: loc.id,
      lines: [{ productId: prod.id, qty: 1, unitCostCents: 660000, snList: [sn] }],
    });
    if (made?.status !== 'DRAFT') throw new Error(`造数入库单第 ${i + 1} 张建不出来：${JSON.stringify(made).slice(0, 140)}`);
    await t.apiPost(`/inbound/${made.id}/confirm`, {});
    ids.push(made.id);
  }
  const flipped = await until(
    async () => (((await t.api('/stock/serials?status=IN_STOCK&pageSize=1'))?.total ?? 0)) >= orders,
    { timeout: 20_000 },
  );
  if (!flipped) throw new Error(`确认了 ${orders} 张入库单之后在库数仍然不到 ${orders}（造数没落地，翻页流程等于在空库上跑）`);
  return async () => {
    for (const id of ids) {
      try {
        await t.apiPost(`/inbound/${id}/cancel`, {});
      } catch {
        /* 撤不掉留给临时库，跑完随实例一起消失；这里不抛，免得把"测出的缺陷"盖成"清理失败" */
      }
    }
  };
}

/**
 * 造 N 张**未确认**的入库草稿。草稿在界面上"看得见、造不出"（所有入口都是建单 + 确认同一事务），
 * 只能从接口留 —— 审查 P1-30 那条缺陷正是"写着共 21 张、点不着第 2 页"。
 *
 * 分页流程需要它：临时实例里没有草稿时，`/inbound` 那张待确认表永远是空表 → 横扫会跳过这一页，
 * 于是 P1-30 新加的「每页条数」作为"没人碰过的控件"卡在棘轮上（实测就是这条红）。
 * **不是你不需要它，是自检从没让它有两页可翻。**
 */
async function seedDrafts(t, n) {
  const sc = await t.api('/stock/screen');
  const wh = (sc?.warehouses ?? [])[0];
  const prod = (await t.api('/products?pageSize=1'))?.items?.[0];
  if (!wh || !prod) throw new Error('演示库里没有「仓库 / 型号」，造不出入库草稿');
  const stamp = Date.now().toString(36).toUpperCase().slice(-4);
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const made = await t.apiPost('/inbound', {
      type: 'PURCHASE',
      warehouseId: wh.id,
      lines: [{ productId: prod.id, qty: 1, unitCostCents: 660000, snList: [`WALKD${stamp}${String(i).padStart(3, '0')}`] }],
    });
    if (made?.status !== 'DRAFT') throw new Error(`造草稿第 ${i + 1} 张没建成（应 DRAFT）：${JSON.stringify(made).slice(0, 140)}`);
    ids.push(made.id);
  }
  const got = await until(async () => ((await t.api('/inbound?status=DRAFT&pageSize=1'))?.total ?? 0) >= n, { timeout: 20_000 });
  if (!got) throw new Error(`建了 ${n} 张草稿，草稿清单却读不到 ${n} 张（造数没落地，翻页流程等于在空表上跑）`);
  return async () => {
    for (const id of ids) {
      try {
        await t.apiPost(`/inbound/${id}/cancel`, {});
      } catch {
        /* 清不掉就留给临时库，跑完随实例一起消失；这里不抛，免得把"测出的缺陷"盖成"清理失败" */
      }
    }
  };
}

/**
 * 分页器横扫（`每一页的分页器` 两条流程共用一段实现，只是范围不同：
 * 仓管能进的那些页 + 只有 admin 进得去的那几页。分两条是因为 403 的那几页仓管点不到，
 * 合在一条里就得让流程换身份，而工装的一个流程只绑一个角色）。
 *
 * 为什么**先翻页、最后才改条数**（写反过一次，代价是把判据自己关掉了）：
 * 演示库里 /query 只有 23 台在库 —— 20 条/页时有 2 页，翻得动；先把条数改成 50 就变成 1 页，
 * 「下一页」当场变灰，翻页那一半就"被跳过"了，而报出来的原因看着像"这一页本来就只有一页"。
 * 改条数放在最后：单页的页（账号管理）照样能把「每页条数」记上账，棘轮不会因为多键而假红。
 *
 * 跳过的原因必须分得清：`absent`（台账里没这个键 = 工装与界面不一致）与
 * `disabled`（不足一页）和"表格是空的"是三件事，都写成"不足一页"的话，
 * 工装自己的定位问题会被读成"这些页本来就只有一页"。
 */
async function pagerSweep(t, pages, { minSized = 2, minFlipped = 2 } = {}) {
  const fp = async () => (await t.page.locator('.ant-table-row').allInnerTexts()).join('#').replace(/\s+/g, '');
  const nRows = async () => t.page.locator('.ant-table').first().locator('.ant-table-row').count();
  const totalOf = async () => Number(
    ((await t.page.locator('.ant-pagination-total-text').first().innerText().catch(() => '')) || '').replace(/[^\d]/g, ''),
  ) || 0;
  const sized = [];
  const flipped = [];
  const skipped = [];
  for (const n of pages) {
    await t.goto(n.key);
    await t.page.waitForTimeout(900);
    if ((await t.page.locator('.ant-pagination').count()) === 0) {
      skipped.push(`${n.key}（没有分页器）`);
      continue;
    }
    const total = await totalOf();
    const first = await fp();
    if (!first) { skipped.push(`${n.key}（表格是空的）`); continue; }
    const next = await t.tapPager(n.key, '下一页');
    if (next === 'ok') {
      if (!(await until(async () => (await fp()) !== first))) {
        t.fail(`${n.key} 点「下一页」之后表格还是那一批行（分页控件接的不是这份 state？）`);
        continue;
      }
      if (await t.tapPager(n.key, '页 1') !== 'ok') { t.fail(`${n.key} 在第 2 页却点不动「页 1」`); continue; }
      if (!(await until(async () => (await fp()) === first))) { t.fail(`${n.key} 点「页 1」没回到第一批行`); continue; }
      await t.tapPager(n.key, '下一页');
      await until(async () => (await fp()) !== first);
      if (await t.tapPager(n.key, '上一页') !== 'ok') { t.fail(`${n.key} 在第 2 页点不动「上一页」`); continue; }
      if (!(await until(async () => (await fp()) === first))) { t.fail(`${n.key} 点「上一页」没回到第 1 页`); continue; }
      flipped.push(n.key);
    } else if (next === 'absent') {
      t.fail(`${n.key} 有分页器，台账里却没有「下一页」这个键 —— 工装与界面不一致，不能算跳过`);
    }
    if (await t.setSize(n.key, 50) !== 'ok') {
      t.fail(`${n.key} 有分页器却没找到「每页条数」下拉`);
      continue;
    }
    const want = Math.min(total, 50);
    if (!(await until(async () => (await nRows()) === want))) {
      t.fail(`${n.key} 把每页条数改成 50 之后表格里是 ${await nRows()} 行，应为 ${want}（共 ${total} 条）`);
      continue;
    }
    sized.push(n.key);
    // 分页器里那两个折叠箭头（`向后 5 页` / `向前 5 页`）**只在页数够多时才渲染**：
    // 不点它们，它们就会作为"新冒出来没人碰过的控件"卡在棘轮上 —— 而那取决于
    // 演示库这一轮随机出多大，红得没道理。归一页码之后这是仅剩的一处随数据出现的分页键。
    const jumps = (await t.observe(n.key)).filter(
      (i) => i.kind === '可点格子' && i.inPagination && /向[前后]\s*N?\s*页/.test(i.label),
    );
    for (const j of jumps.slice(0, 2)) await t.tapPager(n.key, j.label).catch(() => undefined);
    if (next === 'disabled') skipped.push(`${n.key}（共 ${total} 条，不足一页）`);
  }
  if (sized.length < minSized) {
    t.fail(`只有 ${sized.length} 页验到「每页条数」真换了页大小（少于 ${minSized} 页 = 这一段基本没覆盖到东西）`
      + `｜跳过的：${skipped.join('、') || '无'}`);
  }
  if (flipped.length < minFlipped) {
    t.fail(`只有 ${flipped.length} 页验到翻页三键都换了一批行（少于 ${minFlipped} 页 = 翻页那半等于没跑）`
      + `｜跳过的：${skipped.join('、') || '无'}`);
  }
  return `${sized.length} 页改条数对（${sized.join(' ')}），${flipped.length} 页翻页对（${flipped.join(' ')}）`;
}

