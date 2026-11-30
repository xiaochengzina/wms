/**
 * 其它界面自检引用过哪些控件名 —— 给走查台账补一句口径用。
 *
 * 为什么需要它：台账只记"走查自己点过的东西"，`ui-check` / `mobile-check` / 标签那几支
 * 各记各的账。于是"未覆盖 253 条"这句话很容易被读成"有 253 个东西没人测"，
 * 而实际有一批（导出 Excel、保存设置、筛选重置……）是别的自检每天在点的。
 * **这不是把两个数相加成一个绿灯** —— 它只回答"这个控件有没有被任何一支界面自检引用过"，
 * 引用不等于点成功，所以措辞一律写"引用过"。
 *
 * 出处不手写文件名单：扫 `scripts/*.mjs` 里**会启动浏览器的那些**（按 `launchBrowser(` 现查）。
 * 手写名单的话，新增一支自检会静默漏在统计外 —— 正是这套代码最忌的第二处真相。
 */
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
/** Windows 下 `fileURLToPath` 之外还得自己补这一步：`new URL().pathname` 会给出 `/D:/…` */
const asPath = (u) => path.resolve(decodeURIComponent(String(u).replace(/^file:\/\//, '').replace(/^\/([A-Za-z]:)/, '$1')));
const SCRIPTS = path.resolve(HERE, '..');

/** 剥掉整行注释：注释里写的 `getByText('刷新')` 不是引用 */
function codeOnly(src) {
  return src
    .split('\n')
    .map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l))
    .join('\n');
}

/** `/登\s*录/` 这种正则里的 `\s*` 是 antd 两字按钮的空格，比较时要抹掉 */
function norm(s) {
  return String(s)
    .replace(/\\s\*/g, '')
    .replace(/\\s\+/g, ' ')
    .replace(/\\[.*+?^${}()|[\]\\]/g, '')
    .replace(/\s+/g, '')
    // 与 `lib/walk.mjs` 的 `normKey()` 同一口径：**"数字 + 量词"归一成 N**。
    // 不归一的话 `getByRole('button', { name: /移动 1 台/ })` 对不上台账里的 `按钮|移动 N 台`，
    // 于是"其实点过的按钮"被算成"谁都没碰过"（本轮实测就是这么漏的）。
    .replace(/\d+(?=\s*[台张条个页份次])/g, 'N')
    .trim();
}

const REF_RE = /getByRole|getByText|getByPlaceholder|getByLabel|hasText|name:|title:|aria-label=/;
/**
 * 一行里**写给人看的那半句**（日志、断言文案、报错）里的中文不是控件名。
 * 只截掉这半句，而不是丢掉整行 —— `if (!(await page.getByText('库位分布').count())) bad.push('…')`
 * 这种写法很常见，整行跳过会把真引用一起扔了（第一版就是这么干的，71 → 54）。
 */
const PROSE_SPLIT = /(?:errors|bad|notes)\.push|console\.(log|error|warn)|warn\(|throw new Error/;
/** 单引号字面量或正则字面量 */
const LIT_RE = /'([^'\n]{2,})'|\/([^/\n]{2,})\/[gimsuy]*/g;
/** 中文开头的片段（不依赖引号怎么配对） */
const CN_RE = /[一-鿿][^'"`\n]{0,24}/g;

/**
 * @param {string} self 本次走查自己的文件（`walkthrough.mjs` 的绝对路径），它不算"别处"
 * @returns {{ names: Set<string>, files: string[] }}
 */
export function namesReferencedElsewhere(self) {
  const names = new Set();
  const files = [];
  for (const e of fs.readdirSync(SCRIPTS)) {
    if (!e.endsWith('.mjs')) continue;
    const p = path.join(SCRIPTS, e);
    if (asPath(self) === path.resolve(p)) continue;
    const src = codeOnly(fs.readFileSync(p, 'utf8'));
    if (!/launchBrowser\(/.test(src)) continue;
    files.push(e);
    for (const line of src.split('\n')) {
      if (!REF_RE.test(line)) continue;
      // 只截掉"写给人看的那半句"（日志 / 断言文案），中文**从剩下的部分**取：
      // 整行跳过会把 `if (!(await page.getByText('库位分布').count())) bad.push('…')` 里的真引用扔掉
      // （第一版就是这么干的，71 → 54）；不截的话又会把断言文案里的「确认入库」当成有人点过（更糟）。
      const head = line.split(PROSE_SPLIT)[0];
      // 两种取法并用：**引号 / 正则字面量**（覆盖 `getByText('库位分布')`、`/查\s*询/`），
      // 以及**中文片段**（覆盖 `locator('a', { hasText: '查看全部' })` —— 那行里单字符 `'a'`
      // 会让引号配对整体错位，只靠字面量就会漏）。两者取并集，漏报最少。
      for (const m of head.matchAll(LIT_RE)) {
        const v = norm(m[1] ?? m[2] ?? '');
        if (v.length >= 2 && /[一-鿿]/.test(v)) names.add(v);
      }
      for (const m of head.matchAll(CN_RE)) {
        const v = norm(m[0]);
        if (v.length >= 2) names.add(v);
      }
    }
  }
  return { names, files };
}

/**
 * 台账里的一个控件标签，是否被别处引用过。
 *
 * **这是下界**：`ui-check` 点弹窗主按钮用的是 `visibleOk()` 这类按类名选的助手
 * （"当前可见的那个 `.ant-btn-primary`"），句子中没有按钮文字，名字匹配自然抓不到它 ——
 * 于是 `确认归还` / `确认续借` 这些会被算成"谁都没引用过"，而实际上归还那条链路
 * ui-check 是真点到底并回接口对过账的（`ui-check.mjs:2052` 起）。
 * 报数时宁可少报覆盖率，也不要反过来把这个数当"这些按钮都没测"。
 *
 * 规则刻意保守：**完全相等**，或者"较长的一侧被另一侧整段包含"。
 * 双向裸包含会误报 —— 例如大屏格子 `可点格子|库位 A-01-01 A区 1号架 1层，4 台`
 * 会被别处那句 `getByText('库位')` 命中（两字的泛称），于是"没点过的东西"被算成"测过了"。
 * 这种方向的错比漏报危险得多，所以短名字只认全等。
 */
export function referencedElsewhere(label, names) {
  const l = norm(label).replace(/…/g, '');
  if (l.length < 2) return false;
  for (const n of names) {
    if (n.length < 2) continue;
    if (n === l) return true;
    if (n.length >= 3 && l.includes(n)) return true;
    if (l.length >= 4 && n.includes(l)) return true;
  }
  return false;
}

/**
 * 弹窗主按钮（`确认归还` / `确定作废` / `确认停用` …）。
 *
 * 界面自检点它们有两种写法：按文字，或按 `.ant-btn-primary` 类名（`ui-check` 的 `visibleOk`）。
 * 后者句子里没有按钮文字，**名字匹配对这一类没有判断力** —— 所以单独数一个数,
 * 而不是把它们混进"谁都没碰过"里虚报欠账。
 * （`visibleOk` 现在点之前会先核对按钮文案与弹窗里的 SN，见 `ui-check.mjs` 那条注释。）
 */
export function isDialogPrimary(key) {
  return /^(?:确认|确定)/.test(String(key).slice(String(key).indexOf('|') + 1));
}
