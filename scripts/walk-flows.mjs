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
export const FLOWS = [
  {
    page: '/screen',
    role: 'ADMIN',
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
      await t.page.waitForTimeout(1200);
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
      await t.page.waitForTimeout(2500);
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
      await t.page.waitForTimeout(3000);
      const after = ((await t.api('/system/backups'))?.files ?? []).length;
      if (after <= before) t.fail(`点「立即备份」之后备份文件还是 ${after} 份（之前 ${before}），界面那句成功是空的`);
      return `备份 ${before} → ${after} 份`;
    },
  },
  {
    page: '/screen',
    role: 'ADMIN',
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
      if (me?.user?.username !== 'admin') {
        t.fail(`改密码失败之后登录态出了问题：/auth/me 的 user = ${JSON.stringify(me?.user ?? null).slice(0, 60)}`);
      }
      await t.tapModal('@header', '取 消');
      await t.waitForOverlayGone();
      return toast.slice(0, 24);
    },
  },
  {
    page: '/stocktake',
    role: 'ADMIN',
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
        t.fail(`结束后抽屉顶部没报出差异数（应盘一台都没登记，未盘到就该是 N 台）：${alertText.slice(0, 90)}`);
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
      const cleaned = await t.apiPost(`/stocktakes/${row.id}/cancel`, {});
      if (cleaned?.status !== 'CANCELLED') t.fail(`收尾没把这张自检单作废：${JSON.stringify(cleaned).slice(0, 80)}`);
      return `${row.code}：取消不结束 → 结束报差异 → 盘亏开单取消不建单 → 收尾作废`;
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
      // 「启用」这一腿留在外面：它必须先把状态筛到「已停用」才点得到（客户与仓库在这点上不同，
      // 仓库列表本来就显示已停用项）。筛选项的选择器写法与 `selectOption` 的假设不一致，
      // 硬塞进来只会得到一条 45 秒超时的假故障 —— 记在这里，不当已覆盖。
      return `${one?.code ?? id} 建 → 改名 → 停用（列表隐藏 + 接口 active=false；收尾留停用，客户没有删除接口）`;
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
