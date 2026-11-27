// 验证 installCrashHandlers 真的接住了未处理的 Promise 拒绝：
// 应当打出 [fatal] 并以退出码 1 结束，而不是 Node 默认那坨无人可读的堆栈
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = process.cwd();
const code = `
  const { installCrashHandlers } = await import('./src/server/services/relaunch.ts');
  installCrashHandlers();
  console.log('HANDLERS_OK');
  Promise.reject(new Error('模拟一处漏掉的 catch'));
  setInterval(() => {}, 100);   // 撑着事件循环，看它会不会自己崩
`;

const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
  cwd: ROOT,
  encoding: 'utf8',
  timeout: 20000,
  env: {
    ...process.env,
    // 不允许自愈：这条只验"兜底有没有接住 + 报得清楚吗"，不想真拉一个进程出来
    WMS_NO_RELAUNCH: '1',
    WMS_DB_FILE: path.join(ROOT, '.artifacts', `nonexist-${Date.now()}.db`),
  },
});

const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
let fails = 0;
const ok = (c, m) => {
  console.log(`  ${c ? '✓' : '✗'} ${m}`);
  if (!c) fails++;
};

ok(out.includes('HANDLERS_OK'), '兜底能在加载业务代码之前装上');
ok(/\[fatal\] 未处理的 Promise 拒绝/.test(out), `未处理的拒绝被接住并打出人话（而不是 Node 默认那段裸堆栈）`);
ok(out.includes('模拟一处漏掉的 catch'), '原始错误信息保留在日志里（否则事后无从查起）');
ok(r.status === 1, `进程以退出码 1 结束（实测 ${r.status}）—— 非 0 才不会被 systemd 读成"干净退出"`);
ok(!out.includes('已经安排自动拉起') && out.includes('WMS_NO_RELAUNCH') === false, 'WMS_NO_RELAUNCH=1 时不会拉新进程（自检实例不会留孤儿）');

console.log('\n--- 实际输出 ---');
console.log(out.split('\n').slice(0, 12).join('\n'));
console.log(fails ? `\n✗ ${fails} 项不通过` : '\n✓ 崩溃兜底自检通过');
process.exit(fails ? 1 : 0);
