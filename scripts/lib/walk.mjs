/**
 * 「界面走查」工装层 —— 与 `ui-check.mjs` 的分工必须说清，否则会被当成第二套自检：
 *
 * - `ui-check.mjs` 是**回归网**：它知道"点哪个按钮应该发生什么"，防的是"改坏了"。
 *   它的步骤是写死的，**没写到的东西它不会去碰，也不会告诉你没碰过**。
 * - 这里是**覆盖面台账**：它把「角色 × 页面 × 页面上每一个能操作的东西」摊开，
 *   跑完必须能打印"谁被点过、谁从没被点过"，并把这份名单钉成只许变短的棘轮。
 *   防的是另一类问题：**你以为测全了，其实漏了一整个入口**（`test:label-pages` 就是
 *   选器坏了很久没人发现，因为它不在门禁里、也没人证明它跑到了东西）。
 *
 * 本文件只放"怎么开浏览器、怎么读导航表、怎么列控件、怎么记账"；
 * 场景本身在 `scripts/walkthrough.mjs`。
 */
import { launchBrowser, WAIT } from './browser.mjs';
import { checkTarget } from './instance.mjs';
import { ROLE_PERMISSIONS } from '../../src/shared/constants.ts';

/**
 * 导航表读取挪到了 `./nav.mjs`（纯静态判据不该为此拉进 playwright）。
 * 这里既 import 又 export：**`export { readNav } from './nav.mjs'` 是"转出"，不会生成本地绑定**，
 * 下面的 `pagesForRole` 就直接 ReferenceError —— 而 `npm run check` 不跑走查，
 * 这个错要到 `test:browser` 才炸（2026-11-30 挪文件时就是这么撞上的）。
 */
import { readNav } from './nav.mjs';
export { readNav };

/** 这个角色**应该**看到哪些页面（取自 shared 的 ROLE_PERMISSIONS，与菜单过滤同一份依据） */
export function pagesForRole(role) {
  const perms = ROLE_PERMISSIONS[role];
  if (!perms) throw new Error(`shared/constants.ts 里没有角色「${role}」`);
  return readNav().filter((n) => perms.includes(n.perm));
}

/**
 * 页面上"能操作的东西"清单。
 *
 * `within` 给定时只扫那几层（弹窗 / 下拉）—— 台账按「页面 × 控件」记，
 * 全站共用的弹窗（顶栏账号菜单点开的改密 / 退出确认框）必须只登记自己那一层，
 * 否则"当时停在哪个页面"的整页控件都会被记到 `@header` 名下：
 * 实测这样跑一次 `@header` 从 3 涨到 31，全是 /screen 的格子。
 *
 * 排除侧栏菜单（那是导航，不是页面控件）与顶栏（全站共用，单独走一遍）；
 * 只数**当前可见**的（隐藏的弹窗/抽屉里那些点不到，算进去会让台账永远补不完）。
 *
 * 键用 `kind|文本`：文本比 CSS 类名稳定（v6 把 `.ant-select-selector` 改成
 * `.ant-select-content` 那次，散在各处的选择器一夜之间全成 null）。
 */
export async function inventory(page, within) {
  const raw = await page.evaluate((scopeSel) => {
    const SEL = 'button, a, input, textarea, select, .ant-select, .ant-tabs-tab, .ant-switch, .ant-radio-button-wrapper, .ant-dropdown-menu-item, [role="button"]';
    const roots = scopeSel ? [...document.querySelectorAll(scopeSel)] : [document];
    const nodes = roots.flatMap((r) => [...r.querySelectorAll(SEL)]);
    const skip = (el) =>
      el.closest('.ant-menu') ||
      el.closest('.ant-layout-header') ||
      // 下拉**内部**那个 input 是组件的搜索内核，不是给人直接填的控件；
      // 但只排掉"input 且在 .ant-select 里"——`closest` 会把元素自己也算进去，
      // 写成无条件的 `el.closest('.ant-select')` 会把下拉本身一起从台账里抹掉，
      // 症状是"流程找不到「选择客户」"（这一条就是被 test:walk 自己抓出来的）
      ((el.tagName.toLowerCase() === 'input' || el.tagName.toLowerCase() === 'textarea') && el.closest('.ant-select')) ||
      // 只排掉"根本看不见"的：隐藏的弹窗 / 抽屉里的控件点不到，算进台账永远补不完。
      // 注意**不要**排掉弹窗底部的确定按钮 —— 那正是最该被记一笔的操作（第一版排掉了它，
      // 于是"建盘点单"这条流程永远扫不到「开始盘点」，症状长得像界面少了按钮）。
      !!el.closest('[style*="display: none"]') ||
      el.getAttribute('type') === 'hidden' ||
      el.getAttribute('type') === 'file' ||
      // **antd `autoSize` 的测量影子节点不进台账**。现场量的（`/history` 的「批量序列号」）：
      // 真框是 `417×34 / visibility:visible / position:relative / id=sns / 有 placeholder`，
      // 影子是 `417×12 / visibility:hidden / position:absolute / aria-hidden=true / 无 placeholder`。
      // 它只是组件用来算高度的一块像素，用户既看不见也点不到，却会因为过不了
      // "宽高 ≥4" 那一道而记成 `文本框|(无名)` —— 于是每加一个自适应文本框，
      // 台账就多一条**永远补不完**的欠账（旧基线里 /inbound /outbound /stocktake 那三条就是这么来的，
      // 加上本轮的新框会变成四条并把棘轮跑红）。
      // 按"aria-hidden 且不可见"这一对排，不按标签名或类名猜（类名会随 antd 版本漂）。
      (el.getAttribute('aria-hidden') === 'true' && getComputedStyle(el).visibility === 'hidden') ||
      // **组件自带的装饰性按钮不进台账**（清除 × / 密码眼睛 / 弹窗右上 X）。
      // 它们是 antd 自己的像素，走的是组件内部的 `onClear` / `onCancel`，不会因为我们的改动而坏；
      // 而它们的 `aria-label` 来自 antd 的 zh_CN locale（`global.clear = '清除'`），
      // 不排掉的话每个 `allowClear` 输入框都给台账添一条 `按钮|清除` ——
      // 本轮实测：未覆盖 253 条里有 26 条是这类（`清除` 11 页 + `关闭` 13 处 + `显示` 2 处），
      // 把真正"没人点过的功能入口"埋在噪声里。类名是 2026-11-30 用临时实例现场量的
      // （`.artifacts/probe-chrome.mjs`，脚本已删，结论在这），**别改成按标签名排除** ——
      // 标签随语言包变，而且那正是"第二处真相"。
      // 0.2.1 补 `.ant-picker-clear`：日期框的清除按钮（aria-label 也是「清除」）先前没排掉，
      // 症状是入库页"冒出一个没人点过的按钮|清除"—— 而它只在流程把日期填上之后才出现，
      // 上一轮"作废档案不再拦死"让流程走得更深，才把它露出来。同属组件自带像素，不是产品入口。
      el.closest('.ant-input-clear-icon, .ant-input-password-icon, .ant-select-clear, .ant-picker-clear, .ant-modal-close, .ant-drawer-close, .ant-typography-copy');
    const out = [];
    const seen = new Map();
    for (const el of nodes) {
      if (skip(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      const tag = el.tagName.toLowerCase();
      // 种类一律给中文名：这份台账是要给人读的（"按钮 / 下拉 / 输入框"），
      // 而不是 DOM 标签名 —— 上一版把 <button> 记成 'button'，场景里写 '按钮' 就永远匹配不上，
      // 症状是"扫不到控件"，看着像界面少了按钮。
      let kind =
        tag === 'button' ? '按钮'
        : tag === 'a' ? '链接'
        : tag === 'textarea' ? '文本框'
        : tag === 'select' ? '下拉'
        : tag === 'input'
          ? (el.type === 'search' ? '搜索框' : el.type === 'checkbox' ? '复选框' : el.type === 'radio' ? '单选' : '输入框')
          : tag;
      if (el.classList.contains('ant-select')) kind = '下拉';
      else if (el.classList.contains('ant-tabs-tab')) kind = '标签页';
      else if (el.classList.contains('ant-switch')) kind = '开关';
      else if (el.classList.contains('ant-radio-button-wrapper')) kind = '分段';
      // 下拉里的菜单项（顶栏「修改密码 / 退出登录」住在这里）：li[role=menuitem] 既不是
      // button 也不是 a，不加这一条的话"点开了菜单"这件事在台账里完全不留痕迹
      else if (el.classList.contains('ant-dropdown-menu-item')) kind = '菜单项';
      // 用 role="button" 标出来的可点卡片（大屏的库位格就是这种）落到了标签名 `div` 上，
      // 台账里写 `div|库位 A-01-01…` 读不出它是什么，统一叫"可点格子"
      else if (el.getAttribute('role') === 'button') kind = '可点格子';
      else if (!/[一-龥]/.test(kind)) kind = '其它';
      // 控件的**身份**不能带当前内容：`下拉` 选中之后的 textContent 就是那个值，而值是数据
      // （演示库每次随机）—— 实测键里写出「下拉|深圳云图科技有限公司」之后键名基线会随机漂移
      // （旧的"只数条数"判据对这件事完全是绿的）。取身份一律「静态标识优先」，
      // **下拉与输入框的排序不同**（见下面那段），共同点是都不取可见文本当身份。
      const fiLabel = (el.closest('.ant-form-item')?.querySelector('label')?.textContent || '').replace(/\s+/g, '').replace(/[:：]\s*$/, '');
      /**
       * 关联式标签与内层 aria-label。antd 把 `aria-label` / `id` 转到里面的
       * `input[role=combobox]`，只看外层 `.ant-select` 是读不到的；而 `<label htmlFor>` + `id`
       * 这套写法（`modelStats/FilterCard.tsx` 里有注释说明为什么用 label 而不是裸 Text）
       * 台账以前完全看不见，于是那些下拉只能靠"当前显示的占位符"命名 ——
       * **占位符在选中之后会消失**，同一个控件在台账里就有了两个键（实测 `/inbound` 的仓库下拉：
       * 加载完是 `下拉|(无名)`、加载前扫到的是 `下拉|选择仓库`），键名基线跟着时序漂。
       * 读屏拿到的名字和台账用的名字现在是同一份。
       */
      // **只认组合框自己的 aria-label**，不能对整个子树 `querySelector('[aria-label]')`：
      // antd 的下拉后缀那个箭头是 `<span role="img" aria-label="down">`，随便一捞就会把
      // 图标名当成下拉的名字（实测 `/customers` 的状态筛选被记成 `下拉|down`，
      // 于是那条流程报"找不到下拉「状态」"—— **把正确界面报成缺陷**，2026-11-30 自己造的雷）
      const innerAria = el.querySelector('input[aria-label], [role="combobox"][aria-label]')
        ?.getAttribute('aria-label') || '';
      const ownId = el.getAttribute('id') || el.querySelector('input[id], [role="combobox"][id]')?.getAttribute('id') || '';
      const assocLabel = ownId
        ? (document.querySelector(`label[for="${ownId.replace(/["\\]/g, '')}"]`)?.textContent || '')
        : '';
      const anyAria = (el.getAttribute('aria-label') || innerAria || assocLabel).replace(/\s+/g, ' ').trim();
      const phText = (el.querySelector('[class*="placeholder"]')?.textContent || '').replace(/\s+/g, '').trim();
      // **下拉的取值顺序和输入框不同**：输入框要"占位符优先"（`fill()` 靠 `getByPlaceholder` 找它），
      // 下拉却要"Form.Item 标签优先"—— 因为选中一项之后占位符节点会被清空，
      // 按占位符命名的键在**同一次运行里就会变**（实测：选了「系统管理员」之后
      // `下拉|全部角色` 变成 `下拉|角色`，第二条流程再也找不到它，覆盖率也记错）。
      // 标签是这段代码的静态身份，不随选择变化。
      // 内层查找**只对下拉开**：按钮的可见文本本来就是身份，去子孙里捞 aria-label
      // 会把"按钮里包了个带 aria 的图标"这种情况改判成图标名叫按钮名
      const aria = kind === '下拉' ? anyAria : (el.getAttribute('aria-label') || '');
      const staticText = (
        kind === '下拉'
          ? (aria || fiLabel || el.getAttribute('placeholder') || phText)
          : (aria || el.getAttribute('placeholder') || phText || fiLabel)
      ).replace(/\s+/g, ' ').trim();
      const asText = kind === '按钮' || kind === '链接' || kind === '标签页' || kind === '分段' || kind === '菜单项' || kind === '可点格子';
      const text = asText
        ? (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim()
        : (staticText || (kind === '下拉' ? '' : (el.textContent || '').replace(/\s+/g, ' ').trim()));
      if (!text && kind !== '输入框' && kind !== '搜索框' && kind !== '下拉' && kind !== '文本框') continue;
      const inPag = !!el.closest('.ant-pagination');
      // 分页器里那只「每页 N 条」的下拉**四个静态标识全是空的**（antd 不给它 aria-label，
      // 也没有 Form.Item 标签和占位符），以前落到 `(无名)`，于是它和页面上任何一只没标签的下拉
      // **共用一个键** —— 点开一只就把另一只记成"已覆盖"，这是假绿。类名是结构不是文案，
      // 按它给一个稳定身份（`walk-untouched.json` 2026-11-30 第五次改键名，见 walkthrough 文件头）
      // 分页器里的下拉**一律叫「每页条数」**，不看它自己渲染出来的文本：
      // v6 给那只下拉的内部 input 带了 `aria-label="页码"`，照文本命全会让它和
      // "这一页共有几页"这种话混在一起，而且以后 antd 改文案又是一处会漂的身份
      const label = ((kind === '下拉' && inPag && '每页条数') || text).slice(0, 26) || '(无名)';
      const n = (seen.get(kind + label) ?? 0) + 1;
      seen.set(kind + label, n);
      // 两个**结构性**标记，让流程不必按文案猜该怎么点（键名不受影响，基线不会漂移）：
      // - `hasOwnText`：标签来自可见文本还是 aria-label。图标按钮用
      //   `locator('button').filter({ hasText })` 是点不到的（它没有文本节点），得按 aria-label 找
      // - `inPagination`：分页器里那个"每页 N 条"的下拉 —— 它不是页面的筛选条件，
      //   通用流程要把它排除掉（按 `(无名)` 或"条/页"排是猜文案，类名才是结构）
      out.push({
        kind, label, nth: n, key: `${kind}|${label}`,
        hasOwnText: !!((el.textContent || '').trim()),
        inPagination: inPag,
        // 这个控件是住在浮层里（弹窗 / 抽屉 / 下拉 / 气泡），还是页面本身的一部分？
        // **按 DOM 位置判，不按"这次是谁、用什么范围扫到的"判**：
        // 仓管动线那条账要用它区分两类控件 —— 页面级的控件如果仓管那一轮没扫到，
        // 说明它被权限收口了（客户页的「新增客户」要 `partner:write`），仓管永远点不到，
        // 记进"该点却没点"就是一笔**永远修不掉的账**；而浮层里的控件只有打开后才存在，
        // 谁扫到的都不代表角色的可见性，所以照记
        inOverlay: !!el.closest('.ant-modal-wrap, .ant-drawer-open, .ant-dropdown, .ant-popover, .ant-popconfirm'),
      });
    }
    return out;
  }, within ?? null);
  return raw;
}

/**
 * 走查会话：一个临时实例 + 一个浏览器，按角色开独立上下文
 * （会话是 Cookie，多身份必须各用各的罐子，否则后一个角色会顶掉前一个的登录态）。
 */
export async function startWalk({ name = 'walk' } = {}) {
  const inst = await checkTarget({ name, web: true });
  const browser = await launchBrowser();
  const problems = [];
  /**
   * 运行期问题按**结构**记，不要一上来就揉成字符串 —— 随机漫游要区分
   * "5xx = 崩了"、"GET 4xx = 查不到东西是正常业务"、"写请求 4xx = 界面放行了后端拒绝的输入"，
   * 揉成一句文本就没法分（而把合法 404 也报成红，第一课就是教人忽略红字）。
   */
  const issues = [];
  const opened = [];
  /**
   * 流程**故意**触发的 4xx（例如"填错原密码必须被拒"那条走查流程）。
   * 不登记的话下面那个响应监听器会把它记成"界面放行了后端拒绝的输入"—— 那是真缺陷的判据，
   * 而这里被拒本身就是断言目标。和 `ui-check` 的 `plannedFail` 是同一件事，只是按流程消费。
   */
  const planned = [];
  const planReject = (method, urlRe) => planned.push({ method, url: urlRe });

  /** 以某个账号身份开一个页面：走**界面登录**，不走接口塞 Cookie —— "能不能进系统"本身就是要验的一环 */
  async function openAs(username, password) {
    const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'zh-CN' });
    await context.addInitScript(() => {
      /**
       * 无人值守的自检里不能真弹打印框，但**替身必须留下可核对的痕迹**：
       * 「打印 N 张」那条流程要断言的是"这一下真的驱动了打印队列"，
       * 而不是只看到界面弹了一句"正在打印"（`printLabels` 没接上、队列是空的，症状一模一样）。
       * 直接 `window.print = () => undefined` 就把这个证据一起抹掉了（原来就是这么写的）。
       */
      window.__prints = [];
      window.print = () => {
        // 顺手记下"被打印那一刻打印区里是什么"：`#print-root` 装的是**队列当前那一张**，
        // 打完就换下一张、队列空了就是空的 —— 事后再去读只能读到空字符串，
        // 于是"打印次数对但内容不对"这种错看不见（2026-11-30 第一次跑就是这么红的）
        //
        // 必须用 textContent 而不是 innerText：自适应排版要量宽度，#print-root 是
        // **离屏可见**（visibility:hidden）而不是 display:none，而 innerText 尊重渲染 ——
        // 在这棵树上它返回空串，于是"标签里没有序列号"这条会把正确界面报成缺陷
        //（2026-12-21 换 100×30 版式那天实测到）。
        window.__prints.push((document.getElementById('print-root')?.textContent ?? '').replace(/\s+/g, ' '));
      };
    });
    const page = await context.newPage();
    /**
     * 监听器写的每条都带"当时正在做哪一步"。随机漫游尤其需要：
     * 跑完才冒出来的 console 错，如果没有步号与种子位置，等于一条无法复现的报告。
     */
    const tag = { mark: username };
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      // 一条 4xx 会同时吐一句 "Failed to load resource"（不带 URL，也没新信息）。
      // 不去重的话，一个真问题会被数成两个，报告里的数量就骗人了。
      if (/Failed to load resource/.test(m.text())) return;
      issues.push({ kind: 'console', role: tag.mark, text: m.text() });
      problems.push(`[console:${tag.mark}] ${m.text()}`);
    });
    page.on('pageerror', (e) => {
      issues.push({ kind: 'pageerror', role: tag.mark, text: e.message });
      problems.push(`[pageerror:${tag.mark}] ${e.message}`);
    });
    page.on('response', (res) => {
      if (res.status() < 400 || !res.url().includes('/api/')) return;
      const item = {
        kind: 'http',
        role: tag.mark,
        status: res.status(),
        method: res.request().method(),
        url: res.url(),
      };
      // 流程登记过的"就该被拒"：消费一次，不记成问题
      const at = planned.findIndex((x) => x.method === item.method && x.url.test(item.url));
      if (at >= 0) {
        planned.splice(at, 1);
        return;
      }
      issues.push(item);
      problems.push(`[http ${item.status}:${tag.mark}] ${item.method} ${item.url}`);
    });
    await page.goto(inst.base, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('用户名').waitFor({ timeout: WAIT });
    await page.getByPlaceholder('用户名').fill(username);
    await page.getByPlaceholder('密码').fill(password);
    await page.getByRole('button', { name: /登\s*录/ }).click();
    await page.waitForTimeout(1200);
    opened.push({ context, page });
    return { context, page, tag };
  }

  async function stop() {
    for (const o of opened) await o.context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    await inst.stop().catch(() => undefined);
  }

  return { inst, browser, problems, issues, openAs, stop, WAIT, planReject, planned };
}

/**
 * 把一页上的弹窗 / 抽屉 / 标签页逐个推开看一眼，登记里面的控件，然后关掉。
 *
 * 三条硬规矩（都是这一层自己该守的，不靠调用方记得）：
 *  1. **一律取消，绝不提交**：有「取消」就点取消，没有就 Esc；关不掉本身就算一条缺陷。
 *  2. **危险入口一律不点**：`forbidden` 里的标签（恢复数据 / 回到上一版 …）出现了就报错。
 *     这条做成机械检查，而不是靠名单写在注释里 —— 名单会过期，检查不会。
 *  3. 打不开、或打开的是另一个弹窗 → 红（"门窗推不开"和"房间是空的"是两件事，都得说）。
 */
export async function runDialogs({ page, baseUrl, ledger, role, dialogs, forbidden = [], fail, info }) {
  for (const d of dialogs) {
    const label = d.opener ?? d.openerCell ?? d.aria ?? d.tab;
    // 台账按「页面 × 控件」记，所以全站共用的那几只（顶栏账号菜单、它点开的改密 / 退出确认框）
    // 要记到 `@header` 名下，而不是"当时恰好停在哪个页面"—— 否则同一个按钮会在
    // `/screen` 下算"已覆盖"、在 `@header` 下算"从没碰过"，两个数都在骗人。
    const scope = d.scope ?? d.page;
    if (forbidden.some((f) => label.includes(f))) {
      fail(`${d.page} 的弹窗入口「${label}」在禁点名单里，却不该出现在枚举表`);
      continue;
    }
    await page.goto(`${baseUrl}${d.page}`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);

    let target;
    // 顶栏那些藏在「账号菜单」下拉里的入口（修改密码 / 退出登录）：先把菜单点开。
    // 点开之后再扫一次台账 —— 菜单项在收起状态是不在 DOM 里的，直达那一轮根本记不到它们。
    if (d.menu) {
      const trigger = page.locator(`[aria-label="${d.menu}"]`).first();
      if ((await trigger.count()) === 0) {
        fail(`${d.page} 上找不到下拉触发体「${d.menu}」，菜单项无从点开`);
        continue;
      }
      await trigger.click({ timeout: 15_000 });
      await page.waitForTimeout(600);
      // 菜单项在收起状态根本不在 DOM 里，直达那一轮记不到它们：
      // 点开的这一瞬间单独扫**下拉那一层**（不能扫整页，见 inventory 的 within 注释），
      // 并把触发体本身记成"已操作"—— 这一下点击是真实发生过的
      ledger.observe(scope, role, await inventory(page, '.ant-dropdown'));
      // 顶栏那只在 `inventory` 里是被刻意排除的（整站共用，由 walkthrough 的顶栏扫描单独记账），
      // 所以这里按**同一套键规则**复现它，而不是把整层顶栏再扫一遍
      const trigItem = { kind: '按钮', label: d.menu.slice(0, 26), key: `按钮|${d.menu.slice(0, 26)}` };
      ledger.observe('@header', role, [trigItem]);
      if (!ledger.touch('@header', trigItem.key, role)) fail(`点开了下拉「${d.menu}」却记不进 @header 台账（键 ${trigItem.key}）`);
      target = page.locator('.ant-dropdown-menu-item', { hasText: d.opener }).first();
    } else if (d.aria) {
      // 纯图标按钮（顶栏「补打标签」那种）可见文本是空的，只能按 aria-label 认
      target = page.locator(`button[aria-label="${d.aria}"]`).first();
    } else if (d.tab) target = page.locator('.ant-tabs-tab', { hasText: d.opener }).first();
    else if (d.row === 'link') {
      // 行内操作是 Typography.Link 时渲染成**没有 href 的 `<a>`**，getByRole('button') 数到 0；
      // ui-check 在盘点列表的「作废」上踩过同一件事（见那里的注释），这里按元素名找
      target = page.locator('tbody a', { hasText: d.opener }).first();
    } else if (d.row) {
      // 行内操作列用 role=button 找（`ui-check` 里跑通的就是这个写法）。
      // 别改成"先定位 tbody tr 再找按钮"：antd 的 tbody 第一行可能是量宽行 / 空态占位行，
      // 那样 count() 永远是 0，症状长得像"这一页没有数据"。
      target = page.getByRole('button', { name: d.opener }).first();
    } else if (d.openerCell) {
      // 热力图那些格子靠 aria-label 认（可见文本里没有"库位 A-01-01"这一整串）
      target = page.locator(`[aria-label*="${d.openerCell}"]`).first();
    } else target = page.locator('button', { hasText: d.opener }).first();

    if ((await target.count()) === 0) {
      fail(`${d.page} 上找不到弹窗入口「${label}」${d.row ? '（表格里第一行没有这个操作？可能是这一页没有数据）' : ''}`);
      continue;
    }
    // 点之前先登记入口本身（页面级按钮在直达那一轮已经登记，行内 / 标签页的可能是新键）
    const before = await inventory(page);
    const openerItem = before.find((i) => (i.label ?? '').replace(/\s+/g, '').includes(String(label).replace(/\s+/g, '')));
    if (openerItem) ledger.observe(scope, role, [openerItem]);

    await target.click({ timeout: 15_000 });
    await page.waitForTimeout(900);

    const overlay = page.locator('.ant-modal-wrap, .ant-drawer-open').filter({ hasNot: page.locator('[style*="display: none"]') }).last();
    if (!d.tab) {
      const visible = await overlay.isVisible().catch(() => false);
      if (!visible) {
        fail(`${d.page} 点「${label}」之后没有弹出任何窗口`);
        continue;
      }
      const text = (await overlay.innerText().catch(() => '')).replace(/\s+/g, '');
      if (d.contains && !text.includes(d.contains.replace(/\s+/g, ''))) {
        fail(`${d.page} 点「${label}」弹出的不是预期的那个窗（正文里找不到「${d.contains}」）`);
      }
    }

    // 弹窗开着的时候扫一遍控件：这些键在"直达页面"那一轮是扫不到的（那时窗还没开）。
    // 台账记到别的页面名下时（`scope`，例如全站外壳的改密弹窗）只扫浮层那一层 ——
    // 扫整页会把"恰好停在哪个页面"的控件一并算进去，@header 会凭空多出二十几个键
    const withDialog = await inventory(page, scope === d.page ? undefined : '.ant-modal-wrap, .ant-drawer-open');
    ledger.observe(scope, role, withDialog);
    if (openerItem) ledger.touch(scope, openerItem.key, role);

    // 关掉：优先点取消，没有取消就 Esc；确认框的取消叫「取消」，弹窗的关闭按钮是 X
    // 取消按钮的文案在各页不一致：`取消` / `关闭` / `返回`（客户停用那格的 cancelText 就是「返回」）。
    // 只找前两种时，那类确认框会退化成按 Esc 关 —— 于是 `按钮|返回` 永远算"没人点过"，
    // 而"点返回到底退没退回去"这条路径一次都没被走。
    const cancel = page.locator('.ant-modal-wrap button, .ant-drawer-open button').filter({ hasText: /取\s*消|关\s*闭|返\s*回/ }).last();
    if ((await cancel.count()) > 0) await cancel.click({ timeout: 8000 }).catch(() => undefined);
    else await page.keyboard.press('Escape').catch(() => undefined);
    // 下拉点开的那一层不会随弹窗一起收（antd 的 dropdown 挂在 body 上），
    // 留着它，下一次点页面控件会被遮罩吃掉
    if (d.menu) await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(700);
    if (!d.tab) {
      const still = await page.locator('.ant-modal-wrap:visible, .ant-drawer-open').count();
      if (still > 0) fail(`${d.page} 的「${label}」弹窗关不掉（还留着 ${still} 层遮罩，后续步骤会被吃掉点击）`);
    }
    info?.(`  ${d.page} 「${label}」OK（弹窗内控件累计 ${withDialog.length} 个）`);
  }
}

/**
 * 台账用**归一后的键**，界面显示仍用原文。
 *
 * 为什么要归一：控件的身份不该包含"此刻有几个" —— 同一格货架两次跑分别写着
 * 「A-01-01 …，4 台」和「…，5 台」（临时实例的演示数据每次随机），原样当键就是两个键，
 * 键名基线会随机漂移（实测同一份代码连跑两次，键差集正好就是这几条）。
 * 只吃"数字 + 量词"这一种形状：**库位编码里的数字必须原样留着**（`A-01-02` 归一掉
 * 会让整片格子塌成一个键，台账当场失去意义）。
 */
export function normKey(key) {
  return String(key)
    .replace(/\d+(?=\s*(?:台|张|条|个|页|份|次))/g, 'N')
    // **页码格也要归一**（`可点格子|页 1` / `页 2` / `页 398` 是同一个组件的不同页码）。
    // 不归一的后果实测到了：翻页那条流程一造数据，`/query` 的台账里就多出一条 `可点格子|页 2`，
    // 而"到底出现几页"取决于演示库随机多大 —— 键名基线就会跟着数据漂，红得没道理。
    // 注意顺序：`5 页` 那种"数字 + 量词"已经被上一条归一过了。
    .replace(/(页)\s+\d+/g, '$1 N');
}

/**
 * 台账：`touched` 是"这一轮真的被点过/填过"的控件键，`seen` 是"看见过"的。
 * 未覆盖 = `seen - touched`。**只有 seen 没有 touched 的账，就等于没记**：
 * 所以 `walkthrough.mjs --bless` 会把未覆盖的**键名**按页面写进 `scripts/walk-untouched.json`，
 * 判据是逐键比对（只许变短），不是数条数。
 */
export class Ledger {
  constructor() {
    this.seen = new Map();
  }

  /**
   * 登记某页面被看见的控件。
   *
   * 台账按「页面 × 控件」记，**不分角色**：同一个按钮仓管点过就算测过（它们是同一段代码），
   * 角色这一维由身份矩阵单独负责（菜单可见集 + 直达 URL 的 403），别在两个地方各记一遍账。
   * 但记下"哪些角色看得见它"（`roles`）与"哪些角色真点过它"（`touchedBy`）——
   * 前者说明入口藏不藏得起来，后者说明**仓管的那条动线有没有走通**（见 `singleRoleTouched`）。
   */
  observe(pageKey, role, items) {
    for (const it of items) {
      const k = `${pageKey}::${normKey(it.key)}`;
      const cur = this.seen.get(k);
      if (!cur) this.seen.set(k, { pageKey, roles: [role], touched: false, touchedBy: [], ...it });
      else if (!cur.roles.includes(role)) cur.roles.push(role);
    }
    return this.seen.size;
  }

  /**
   * 记一笔"这个控件真的被操作过"，并记下**是谁点的**（`who` = 角色）。
   * 返回 false 表示台账里没有这个键 —— 调用方必须把这种"点了但没记账"报成失败：
   * 否则场景里写错一个键名，每步都显示 ✓ 而覆盖率一步没动。
   *
   * 为什么要记角色：台账按「页面 × 控件」不分角色（同一个按钮谁点过都算测过，是同一段代码），
   * 但"日常用这套系统的是仓管"——如果一个控件只有 ADMIN 点过，那说明**仓管那条动线里它压根没被走通**。
   * 以前这个区别看不见：278 个控件 / 点过 50 个，这 50 个是谁点的一律不知道。
   * `who` 不传也算"点过"，但报告里会当成"没人认领"红一条（见 `unclaimed()`）。
   */
  touch(pageKey, key, who) {
    const k = `${pageKey}::${normKey(key)}`;
    const hit = this.seen.get(k);
    if (!hit) return false;
    hit.touched = true;
    if (who && !hit.touchedBy.includes(who)) hit.touchedBy.push(who);
    return true;
  }

  /** 被点过却不知道被谁点的键 —— 「点过」这件事不能没有出处 */
  unclaimed() {
    return [...this.seen.entries()].filter(([, v]) => v.touched && !(v.touchedBy ?? []).length).map(([k]) => k);
  }

  /** 每个角色各点过多少控件（按角色分列的那一份） */
  statsByRole() {
    const m = new Map();
    for (const v of this.seen.values()) {
      for (const r of v.touchedBy ?? []) m.set(r, (m.get(r) ?? 0) + 1);
    }
    return m;
  }

  /** 点过、但只有一个角色碰过它（报告里专门数"只有 admin 点得着"的那一批） */
  singleRoleTouched(role) {
    return [...this.seen.values()].filter((v) => v.touched && (v.touchedBy ?? []).length === 1 && v.touchedBy[0] === role);
  }

  /**
   * 某个角色**进得去的那些页面上、却从没被这个角色自己点过**的控件（按页面分组的键集合）。
   *
   * 和 `untouchedByPage()` 问的不是同一件事：那条问"有没有人碰过"，
   * 这条问"**从他那条动线走没走通**"。
   *
   * 范围按**这个角色能不能进那一页**算（`pageKeys` 由调用方从 `pagesForRole()` 给），
   * **不是**按"谁扫到了它"算。这个区别不是吹毛求疵：第一版用的是"扫到时的角色"，
   * 于是把一条流程从仓管改回 admin 跑，抽屉里的控件就变成"仓管没扫到过"而**整批掉出统计** ——
   * 棘轮反而变小，等于把"退化"奖成了"进步"。按可达页面算就没这个问题：
   * 仓管进得去 /stocktake，那这一页上的控件不管是谁扫到的，只要仓管没点过就得记账。
   *
   * 但**页面级的控件要另加一问**：仓管那一轮扫到过吗？没扫到 = 它被权限收口了
   * （客户页的「新增客户」要 `partner:write`，仓管进得去那一页却看不见这颗按钮）。
   * 把这种记进"该点却没点"，是一笔**永远修不掉的账**，只会逼人 `--bless` 掩盖。
   * 浮层里的控件（弹窗 / 抽屉 / 下拉）没这问题：它们只有打开后才存在，
   * 谁扫到都不代表角色的可见性，所以照记 —— 依据是 DOM 位置（`inOverlay`），不是扫描范围。
   */
  untouchedInPages(role, pageKeys) {
    const m = new Map();
    for (const [full, v] of this.seen) {
      if (!pageKeys.has(v.pageKey)) continue;
      if ((v.touchedBy ?? []).includes(role)) continue;
      if (!v.inOverlay && !(v.roles ?? []).includes(role)) continue;
      const list = m.get(v.pageKey) ?? [];
      list.push(full.slice(`${v.pageKey}::`.length));
      m.set(v.pageKey, list);
    }
    for (const [k, list] of m) m.set(k, [...new Set(list)].sort());
    return m;
  }

  untouched() {
    return [...this.seen.entries()].filter(([, v]) => !v.touched).map(([k]) => k);
  }

  /**
   * 这一轮**登记到过控件**的页面集合（不管点没点）。
   * 棘轮那句"基线里有这一页、这一轮却一条没记上"必须按这个判，不能按
   * "未覆盖清单里没这一页"判 —— 后者在**这一页被 100% 覆盖**时也是空的，
   * 于是"把一整页全点遍了"会被报成"这一页没了"（2026-11-30 实测：`/screen` 每一格都被
   * 新流程点开之后就这么红了）。**修到满分不能算故障**。
   */
  pagesSeen() {
    return new Set([...this.seen.values()].map((v) => v.pageKey));
  }

  /**
   * 未覆盖清单按页面分组，**键名已归一**（`seen` 的键就是归一后的）。
   * 键名基线要的是"这一页从没被碰过的是哪几个"，不是"有几个"—— 只数条数的话，
   * 盖掉一个旧控件、冒出一个新控件，条数不变就能溜过去。
   */
  untouchedByPage() {
    const m = new Map();
    for (const [full, v] of this.seen) {
      if (v.touched) continue;
      const list = m.get(v.pageKey) ?? [];
      list.push(full.slice(`${v.pageKey}::`.length));
      m.set(v.pageKey, list);
    }
    for (const [k, list] of m) m.set(k, [...new Set(list)].sort());
    return m;
  }

  /** 按页面汇总看见 / 点到多少（报告用，也是"台账自己在干活"的证据） */
  statsByPage() {
    const byPage = new Map();
    for (const v of this.seen.values()) {
      const row = byPage.get(v.pageKey) ?? { seen: 0, touched: 0 };
      row.seen += 1;
      if (v.touched) row.touched += 1;
      byPage.set(v.pageKey, row);
    }
    return byPage;
  }
}

/**
 * 流程用的最小工具集。
 *
 * 为什么每个动作都要经过它而不是直接用 Playwright 对象：**它顺手把"这个控件被操作过"记进台账**。
 * 记不上就抛错 —— 否则场景写错一个标签名，每步都显示 ✓ 而覆盖率一步没动（笔 1 就靠这条
 * 抓出了"kind 记成 button 而场景写 按钮"这类自己骗自己的写法）。
 */
export function makeToolkit({ page, role, ledger, apiCall, apiCallPost, baseUrl, fail, WAIT, planReject }) {
  const norm = (v) => (v ?? '').replace(/\s+/g, '');

  async function findControl(pageKey, label, kind) {
    const items = await inventory(page);
    ledger.observe(pageKey, role, items);
    const hit = items.find((i) => (!kind || i.kind === kind) && norm(i.label).includes(norm(label)));
    if (!hit) {
      throw new Error(
        `[${role}] ${pageKey} 上找不到${kind ?? '控件'}「${label}」` +
          `｜现有：${items.filter((i) => !kind || i.kind === kind).map((i) => i.label).slice(0, 12).join(' / ')}` +
          `｜URL ${page.url()}｜正文 ${(await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 120)}`,
      );
    }
    return hit;
  }

  /**
   * 定位到某个下拉并**握住它的元素**，返回 `{ hit: 台账里那条控件, sel, handle }`（不点开）。
   * 点开的动作在 `openDropdown`，只读当前值的路径（`selectValue`）用不着点。
   *
   * 定位分**三种**认法，依次兜底：先按 Form.Item 的标签、再按组件自己的 `aria-label`、
   * 最后才按下拉自身的文本。`.ant-select` 的 textContent 里
   * 只有占位符或**已选中的值**，没有 Form.Item 的标签，而台账的下拉标签现在优先取 Form.Item 标签。
   * 上一版一律 `filter({ hasText: hit.label })`，于是"标签来自 Form.Item 的那类筛选下拉"永远找不到 ——
   * `/customers` 的「状态」就是这么漏的（当时写在流程注释里当"做不了"，现在修的是工装本身）。
   */
  async function resolveSelect(pageKey, label) {
    const hit = await findControl(pageKey, label, '下拉');
    // `hit.label` 是**去过空白**的（`inventory()` 取 Form.Item 标签时把空白全删了），
    // 而 DOM 里的标签写着「放到哪个库位（留空 = 放回它原来那一格）」这种带空格的文案 ——
    // 直接 `hasText: hit.label` 就永远匹配不上（实测报成"按两种写法都没找到这个控件"）。
    // 所以按字符之间允许空白的正则去匹配。
    const loose = (text) => new RegExp(
      String(text).split('').map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'),
    );
    const byItem = page
      .locator('.ant-form-item')
      .filter({ has: page.locator('label').filter({ hasText: loose(hit.label) }) })
      .locator('.ant-select')
      .first();
    // 第三种认法：台账的名字来自**组件自己的 aria-label**（2026-11-30 补的那五处，
    // 如「出库客户」）。这种下拉既不在 `.ant-form-item` 里、自己的文本里也没有这个名字
    //（文本是占位符「选择客户」或已选中的客户名），只按前两级找就会报
    // "台账里有下拉「出库客户」，但按两种写法都没找到这个控件"
    const byAria = page.locator(`.ant-select:has([aria-label*="${hit.label.replace(/["\\]/g, '')}"])`).first();
    const sel =
      (await byItem.count()) > 0
        ? byItem
        : (await byAria.count()) > 0
          ? byAria
          : page.locator('.ant-select').filter({ hasText: hit.label }).first();
    if ((await sel.count()) === 0) {
      throw new Error(`[${role}] 台账里有下拉「${hit.label}」，但按 Form.Item 标签、按 aria-label、按它自己的文本都没找到这个控件`);
    }
    // **先把元素握住，再点开它**：Playwright 的 locator 是懒解析的，选中之后
    // `.ant-select:has-text("全部角色")` 这个条件就不再成立，回头再读它得到的是空字符串 ——
    // 于是"选择其实生效了"被报成"下拉里显示的还是空"（假故障，2026-11-30 实测）。
    const handle = await sel.elementHandle().catch(() => null);
    return { hit, sel, handle };
  }

  async function openDropdown(pageKey, label) {
    const ref = await resolveSelect(pageKey, label);
    await ref.sel.click({ timeout: WAIT });
    await page.waitForTimeout(500);
    return ref;
  }

  /** 当前**展开着**的那个下拉里的选项文本 */
  function optionTexts() {
    return page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content');
  }

  /**
   * 把某个选项**滚进可视区**。
   *
   * antd 的 Select 用虚拟列表（`rc-virtual-list`）：候选超过一屏时 DOM 里只有那 9~10 项，
   * 其余的**滚动到才渲染**。所以"候选里找不到 X"经常不是没有这个选项，而是它没被画出来 ——
   * 库位选择就是这种（一个仓库 13 个库位，第 11 项起就不在 DOM 里）。
   * 按类名滚而不按"猜第几项"：这是组件结构，不是数据。
   */
  async function revealOption(want) {
    // **v6 换了虚拟列表的类名前缀**：antd v5 时代是 `rc-virtual-list-holder`，
    // v6 把 List 的 prefixCls 传成 `${prefixCls}-dropdown-list`（`@rc-component/select/es/OptionList.js:344`），
    // 于是渲染出来是 `ant-select-dropdown-list-holder`。按 `-list-holder` 结尾匹配，两代都认 ——
    // 写死任何一代的类名都会变成"升级之后滚动静默失效"（症状：候选里找不到那个库位）
    const holder = page
      .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) [class*="-list-holder"]')
      .first();
    for (let i = 0; i < 15; i += 1) {
      if ((await optionTexts().filter({ hasText: want }).count()) > 0) return true;
      if ((await holder.count()) === 0) return false;
      await holder.evaluate((el) => { el.scrollTop += Math.max(80, el.clientHeight * 0.8); }).catch(() => undefined);
      await page.waitForTimeout(220);
    }
    return (await optionTexts().filter({ hasText: want }).count()) > 0;
  }

  /** 下拉当前显示的是哪个值（优先读 `openDropdown` 里握住的那个元素，理由见那里的注释） */
  async function chosenText({ sel, handle }) {
    let via = handle ? await handle.textContent().catch(() => '') : '';
    if (!via) via = await sel.innerText().catch(() => '');
    return norm(via ?? '');
  }

  /**
   * 选完要回读下拉本身：只断言"请求发出去了"抓不到"界面选了 A、状态里还是 B"这类错。
   * （`select-options` 这类坑本项目踩过：`onChange` 接了但值没进 state，界面看着像选上了。）
   */
  async function assertChosen(ref, want) {
    const shown = await chosenText(ref);
    if (!shown.includes(norm(want))) {
      throw new Error(`[${role}] 点了选项「${want}」，下拉里显示的还是「${shown.slice(0, 30)}」（这次选择没落到界面上）`);
    }
  }

  return {
    page,
    role,
    fail,
    planReject,
    async goto(pageKey) {
      await page.goto(baseUrl + pageKey, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1000);
      await findControl(pageKey, '', null).catch(() => null); // 先登记这一页的控件，后面 tap 才记得上
    },
    async api(p) {
      const d = await apiCall(p);
      // 路径写错时后端如实回 404「接口不存在」，而调用方一句 `?.items ?? []` 就把它读成"查不到数据"——
      // 断言于是变成**假阴性**（2026-11-30 真发生：客户档案的接口是 `/partners`，流程里写了 `/customers`，
      // 报出来的是"界面上建了客户、接口里查不到"，看着像产品缺陷）。
      if (d && typeof d === 'object' && typeof d.message === 'string' && d.message.includes('接口不存在')) {
        throw new Error(`[${role}] 接口写错了：${p} —— ${d.message}（这不是"没有数据"）`);
      }
      return d;
    },
    /** 流程需要**准备数据**时用（例如先建一张进行中的盘点单再去点它的按钮）。
     *  用完必须在 `finally` 里撤掉，否则台账之外还会留下业务单据。 */
    async apiPost(p, body) {
      return apiCallPost(p, body);
    },
    /**
     * 这一页当前被扫到的控件清单（顺手登记进台账）。
     * 通用型流程要用它决定"这页有没有「刷新」这颗按钮"，而不是把页面名单写死在脚本里。
     */
    async observe(pageKey) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      return items;
    },
    /**
     * **不带走查账号会话**的一次接口调用（返回状态码，不只看数据）。
     *
     * 为什么单独开一条：`api()` / `apiPost()` 是"以当前角色身份取数"，Cookie 会写进那个角色的罐子；
     * 而"重置密码 / 停用账号之后还能不能登录"这类断言必须**用另一个身份登录一次**。
     * 复用 `apiPost('/auth/login')` 的话，返回的新会话 Cookie 会盖掉走查账号自己的那一份，
     * 于是后面的步骤全在一个被换掉的登录态里跑（症状是莫名其妙的 403）。
     */
    async rawFetch(method, p, body) {
      const r = await fetch(baseUrl + p, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
    /** 点标签页（`.ant-tabs-tab` 不是 button，`tap()` 找不到它 —— 会一直等到超时） */
    async tapTab(pageKey, label) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => i.kind === '标签页' && norm(i.label).includes(norm(label)));
      if (!hit) {
        throw new Error(`[${role}] ${pageKey} 上找不到标签页「${label}」｜现有：${items.filter((i) => i.kind === '标签页').map((i) => i.label).join(' / ')}`);
      }
      await page.locator('.ant-tabs-tab', { hasText: hit.label }).first().click({ timeout: WAIT });
      await page.waitForTimeout(900);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 切到「${label}」却记不进台账`);
    },
    /**
     * 点开顶栏那种下拉并点里面的菜单项。
     * `scopeKey` 传 `@header`：全站外壳的控件不属于任何一个页面（理由见 `runDialogs` 的 scope）。
     */
    async openMenu(scopeKey, trigger, item) {
      const trig = page.locator(`[aria-label="${trigger}"]`).first();
      if ((await trig.count()) === 0) throw new Error(`[${role}] 找不到下拉触发体「${trigger}」｜URL ${page.url()}`);
      await trig.click({ timeout: WAIT });
      await page.waitForTimeout(600);
      // 触发体住在顶栏，而 `inventory()` 刻意不扫顶栏（全站共用，由 walkthrough 的顶栏扫描单独记账），
      // 所以这里按同一套键规则复现它，而不是把整层顶栏记进 `@header`
      const trigKey = `按钮|${trigger.slice(0, 26)}`;
      ledger.observe(scopeKey, role, [{ kind: '按钮', label: trigger.slice(0, 26), key: trigKey }]);
      if (!ledger.touch(scopeKey, trigKey, role)) throw new Error(`[${role}] 点开了「${trigger}」却记不进台账`);
      const items = await inventory(page, '.ant-dropdown');
      ledger.observe(scopeKey, role, items);
      const hit = items.find((i) => norm(i.label).includes(norm(item)));
      if (!hit) {
        throw new Error(`[${role}] 下拉「${trigger}」里找不到「${item}」｜现有：${items.map((i) => i.label).join(' / ') || '（一个都没扫到，菜单可能没开）'}`);
      }
      await page.locator('.ant-dropdown-menu-item', { hasText: item }).first().click({ timeout: WAIT });
      if (!ledger.touch(scopeKey, hit.key, role)) throw new Error(`[${role}] 点了菜单项「${item}」却记不进台账（键 ${hit.key}）`);
    },
    /**
     * 弹窗里按 **Form.Item 标签**找输入框并填值。
     * 不用 `fill()`：那条靠 `getByPlaceholder`，而密码框一类根本没有占位符。
     * 扫描同样只扫浮层那一片 —— 否则整页控件会被记到 `@header` 名下（见 `inventory` 的 within）。
     */
    async fillField(scopeKey, label, value) {
      // 先按 **Form.Item 的标签**找到那一格 —— 台账里的标签可能来自 placeholder（两者常不一致：
      // 客户弹窗的标签是「客户名称」，台账记的却是「如 城东数码 / 张三」）。
      const box = page
        .locator('.ant-modal-wrap .ant-form-item, .ant-drawer-open .ant-form-item')
        .filter({ hasText: label })
        .first()
        .locator('input, textarea')
        .first();
      if ((await box.count()) === 0) {
        throw new Error(`[${role}] 弹窗里找不到「${label}」这一格｜URL ${page.url()}`);
      }
      const items = await inventory(page, '.ant-modal-wrap, .ant-drawer-open');
      ledger.observe(scopeKey, role, items);
      const hint = await box.evaluate((el) => el.getAttribute('aria-label') || el.getAttribute('placeholder') || '');
      const hit =
        items.find((i) => (hint && norm(i.label) === norm(hint)) || norm(i.label).includes(norm(label))) ?? null;
      if (!hit) {
        throw new Error(
          `[${role}] 填了「${label}」但台账里没有对应控件（占位符「${hint}」）——`
            + '要么它被 `inventory()` 排除了，要么标签来源变了，不能让它算"点过了"',
        );
      }
      await box.fill(value);
      if (!ledger.touch(scopeKey, hit.key, role)) throw new Error(`[${role}] 填了「${label}」却记不进台账`);
      return box;
    },
    /**
     * 当前**打开着**的那个确认框。同一页先后弹过两次确认时，antd 会把前一个留在 DOM 里
     * （`display: none`），只写 `.ant-modal-confirm` 就会点到那个已经关掉的 —— 症状是 30 秒超时，
     * 看起来像"确认框没弹出来"。（`ui-check` 的 `VISIBLE` 是同一件事，见 §3.4 那批坑。）
     */
    async confirm() {
      return page.locator('.ant-modal-wrap:not([style*="display: none"]) .ant-modal-confirm').last();
    },
    /** 点页面上靠 aria-label 认的图标按钮（表格的展开行、清除等），并记账 */
    async tapAria(pageKey, aria) {
      const loc = page.locator(`button[aria-label="${aria}"]`).first();
      if ((await loc.count()) === 0) throw new Error(`[${role}] ${pageKey} 找不到 aria-label 为「${aria}」的按钮｜URL ${page.url()}`);
      const key = `按钮|${aria.slice(0, 26)}`;
      ledger.observe(pageKey, role, [{ kind: '按钮', label: aria.slice(0, 26), key }]);
      await loc.click({ timeout: WAIT });
      await page.waitForTimeout(900);
      if (!ledger.touch(pageKey, key, role)) throw new Error(`[${role}] 点了「${aria}」却记不进台账`);
    },
    /**
     * 点一个 `role="button"` 的可点格子（库位热力格、大屏格），按 aria-label 里的一段认。
     * `tap()` 找的是 `button` 标签、`tapAria()` 找的是 `button[aria-label]`，
     * 而这类格子是 `<div role="button">` —— 两者都点不到，只能单独走这一条。
     */
    async tapCell(pageKey, ariaPart) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => i.kind === '可点格子' && norm(i.label).includes(norm(ariaPart)));
      if (!hit) throw new Error(`[${role}] ${pageKey} 上找不到可点格子「${ariaPart}」｜现有：${items.filter((i) => i.kind === '可点格子').map((i) => i.label).slice(0, 6).join(' / ')}`);
      const cell = page.locator(`[role="button"][aria-label*="${ariaPart}"]`).first();
      if ((await cell.count()) === 0) throw new Error(`[${role}] 台账里有「${ariaPart}」这个格子，但按 aria-label 找不到它`);
      await cell.click({ timeout: WAIT });
      await page.waitForTimeout(900);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 点了格子「${ariaPart}」却记不进台账（键 ${hit.key}）`);
      return hit;
    },
    /**
     * 勾选表格里第 n 行的复选框。
     * 台账里这一列每一行的键是同一个（`复选框|选择行`），靠 `inventory()` 的 `nth` 对上号。
     */
    async checkRow(pageKey, nth = 0) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      // 形状抄 `ui-check.mjs:1094`（那条一直在绿）：**行用 `.ant-table-row`**（`tbody tr`
      // 会先撞上测宽行 / 空态占位行），**框用 `input[type="checkbox"]`**（v6 的复选框类名
      // 不是 `.ant-checkbox-input`，按类名写会得到一条 45 秒超时，症状长得像"这一页不能勾选"）
      const box = page.locator('.ant-table-row').nth(nth).locator('input[type="checkbox"]').first();
      if ((await box.count()) === 0) {
        throw new Error(`[${role}] ${pageKey} 的第 ${nth + 1} 行没有可勾选的复选框（这张表开了 rowSelection 吗？）｜URL ${page.url()}`);
      }
      const hit = items.find((i) => i.kind === '复选框' && i.nth === nth + 1) ?? items.find((i) => i.kind === '复选框');
      if (!hit) throw new Error(`[${role}] 勾了第 ${nth + 1} 行，台账里却没有复选框条目（它被 inventory() 排除了？）`);
      await box.click({ timeout: WAIT });
      await page.waitForTimeout(500);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 勾了行却记不进台账（键 ${hit.key}）`);
      return hit;
    },

    /**
     * 点一个开关（antd v6 的 Switch 是 `<button role="switch">`，`tap()` 按文本匹配点不到它）。
     * 台账里的键是 `开关|<标签>`，标签来自 aria-label 或可见文本，两种都支持。
     */
    async tapSwitch(pageKey, label) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => i.kind === '开关' && norm(i.label).includes(norm(label)));
      if (!hit) {
        throw new Error(
          `[${role}] ${pageKey} 上找不到开关「${label}」｜现有：` +
            (items.filter((i) => i.kind === '开关').map((i) => i.label).join(' / ') || '（这一页没有开关）'),
        );
      }
      const byAria = page.locator(`.ant-switch[aria-label="${hit.label}"]`);
      const sw = hit.hasOwnText ? page.locator('.ant-switch').filter({ hasText: hit.label }) : byAria;
      if ((await sw.count()) === 0) throw new Error(`[${role}] 台账里有开关「${label}」，按它自己的标签却找不到`);
      await sw.first().click({ timeout: WAIT });
      await page.waitForTimeout(600);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 点了开关「${label}」却记不进台账（键 ${hit.key}）`);
      return hit;
    },

    /**
     * 点一个**没有 aria-label** 的 `role="button"` 格子（大屏右侧那批机型格）。
     * `tapCell()` 走的是 `[aria-label*=…]`，这类格子它点不到 —— 台账记得住它（靠可见文本），
     * 但按 aria 找会得到"台账里有、按 aria-label 找不到它"那句假故障。
     * 机型格的文本带台数（数据），所以传台账里那条键的**标签原样**回来匹配（Playwright 匹配文本时
     * 自己会把空白折叠），不再自己拼文案。
     */
    async tapTextCell(pageKey, label) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => i.kind === '可点格子' && norm(i.label) === norm(label));
      if (!hit) {
        throw new Error(`[${role}] ${pageKey} 的台账里没有可点格子「${label}」｜现有：`
          + `${items.filter((i) => i.kind === '可点格子').map((i) => i.label).slice(0, 6).join(' / ')}`);
      }
      const cell = page.locator('[role="button"]').filter({ hasText: hit.label }).first();
      if ((await cell.count()) === 0) throw new Error(`[${role}] 台账里有「${hit.label}」，按文本却找不到这个格子`);
      await cell.click({ timeout: WAIT });
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 点了格子「${hit.label}」却记不进台账（键 ${hit.key}）`);
      return hit;
    },

    /**
     * 点分页器里的一个按钮（`下一页` / `上一页` / `页 1`）。
     * 返回 `ok` / `disabled` / `absent`，让调用方**数得出这一页真翻动了没有** ——
     * 只有"返回成功"一种结果的写法，会把"这一页只有一页、按钮是灰的"混进覆盖里。
     *
     * 不用 `tapCell()`：它按 `aria-label*=` 子串匹配，`页 1` 会连「页 10」一起命中；
     * 这里要的是精确那一个。
     */
    async tapPager(pageKey, aria) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => i.kind === '可点格子' && i.inPagination && norm(i.label) === norm(aria));
      if (!hit) return 'absent';
      const btn = page.locator(`[role="button"][aria-label="${aria}"]`).first();
      if ((await btn.count()) === 0) return 'absent';
      if (await btn.isDisabled().catch(() => false)) return 'disabled';
      await btn.click({ timeout: WAIT });
      await page.waitForTimeout(700);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 点了「${aria}」却记不进台账（键 ${hit.key}）`);
      return 'ok';
    },
    /**
     * 换掉分页器的「每页 N 条」，返回 `ok` / `absent`。
     * 只按结构（`.ant-pagination-options .ant-select`）找，不按"条/页"那段文案找 ——
     * 那是组件渲染出来的当前值，改一次文案判据就瞎。
     */
    async setSize(pageKey, size) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const sel = page.locator('.ant-pagination-options .ant-select').first();
      if ((await sel.count()) === 0) return 'absent';
      const hit = items.find((i) => i.kind === '下拉' && i.inPagination);
      if (!hit) {
        throw new Error(`[${role}] ${pageKey} 的分页器里有「每页条数」下拉，台账却没登记它 —— 是 inventory() 的排除名单把它吃掉了，不能算覆盖`);
      }
      await sel.click({ timeout: WAIT });
      const opt = page
        .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
        .filter({ hasText: `${size} 条/页` })
        .first();
      await opt.waitFor({ timeout: WAIT });
      await opt.click();
      await page.waitForTimeout(700);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 改了「每页条数」却记不进台账（键 ${hit.key}）`);
      return 'ok';
    },

    async tapModal(scopeKey, label) {
      const items = await inventory(page, '.ant-modal-wrap, .ant-drawer-open');
      ledger.observe(scopeKey, role, items);
      const hit = items.find((i) => i.kind === '按钮' && norm(i.label).includes(norm(label)));
      if (!hit) {
        throw new Error(`[${role}] 弹窗里找不到按钮「${label}」｜现有：${items.filter((i) => i.kind === '按钮').map((i) => i.label).join(' / ')}`);
      }
      await page.locator('.ant-modal-wrap button, .ant-drawer-open button').filter({ hasText: hit.label }).first().click({ timeout: WAIT });
      if (!ledger.touch(scopeKey, hit.key, role)) throw new Error(`[${role}] 点了弹窗里的「${label}」却记不进台账（键 ${hit.key}）`);
    },
    /**
     * 点顶栏那种纯图标按钮（`button[aria-label=…]`）。顶栏在 `inventory()` 里被刻意排除
     * （全站共用，由 walkthrough 的顶栏扫描单独记账），所以这里按同一套键规则复现它的键。
     */
    async tapHeader(scopeKey, aria) {
      const loc = page.locator(`button[aria-label="${aria}"]`).first();
      if ((await loc.count()) === 0) throw new Error(`[${role}] 顶栏找不到「${aria}」｜URL ${page.url()}`);
      const key = `按钮|${aria.slice(0, 26)}`;
      ledger.observe(scopeKey, role, [{ kind: '按钮', label: aria.slice(0, 26), key }]);
      await loc.click({ timeout: WAIT });
      if (!ledger.touch(scopeKey, key, role)) throw new Error(`[${role}] 点了顶栏「${aria}」却记不进台账`);
    },
    /**
     * 验证输入框自带的那个清除 × 真能把框清空。
     * 它**不进台账**（组件自己的像素，见 `inventory()` 的排除名单），但"传了 `allowClear`
     * 却没渲染出来 / 清了个寂寞"是会被用户撞见的缺陷，所以在这里按行为断言一次。
     */
    async clearField(pageKey, placeholder) {
      const box = page.getByPlaceholder(placeholder).first();
      if ((await box.count()) === 0) throw new Error(`[${role}] ${pageKey} 找不到占位符「${placeholder}」的输入框`);
      const icon = page.locator('.ant-input-affix-wrapper').filter({ has: box }).locator('.ant-input-clear-icon').first();
      if ((await icon.count()) === 0) throw new Error(`[${role}]「${placeholder}」这个框没渲染出清除按钮（allowClear 没生效？）`);
      await box.fill('走查清除探针');
      await icon.click({ timeout: WAIT });
      const left = await box.inputValue();
      if (left !== '') throw new Error(`[${role}] 点了清除 × 之后框里还剩「${left}」`);
    },
    /** antd 的 message 提示文本（"界面弹了提示"不等于账落下了，但错误提示本身就是界面行为） */
    async toastText() {
      // 不写 `.ant-message-notice-content`：v6 把文本挪到了 `.ant-message-notice-title`，
      // 上一版照着 v5 的选择器读，读到的是空字符串 —— 于是"后端确实回了 400、界面确实弹了提示"
      // 被断言报成"一条提示都没有"（**判据选错位置 = 把正确行为报成缺陷**）。
      // 取两版都存在的容器 `.ant-message-notice`，里面不管叫 title 还是 content 都能读到。
      return (await page.locator('.ant-message-notice').allInnerTexts()).join(' | ').replace(/\s+/g, ' ').trim();
    },
    async tap(pageKey, label, kind = '按钮') {
      const hit = await findControl(pageKey, label, kind);
      await page.locator(kind === '按钮' ? 'button' : 'a').filter({ hasText: hit.label }).first().click({ timeout: WAIT });
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 点了「${label}」却记不进台账（键 ${hit.key}）`);
      return hit;
    },
    /**
     * 只点**含某段文字那一行**里的按钮（表格行内操作）。
     *
     * 必须有这一条：`tap()` 是全页找第一个匹配，而账号表里每一行都有「重置密码」——
     * 不按行定位的话，流程会去操作列表里第一行那个人（可能是 admin 自己，
     * 于是"重置密码"把走查账号的登录态改掉，后面的步骤全乱）。
     */
    async tapInRow(pageKey, rowText, label, kind = '按钮') {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => i.kind === kind && norm(i.label).includes(norm(label)));
      if (!hit) throw new Error(`[${role}] ${pageKey} 台账里没有${kind}「${label}」`);
      const row = page.locator('tbody tr').filter({ hasText: rowText }).first();
      if ((await row.count()) === 0) {
        throw new Error(`[${role}] ${pageKey} 的表格里没有含「${rowText}」的那一行（列表没刷新？还是这一页不显示它）`);
      }
      const btn = row.locator(kind === '按钮' ? 'button' : 'a').filter({ hasText: hit.label }).first();
      if ((await btn.count()) === 0) {
        throw new Error(`[${role}]「${rowText}」那一行里没有${kind}「${label}」（这一行的按钮和别处不一样？）`);
      }
      await btn.click({ timeout: WAIT });
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 点了行内的「${label}」却记不进台账（键 ${hit.key}）`);
      return hit;
    },
    /** 往输入框 / 文本框里写东西也算一次真实操作（很多缺陷只在"填了值之后"才出现） */
    async fill(pageKey, label, value) {
      const hit = await findControl(pageKey, label, null);
      const box = page.getByPlaceholder(hit.label.slice(0, 12)).first();
      if ((await box.count()) === 0) throw new Error(`[${role}]「${label}」在台账里，但按占位符找不到输入框`);
      await box.fill(value);
      await page.waitForTimeout(600);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 填了「${label}」却记不进台账`);
      return box;
    },
    /**
     * 打开一个下拉，返回它的选项文本（读完按 Esc 收起，**不改变选中值**）。
     * 通用流程用它决定"这个筛选框里有什么可选项"，而不是把选项名单抄在脚本里。
     */
    /** 读某个下拉**当前显示的值**（不点开它）—— 「重置之后条件清掉了没有」的界面侧证据 */
    async selectValue(pageKey, label) {
      const ref = await resolveSelect(pageKey, label);
      return chosenText(ref);
    },
    async selectOptions(pageKey, label) {
      await openDropdown(pageKey, label);
      const out = (await optionTexts().allInnerTexts()).map((s) => s.trim()).filter(Boolean);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      if (!out.length) throw new Error(`[${role}] 下拉「${label}」打开了却一个选项都没有`);
      return out;
    },
    /** 按下拉里的**第 n 个**选项选（选项文字来自界面，不抄在脚本里）；返回选中的文字 */
    async pickOptionNth(pageKey, label, nth = 0) {
      const ref = await openDropdown(pageKey, label);
      const { hit } = ref;
      const opts = optionTexts();
      const total = await opts.count();
      if (total === 0) throw new Error(`[${role}] 下拉「${label}」没有可选项`);
      const target = opts.nth(Math.max(0, Math.min(nth, total - 1)));
      const want = (await target.innerText()).trim();
      await target.click({ timeout: WAIT });
      await page.waitForTimeout(500);
      await assertChosen(ref, want);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 选了「${label}」却记不进台账`);
      return want;
    },
    async selectOption(pageKey, label, optionText) {
      const ref = await openDropdown(pageKey, label);
      const { hit } = ref;
      await revealOption(optionText);
      const opt = optionTexts().filter({ hasText: optionText }).first();
      // 选不到时把**它看得见的候选**一起打出来：否则只有一条 Playwright 的 45 秒超时，
      // 分不清"下拉没打开""候选里没有它""打开了别的下拉"这三种情况
      if ((await opt.count()) === 0) {
        // 滚过一轮还找不到时，先把"下拉到底长什么样"打出来：是虚拟列表没滚、
        // 还是这里根本有两个 dropdown（antd 会把关过的那层留在 DOM 里），差别只在这份 dump 里看得见
        const shape = await page.evaluate(() => [...document.querySelectorAll('.ant-select-dropdown')].map((d) => {
          const h = d.querySelector('[class*="-list-holder"]');
          return `${d.className} items=${d.querySelectorAll('.ant-select-item').length}`
            + (h ? ` holder(scrollTop=${Math.round(h.scrollTop)},scrollHeight=${h.scrollHeight},client=${h.clientHeight})` : ' holder=无');
        }).join(' ｜ '));
        const seen = (await optionTexts().allInnerTexts().catch(() => [])).map((x) => x.trim()).slice(0, 12);
        throw new Error(
          `[${role}] 下拉「${label}」的候选里找不到「${optionText}」（虚拟列表已经滚到底）｜可见 ${seen.length} 项：`
            + `${seen.join(' / ') || '（一个选项都没扫到，下拉可能没打开）'}`
            + `｜下拉结构：${shape}｜URL ${page.url()}`,
        );
      }
      await opt.click({ timeout: WAIT });
      await page.waitForTimeout(500);
      await assertChosen(ref, optionText);
      if (!ledger.touch(pageKey, hit.key, role)) throw new Error(`[${role}] 选了「${label}」却记不进台账`);
    },
    /**
     * 在**可搜索**的下拉里打一段字，再选那条"打了字才出现"的候选。
     *
     * 为什么不复用 `selectOption`：它开头就 `ref.sel.click()`，而这类下拉在打字时**已经展开着**，
     * 再点一次等于把它关掉 —— 症状是"候选里一个都没扫到"，看着像界面少了选项。
     * 目前只有「出库客户」需要（档案里没有的名字要现打才冒出「＋ 新建客户」那条）。
     */
    async typeSelectOption(pageKey, label, typeText, optionPart) {
      const ref = await resolveSelect(pageKey, label);
      await ref.sel.click({ timeout: WAIT });
      const box = ref.sel.locator('input').first();
      if ((await box.count()) === 0) {
        throw new Error(`[${role}] 下拉「${label}」里没有可输入的 input（showSearch 没开？）`);
      }
      await box.fill(typeText);
      await page.waitForTimeout(700);
      const opt = optionTexts().filter({ hasText: optionPart }).first();
      if ((await opt.count()) === 0) {
        const seen = (await optionTexts().allInnerTexts().catch(() => [])).map((s) => s.trim()).slice(0, 8);
        throw new Error(
          `[${role}] 在「${label}」里打了「${typeText}」之后，候选里没有「${optionPart}」｜`
          + `看见：${seen.join(' / ') || '（一个都没扫到，下拉可能没展开）'}`,
        );
      }
      await opt.click({ timeout: WAIT });
      await page.waitForTimeout(500);
      await assertChosen(ref, optionPart);
      if (!ledger.touch(pageKey, ref.hit.key, role)) {
        throw new Error(`[${role}] 选了「${label}」里的新建项却记不进台账（键 ${ref.hit.key}）`);
      }
      return (await chosenText(ref)).slice(0, 60);
    },
    /**
     * 在**多选**下拉里点一项（勾上或取消），并记一笔账。
     *
     * 为什么不复用 `selectOption`：那条最后会断言"下拉里显示的就是这个值"——
     * 单选下拉成立，而多选配了 `maxTagCount="responsive"` 时标签会被折成「库位 +1 …」，
     * 选中的名字根本不在显示文本里，于是**正确的界面被报成缺陷**（实测：
     * `点了选项「仓库」，下拉里显示的还是「库位+0...」`）。
     * 这里只保证"这一下真点到了那一行、且记进了台账"，值对不对由调用方去读**表格列头**——
     * 那一处才是这一页真正要验的东西。
     */
    async multiSelectOption(pageKey, label, optionText) {
      const ref = await openDropdown(pageKey, label);
      const opt = optionTexts().filter({ hasText: optionText }).first();
      if ((await opt.count()) === 0) {
        await revealOption(optionText);
      }
      if ((await opt.count()) === 0) {
        const seen = (await optionTexts().allInnerTexts().catch(() => [])).map((s) => s.trim()).slice(0, 10);
        throw new Error(
          `[${role}] 多选下拉「${label}」里没有「${optionText}」｜看见：${seen.join(' / ') || '（一个选项都没扫到，下拉可能没打开）'}`,
        );
      }
      await opt.click({ timeout: WAIT });
      await page.waitForTimeout(600);
      if (!ledger.touch(pageKey, ref.hit.key, role)) {
        throw new Error(`[${role}] 在「${label}」里点了「${optionText}」却记不进台账（键 ${ref.hit.key}）`);
      }
      return ref;
    },
    /**
     * 点**浮层**（`.ant-popover`）里的按钮并记账 —— `tapModal` 只覆盖 modal 与 drawer。
     *
     * 为什么需要它：勾列面板里那颗「全部显示」一直被流程用裸 `click()` 点，
     * 于是它"被点过"这件事在台账里不存在。平时浮层收起、它不进扫描，看不出问题；
     * 一旦有别的行为把浮层摊开（本轮新加的流程就是），它立刻变成一条
     * "界面看得见却没人操作过"的欠账，而 bless 掉它是错的 —— 那不是欠账，是记账漏了。
     */
    async tapOverlay(scopeKey, label) {
      const sel = '.ant-popover:not(.ant-popover-hidden)';
      const items = await inventory(page, sel);
      ledger.observe(scopeKey, role, items);
      const hit = items.find((i) => i.kind === '按钮' && norm(i.label).includes(norm(label)));
      if (!hit) {
        throw new Error(
          `[${role}] 浮层里找不到按钮「${label}」｜现有：` +
          (items.filter((i) => i.kind === '按钮').map((i) => i.label).join(' / ') || '（这个浮层里没有按钮）'),
        );
      }
      await page.locator(`${sel} button`).filter({ hasText: hit.label }).first().click({ timeout: WAIT });
      if (!ledger.touch(scopeKey, hit.key, role)) {
        throw new Error(`[${role}] 点了浮层里的「${label}」却记不进台账（键 ${hit.key}）`);
      }
      return hit;
    },
    /**
     * 往一个**靠 aria-label 认**的输入框里写值并记账（`InputNumber` 这类没有占位符的格子）。
     *
     * 为什么需要：`fill()` 靠 `getByPlaceholder` 找元素，而 `InputNumber` 没有 placeholder；
     * 用 `getByRole('spinbutton')` 裸填虽然能填上，但**台账不知道这件事发生过** ——
     * 于是那两格会被棘轮算成"界面看得见却没人操作过"（本轮实测就是这么红的）。
     */
    async fillAria(pageKey, aria, value) {
      const items = await inventory(page);
      ledger.observe(pageKey, role, items);
      const hit = items.find((i) => norm(i.label).includes(norm(aria)));
      if (!hit) {
        throw new Error(
          `[${role}] ${pageKey} 上找不到名为「${aria}」的输入框｜现有：`
          + items.filter((i) => i.kind === '输入框' || i.kind === '文本框').map((i) => i.label).join(' / ') || '（这一页没有输入框）',
        );
      }
      const box = page.locator(`input[aria-label="${aria}"]`).first();
      if ((await box.count()) === 0) {
        throw new Error(`[${role}] 台账里有「${aria}」，但按 aria-label 找不到那个 input`);
      }
      await box.fill(String(value));
      await page.waitForTimeout(400);
      if (!ledger.touch(pageKey, hit.key, role)) {
        throw new Error(`[${role}] 填了「${aria}」却记不进台账（键 ${hit.key}）`);
      }
      return box;
    },
    async waitForOverlayGone() {
      await page
        .waitForSelector('.ant-modal-wrap:visible, .ant-drawer-open', { state: 'hidden', timeout: 12_000 })
        .catch(() => fail('还有弹窗 / 抽屉没关掉，后续步骤会被遮罩吃掉点击'));
    },
    async timelineItems() {
      return page.locator('.ant-timeline-item').allInnerTexts();
    },
  };
}
