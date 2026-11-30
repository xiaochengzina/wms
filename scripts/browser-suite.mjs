/**
 * `npm run test:browser` 的编排器。
 *
 * 为什么从 package.json 里那串 `&&` 搬出来：界自检一共九支，**走查那一支还分两档**
 * （快档给日常、全档给发版前）。写在 package.json 里就只有两种表达法 ——
 * 要么把九步抄两遍（两份清单，正是这个项目反复吃亏的"同一个概念两个实现"：
 * 加一支自检时忘了同步另一份，于是 `test:browser:full` 少跑几支而照样绿），
 * 要么在 npm 脚本里写环境变量（`set FOO=1&&` 是 cmd 的写法，Linux 上跑不动，
 * 而发版包要在两台机器上出，见 `AGENTS.md` 第五节）。
 * 搬成一个只有十几行的 runner，两个问题一起没有。
 *
 * 用法：
 *   node scripts/browser-suite.mjs            快档走查（日常）
 *   node scripts/browser-suite.mjs --full     全档走查（`npm run verify` 用这个）
 *
 * 语义与 `&&` 链一致：**任何一步失败就停在这里**，退出码就是那一步的退出码。
 * （以前踩过：把自检管道进 `tail`，退出码变成 `tail` 的，失败看着像成功。
 *   这里同理 —— 编排器不能把某一步的红吞成自己的绿。）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FULL = process.argv.includes('--full');
const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));

/** 九步的**唯一清单**。加一支界面自检就改这里，不要回 package.json 里抄第二份 */
const STEPS = [
  'test:ui',
  'test:mobile',
  'test:label',
  'test:label-pages',
  'test:label-shot',
  'test:camera',
  'test:qr',
  FULL ? 'test:walk' : 'test:walk:quick',
  'test:roam',
];

// 编排器自己也不能是死的：清单被改空 / 脚本名写错，都必须当场红，而不是"零步全过"
if (STEPS.length < 8) throw new Error(`界面自检只剩 ${STEPS.length} 步（少于 8 步 = 有自检从编排器里掉了）`);
for (const s of STEPS) {
  if (!pkg.scripts[s]) throw new Error(`package.json 里没有 "${s}" 这条脚本，编排器却要点它 —— 改名之后这支自检就不跑了`);
}

// `--list` 只报清单、不跑任何东西：档位有没有选对（走查那一步是 `test:walk` 还是 `test:walk:quick`）
// 十秒就能核对，不必为了看一眼而把二十分钟的整批跑起来
if (process.argv.includes('--list')) {
  console.log(`${FULL ? '全档' : '快档'}：${STEPS.join(' → ')}`);
  process.exit(0);
}

console.log(`\n界面自检 ${STEPS.length} 步，走查档位：${FULL ? '全档（test:walk）' : '快档（test:walk:quick）'}\n`);
const t0 = Date.now();
const marks = [];
for (const [i, step] of STEPS.entries()) {
  const s = Date.now();
  console.log(`\n===== ${i + 1}/${STEPS.length} ${step} =====`);
  const r = spawnSync('npm', ['run', step], { stdio: 'inherit', shell: process.platform === 'win32' });
  marks.push([step, (Date.now() - s) / 1000]);
  if (r.status !== 0) {
    console.log(`\n✗ ${step} 失败（退出码 ${r.status ?? '信号终止'}），后面 ${STEPS.length - i - 1} 步没跑`);
    console.log(`已跑各步耗时：${marks.map(([n, d]) => `${n} ${d.toFixed(0)}s`).join(' ｜ ')}`);
    process.exit(r.status ?? 1);
  }
}
console.log(
  `\n✓ 界面自检 ${STEPS.length} 步全过，合计 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`
  + `｜各步：${marks.map(([n, d]) => `${n.replace('test:', '')} ${d.toFixed(0)}s`).join('、')}`,
);
