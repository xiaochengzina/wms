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
      // **组件自带的装饰性按钮不进台账**（清除 × / 密码眼睛 / 弹窗右上 X）。
      // 它们是 antd 自己的像素，走的是组件内部的 `onClear` / `onCancel`，不会因为我们的改动而坏；
      // 而它们的 `aria-label` 来自 antd 的 zh_CN locale（`global.clear = '清除'`），
      // 不排掉的话每个 `allowClear` 输入框都给台账添一条 `按钮|清除` ——
      // 本轮实测：未覆盖 253 条里有 26 条是这类（`清除` 11 页 + `关闭` 13 处 + `显示` 2 处），
      // 把真正"没人点过的功能入口"埋在噪声里。类名是 2026-11-30 用临时实例现场量的
      // （`.artifacts/probe-chrome.mjs`，脚本已删，结论在这），**别改成按标签名排除** ——
      // 标签随语言包变，而且那正是"第二处真相"。
      el.closest('.ant-input-clear-icon, .ant-input-password-icon, .ant-select-clear, .ant-modal-close, .ant-drawer-close, .ant-typography-copy');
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
      // （旧的"只数条数"判据对这件事完全是绿的）。取身份一律「静态标识优先」：
      // aria-label → placeholder 属性 → 组件里那个占位符节点 → 所属 Form.Item 的 label → 可见文本；
      // **下拉已经有值时不取可见文本**（那就是数据），宁可记成 `(无名)` 也不把数据写进键名。
      // 占位符排在 Form.Item 标签之前是有原因的：`makeToolkit.fill()` 靠"按占位符找输入框"，
      // 键里的文本换成标签名之后那条 locator 就找不到了（既有流程会整条断在填字段那一步）。
      const fiLabel = (el.closest('.ant-form-item')?.querySelector('label')?.textContent || '').replace(/\s+/g, '').replace(/[:：]\s*$/, '');
      const phText = (el.querySelector('[class*="placeholder"]')?.textContent || '').replace(/\s+/g, '').trim();
      const staticText = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || phText || fiLabel).replace(/\s+/g, ' ').trim();
      const asText = kind === '按钮' || kind === '链接' || kind === '标签页' || kind === '分段' || kind === '菜单项' || kind === '可点格子';
      const text = asText
        ? (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim()
        : (staticText || (kind === '下拉' ? '' : (el.textContent || '').replace(/\s+/g, ' ').trim()));
      if (!text && kind !== '输入框' && kind !== '搜索框' && kind !== '下拉' && kind !== '文本框') continue;
      const label = text.slice(0, 26) || '(无名)';
      const n = (seen.get(kind + label) ?? 0) + 1;
      seen.set(kind + label, n);
      out.push({ kind, label, nth: n, key: `${kind}|${label}` });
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
      window.print = () => undefined;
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
      if (!ledger.touch('@header', trigItem.key)) fail(`点开了下拉「${d.menu}」却记不进 @header 台账（键 ${trigItem.key}）`);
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
    if (openerItem) ledger.touch(scope, openerItem.key);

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
  return String(key).replace(/\d+(?=\s*(?:台|张|条|个|页|份|次))/g, 'N');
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
   * 但记下"哪些角色看得见它"，报告里能看出某个入口是不是只有 admin 才摸得到。
   */
  observe(pageKey, role, items) {
    for (const it of items) {
      const k = `${pageKey}::${normKey(it.key)}`;
      const cur = this.seen.get(k);
      if (!cur) this.seen.set(k, { pageKey, roles: [role], touched: false, ...it });
      else if (!cur.roles.includes(role)) cur.roles.push(role);
    }
    return this.seen.size;
  }

  /**
   * 记一笔"这个控件真的被操作过"。
   * 返回 false 表示台账里没有这个键 —— 调用方必须把这种"点了但没记账"报成失败：
   * 否则场景里写错一个键名，每步都显示 ✓ 而覆盖率一步没动。
   */
  touch(pageKey, key) {
    const k = `${pageKey}::${normKey(key)}`;
    const hit = this.seen.get(k);
    if (!hit) return false;
    hit.touched = true;
    return true;
  }

  untouched() {
    return [...this.seen.entries()].filter(([, v]) => !v.touched).map(([k]) => k);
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
      if (!ledger.touch(pageKey, hit.key)) throw new Error(`[${role}] 切到「${label}」却记不进台账`);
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
      if (!ledger.touch(scopeKey, trigKey)) throw new Error(`[${role}] 点开了「${trigger}」却记不进台账`);
      const items = await inventory(page, '.ant-dropdown');
      ledger.observe(scopeKey, role, items);
      const hit = items.find((i) => norm(i.label).includes(norm(item)));
      if (!hit) {
        throw new Error(`[${role}] 下拉「${trigger}」里找不到「${item}」｜现有：${items.map((i) => i.label).join(' / ') || '（一个都没扫到，菜单可能没开）'}`);
      }
      await page.locator('.ant-dropdown-menu-item', { hasText: item }).first().click({ timeout: WAIT });
      if (!ledger.touch(scopeKey, hit.key)) throw new Error(`[${role}] 点了菜单项「${item}」却记不进台账（键 ${hit.key}）`);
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
      if (!ledger.touch(scopeKey, hit.key)) throw new Error(`[${role}] 填了「${label}」却记不进台账`);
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
      if (!ledger.touch(pageKey, key)) throw new Error(`[${role}] 点了「${aria}」却记不进台账`);
    },
    /** 只点弹窗 / 抽屉里的按钮（`tap` 是全页找，会把页面控件记进 `scopeKey` 名下） */
    async tapModal(scopeKey, label) {
      const items = await inventory(page, '.ant-modal-wrap, .ant-drawer-open');
      ledger.observe(scopeKey, role, items);
      const hit = items.find((i) => i.kind === '按钮' && norm(i.label).includes(norm(label)));
      if (!hit) {
        throw new Error(`[${role}] 弹窗里找不到按钮「${label}」｜现有：${items.filter((i) => i.kind === '按钮').map((i) => i.label).join(' / ')}`);
      }
      await page.locator('.ant-modal-wrap button, .ant-drawer-open button').filter({ hasText: hit.label }).first().click({ timeout: WAIT });
      if (!ledger.touch(scopeKey, hit.key)) throw new Error(`[${role}] 点了弹窗里的「${label}」却记不进台账（键 ${hit.key}）`);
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
      if (!ledger.touch(scopeKey, key)) throw new Error(`[${role}] 点了顶栏「${aria}」却记不进台账`);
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
      if (!ledger.touch(pageKey, hit.key)) throw new Error(`[${role}] 点了「${label}」却记不进台账（键 ${hit.key}）`);
      return hit;
    },
    /** 往输入框 / 文本框里写东西也算一次真实操作（很多缺陷只在"填了值之后"才出现） */
    async fill(pageKey, label, value) {
      const hit = await findControl(pageKey, label, null);
      const box = page.getByPlaceholder(hit.label.slice(0, 12)).first();
      if ((await box.count()) === 0) throw new Error(`[${role}]「${label}」在台账里，但按占位符找不到输入框`);
      await box.fill(value);
      await page.waitForTimeout(600);
      if (!ledger.touch(pageKey, hit.key)) throw new Error(`[${role}] 填了「${label}」却记不进台账`);
      return box;
    },
    async selectOption(pageKey, label, optionText) {
      const hit = await findControl(pageKey, label, '下拉');
      await page.locator('.ant-select').filter({ hasText: hit.label }).first().click({ timeout: WAIT });
      await page
        .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content')
        .filter({ hasText: optionText })
        .first()
        .click({ timeout: WAIT });
      await page.waitForTimeout(500);
      if (!ledger.touch(pageKey, hit.key)) throw new Error(`[${role}] 选了「${label}」却记不进台账`);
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
