/**
 * ESLint 配置（扁平格式）。
 *
 * 定位要说清楚：**自制自检脚本仍然是主力门禁**（见 `docs/工程门禁.md`），
 * ESLint 补的是它们天然查不到的两类：作用域里的低级错误和"写法不一致"。
 *
 * 规则选取的标准只有一条：**这条规则现在就能全仓通过，或者它报的东西我真的会去改。**
 * 一条长期红着的规则不是提醒，是噪音——它教会人的是"忽略 lint 输出"，
 * 而这正是本项目反复批评的"假绿"的反面版本（假红看多了就当真绿）。
 * 所以：
 *   - `no-explicit-any` 设成 warn 而不是 error：`tx: any` 这类是 Prisma 事务句柄的刻意妥协，
 *     一次性清零属于重构工程，不该由 lint 逼着改；warn 让它可见、可统计，但不拦提交。
 *   - `no-empty` 允许空 catch：本仓库有大量"清理失败不算错"的空 catch，那是有意的
 *     （见 `services/restore.ts` 的注释）。真要查的是"吞掉错误却不留一句日志"，
 *     那个用 `no-empty` 查不出来，只能靠 review。
 */
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'release/**',
      '.artifacts/**',
      'data/**',
      'backups/**',
      'logs/**',
      'web/src/**/*.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // 真会咬人的几条，保持 error
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
      'prefer-const': ['error', { destructuring: 'all' }],
      'no-console': 'off', // 服务端就是靠 console 打日志（日志文件里那些 [writeQueue]/[fatal] 行）
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-useless-escape': 'error',
      'no-async-promise-executor': 'error',
      'no-shadow': 'off', // 与 TS 的重复检查冲突，且本仓库变量名重叠无害
      /**
       * `no-undef` 关掉，不是因为它没价值，而是**在这个仓库里由 TypeScript 做更准**：
       * ESLint 要正确判断就得逐目录声明 browser/node globals，配错就是一片
       * "`console` is not defined" 的假红（第一版就报了 691 个错，绝大多数是它）。
       * 而 `tsc` 已经在 `typecheck` 里对 `.ts/.tsx` 查未定义符号，且知道真实环境。
       * 纯 `.mjs` 脚本本来就在自检里跑一遍，跑不动立刻可见。
       */
      'no-undef': 'off',
      /**
       * 全角空格在**中文界面文案里是排版手段**（如库位下拉的 "A-01-01 接名称" 之间那个宽空格），
       * 不是隐形字符事故。只放过模板字符串里的，代码结构里的照样报。
       */
      'no-irregular-whitespace': ['error', { skipTemplates: true }],
      /**
       * 降级为 warn 的理由要说清：命中的 10 处全是
       * `let data = null; try { data = await ... } catch {}` 这种**故意的**写法——
       * 先声明是为了在 catch 之后还能读到值。改成 error 的结局是逼人写成
       * `let data; if (...) { data = ... }` 之类的绕法，可读性更差。
       * 留 warn 让它可统计：真要收敛时先看数量，而不是让门禁天天红。
       */
      'no-useless-assignment': 'warn',

      // 可见但不拦提交
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        // 下划线前缀是"我知道它没用到，是签名要求"的通行记号
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // 类型断言在这个代码库里是 Prisma 无 schema 类型时的主要手段，量太大不适合拦
      '@typescript-eslint/no-non-null-assertion': 'off',
      // 空函数体在 React 组件与占位回调里合法
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // 自检脚本允许 console 之外的宽松度更低（它们是给人看的输出）
    files: ['scripts/**/*.mjs'],
    rules: { 'no-console': 'off' },
  },
);
