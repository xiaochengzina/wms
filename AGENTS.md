# 项目协作规定 —— 笔记本电脑仓库管理系统（WMS）

这个文件是**给人和 AI 助手共同读的**。动这个仓库的代码之前先读完它。

## 一、硬性规定：文档与代码同一次提交

**改了接口层就必须同时改文档，否则这次提交不算完成。**

具体到每次 `git commit` + `git push` 之前：

| 你改了什么 | 必须同步更新 |
|---|---|
| `src/server/routes/**`、`src/shared/**`（新增/改名/删端点、改参数、改返回字段、改权限） | `docs/接口清单.md` 对应条目 |
| 模块结构、库存引擎口径、数据模型、状态机、权限表、部署方式 | `docs/架构.md` |
| `prisma/schema.prisma`（任何结构变更） | 必须**同时生成迁移**并更新 `docs/架构.md` 的数据模型节，见下方「结构变更的正确姿势」 |
| 用户可见的功能、界面、操作步骤、运维方式 | `README.md` |
| 任何有行为意义的改动 | `CHANGELOG.md` 对应版本条目 |
| 做完一次审查（全量或专项） | `docs/审查发现.md` 追加一节（格式与严重度定义见 [docs/审查标准.md](docs/审查标准.md)） |

这条规定**有机械校验**，不靠自觉：

```bash
npm run test:docs      # 已并入 npm run check
```

它检查两件事：

1. **覆盖率** —— 代码里注册的每个端点都必须在 `docs/接口清单.md` 里出现；文档里也不能残留代码中已删除的端点。历史事故：`/stock/loans` 早已改名 `/loans` 而文档没跟着改，托盘依赖的 `/system/shutdown`、`/system/backups/run-local`、`/system/health-report` 三个端点从来没进过文档。
2. **同步性** —— 相对基线（默认 `origin/main`）改动落在 `src/server/**` 或 `src/shared/**` 却没有任何 `docs/**` 或 `README.md` 一起变，直接失败。

### 结构变更的正确姿势（踩过一次，别再踩）

改 `prisma/schema.prisma` 之后**只做 `db push` 是不够的**——必须留下迁移，并且重新生成客户端：

```bash
npm run prisma -- migrate dev --name 描述这次改了什么   # 开发期：生成 SQL + 应用 + 生成 client
# 或者手工生成后走正规流程：
npm run prisma -- migrate diff --from-url "file:.../data/wms.db" --to-schema-datamodel prisma/schema.prisma --script
npm run db:migrate     # 已经包含 generate，见下
```

**为什么 `db:migrate` 后面必须跟 `prisma generate`**：`migrate deploy` **不会**重新生成 Client。
2026-11-26 实际撞过一次：删掉几个没人用的 `extra` 列、迁移应用成功，但 Client 还按旧 schema 查询，
于是每个接口都返回 `P2022: The column main.Product.extra does not exist` —— **整套系统 500，
而模糊测试报的是"覆盖：出库 0 次"**（因为所有请求都失败了）。现在 `db:migrate` 已经串上 generate。

**加列/删列以外的东西更要写迁移**：`db push` 是"把库算成和 schema 一致"，它可能选择
建新表再搬数据这种你没预料的做法；迁移是"执行你写好的 SQL"，可 review、可回看、可带数据回填。

**两个"秒"不是一回事，别再并成一句**（2026-12-21 审查 P2-34：原文写"TX_OPTIONS 默认 5 秒"，
把两件事混成了一个数，会误导后面判断"多大批量会超时"）：
`TX_OPTIONS.timeout=30 秒` 是**交互式事务**的执行上限，`maxWait=15 秒` 是拿连接的上限；
而 SQLite 那个 **5 秒是 `PRAGMA busy_timeout`**（`src/server/db.ts:59`），管的是写锁冲突时
驱动内部最多等多久。判断"5000 台一次入库会不会超时"要看的是前者，不是后者。

**跑 `db:migrate` 之前先把服务停掉**（Windows）。`db:migrate` 是 `migrate deploy && prisma generate`
两步，而运行中的进程占着 `query_engine-windows.dll.node`，第二步会报
`EPERM: operation not permitted, rename ...query_engine-windows.dll.node` ——
**前半段已经成功**，于是数据库是新 schema、Client 还是旧 schema，
每个接口 500，正是上面 2026-11-26 那个雷的另一种引信。
停服务：`curl -X POST http://127.0.0.1/api/system/shutdown`（或 `npm run stop`）。

老库第一次用迁移前，先 `npm run db:baseline`（只补迁移历史，不动业务数据）。

**自检的临时实例现在也用 `migrate deploy` 建库**（2026-11-28 起，以前是 `db push`，见 `scripts/lib/instance.mjs`）。
两个好处：改完 `schema.prisma` 忘了生成迁移，`npm run check` 会在建库这一步直接红，
而不是"db push 把表建出来了、于是没人发现"；以及临时实例**带着迁移历史**，
和发布包的内置库一样 —— 薄升级那套判断（哪些迁移还没跑）在自检里才测得到真实现实。
代价是每条自检多花一两秒建库（`check` 与各段耗时**只在 `docs/工程门禁.md` §一 记一份**，这里不抄 —— 抄第二次就一定对不上）。

顺带一条已修的判据缺陷（同一天）：`db:baseline` 以前把 RedefineTables 的**中间表名**
（`new_Product`）当成"应该存在的表"，于是几乎每个真库都被判成"不是干净前缀"而拒绝基线化 ——
也就是预检那句"请先跑 npm run db:baseline"当时给的是一条跑不通的补救。
现在抽产物这件事收在 `src/shared/migration-artifacts.ts` 一份（顺着 `RENAME TO` 改写最终名字），
并有单测钉住"本仓库**每一条**迁移里不许出现 `new_` 开头的表名"（条数由测试自己数目录，别写死 —— 迁移只增不减，写死的数字每次发版都漂）。

### 特例：循环里动态注册的端点

静态扫描看不到 `for (const p of [...]) app.get(p, ...)` 这种写法，所以要在旁边的注释里声明：

```ts
/**
 * docs-endpoints: GET /api/stock/model-stats/export.xlsx, GET /api/stock/model-stats/export
 */
```

改路径时这行必须一起改，否则自检会报"文档有、代码无"。目前只有 `src/server/routes/stock.ts` 的机型统计导出用到。

## 二、改代码必须守住的八条底线

见 [README.md 第十二节](README.md)。摘要，完整表述以那里为准：

1. 序列号 = 单件实物，出库必须落到具体 SN，不能只减数量。
2. 流水（`StockLedger`）是唯一真相，只追加不修改；`StockBalance` 只是缓存；余额必须与在库 SN 数对得上。
3. 只有 `CONFIRMED` 才动库存；作废是反向冲销，不物理删除已发生的单据。
4. 撤销采购入库不删 SN 档案，转 `VOIDED`；归还/退货类单据同样可撤销。
5. 一台机器只有一个归属；同一「型号+CPU+显卡+内存+硬盘」只允许一个型号（`specKey` 唯一约束）。
6. **业务事实不寄存在审计日志里。** `AuditLog` 有保留期清理（默认 730 天，`audit.retentionDays`），
   任何"界面上要长期看到的东西"都必须有自己的表 —— `LocationMove`（库位移动记录）就是这么来的。
   以前它靠查 `AuditLog.detail` 的 JSON 拼出来，一旦审计被清理，业务历史就静默消失且不报错。
   要回答"谁在什么时候干了什么"才用审计日志。
7. **多语句写事务走 `db.ts` 的 `writeTx(...)`，不要直接 `prisma.$transaction`。** SQLite 只有一个写者，
   直接开事务会把"等写锁"的时间花在一条被占住的连接上；并发一高池子占满，连读都要排队
   （实测 2 核机 4 个并发入库：中位 5.2 秒、45% 报 500，CPU 空着）。写队列把等待挪到 JS 里。
   这条有机械校验（`npm run test:docs`）+ 并发自检（`npm run test:concurrency`）。
   **队列只有一个写者，所以"事务里逐件往返"是同一个病的另一半**：批量动作必须整批查、整批写
   （撤销 8000 台从逐件 13.3 秒 → 批量 1.45 秒）。配套两条硬线由 `test:conventions` 第 13、15 条守着：
   `writeTx` 必须显式带 `TX_OPTIONS`（`{ timeout: 30_000, maxWait: 15_000 }`，`src/server/services/stock/shared.ts:12`），以及 `in: [长列表]` 不许和否定过滤写在同一层
   （999 条过、1000 条 P2029 → 接口 500；那条线在 Prisma 的拆分器里，不在 SQLite 里）。
8. **相对导入必须写实际文件名 `.ts`，不要写 `.js`。** 服务端是 Node 原生类型剥离直接跑 `.ts`
   （要求 Node ≥ 22.18），Node **不会**把 `./env.js` 猜成 `./env.ts`；而 `tsc --noEmit` 两种都放过 ——
   类型检查全绿、生产一启动就 `ERR_MODULE_NOT_FOUND`，是最难发现的那类错。
   这条有机械校验（`npm run test:docs` 里的一条规则）。同理：不要再引入 tsx/esbuild 之类的转译器，
   它们会带来"每个平台一份原生二进制"这种只在现场暴露的依赖问题。

## 三、前端改动的约束

[DESIGN.md](DESIGN.md) 是前端唯一约定出处，其中列了「只 import、禁止修改」的基建文件清单和 antd v6 的 API 改名对照表。要点：

- 反馈只用 `App.useApp()` 拿到的 `message`/`modal`，**不要** import antd 静态方法（v6 不吃全局 context）。
- 页面内不写魔法色值，走 `theme.useToken()` 或从 `../theme` 引 `BRAND`/`CHART_COLORS`。
- 动过库存的写操作成功后调 `refreshStockViews(queryClient)`（[web/src/refresh.ts](web/src/refresh.ts)）——不要在页面里各写各的 `invalidateQueries`，漏掉一条不会报错，只会让人以为数据丢了。
- 库存派生视图的 queryKey 一律用 `stockKey('视图名', 参数)`（[web/src/queryKeys.ts](web/src/queryKeys.ts)）起头，**不要写 `queryKey: ['视图名']` 字面量**。
  刷新是按 `['stock']` 前缀整体失效，所以新页面用对了写法就自动被覆盖、不需要登记；用字面量数组就会落在前缀之外，又是一个"不报错、只让人以为数据丢了"的坑。
  这条有机械校验：`npm run test:querykey`（已并入 `npm run check`）。
- 各类**上限数字只用 `src/shared/constants.ts` 的 `LIMITS`**（分页深度、一次可核对的 SN 数、盘点扫码条数、导出行数、下拉商品条数），界面文案里的"一次最多 N 台"也从它取。
  不要再写 `const MAX_XXX = 500` —— 前后端各抄一份、改一处忘另一处，就是"界面放行、后端 400"。这条有机械校验（`npm run test:docs` 的一部分）。
- 认机的表格必须有「配置」列，拼法只用 `src/shared/spec.ts` 的 `specLine()`。
- 记录类时间只显示 `fmtDateTime`（[web/src/api.ts](web/src/api.ts)，**到秒**），导出的同一口径在
  [src/server/routes/history/sheets.ts](src/server/routes/history/sheets.ts) 的 `timeText`。
  **业务日期口径的列不要"顺手补上秒"**：`bizDate`、机器上的 `inboundAt` 在补录时本来就是当天 00:00，
  拼出 `00:00:00` 是假精度，反而更像"精确到某一秒"。
- 「出入库记录」（`GET /history`）**一条记录 = 一台机器**（同单各行同一个 `confirmedAt`），
  `total` 是行数不是单据数，作废/详情走 `orderId`（`id` 只是行键）。
  这一页**只显示操作时间**，别把业务日期再塞回去（2026-12-02 定：两个时间同屏，用户先问"哪个是真的"）；
  但 `from`/`to` 筛的仍是 `bizDate`，所以那一格必须带说明文字。这张表在 1080p 下总宽只剩
  47px 余量（1592 / 1639），**加列之前先量容器**——`fit-1080p` 会当场红，但它是界面自检，跑得慢。

## 四、自检命令

```bash
npm run check          # 类型检查 + 解析 41 项 + 完整性模糊测试 + 接口回归 611 项 + DTO 返回字段契约
                       # + 入参契约（zod ↔ 文档那段字段对账）+ queryKey 约定 6 项
                       # + 并发自检（6 个会话同时入库，测 5xx、p95、账实相符）
                       # + 崩溃自愈自检（逼服务自杀，断言它会自己活回来 + PID 落在临时目录）
                       # + 演示数据自检（小尺度造一份库再跑产品对账 + 结构断言，见 §六 那条已结案的 B2）
                       # + 版本变化自动备份自检 + 结构同步自检（两条都是 2026-12-01 随小包升级移除加的）
                       # + 文档漂移（实测 1 秒；上一版写 75 秒是旧的）
npm run test:browser   # 界面自检九步（桌面全流程 / 手机端逐页 / 标签 3 条 / 相机 / 二维码 / **界面走查（快档）** / 随机漫游）
                       # 清单只有一份：scripts/browser-suite.mjs，别在 package.json 里再抄一条"九步 &&链"
npm run test:walk:quick  # 走查快档：矩阵 + 弹窗枚举 + 除"逐页/逐格"横切之外的每条流程，**不比棘轮**
npm run test:browser:full  # 同样九步、走查换成全档（`verify` 用它，所以发版前覆盖 ≥ 日常）
npm run test:version-backup # 版本变化自动备份自检：同一个库反复启停，看它该备份时备份、失败时不挡启动
npm run test:sync-schema    # 结构同步自检：只差一条迁移 / 没有迁移历史 / 忘写迁移 / 备份做不成 四个分支
npm run test:ui        # 单独跑某一条：桌面端全流程 + 截图
npm run test:mobile    # 390×844 逐页查横向溢出（页面清单来自 NAV，漏页由 test:conventions 第 18 条抓）
npm run test:walk      # 界面走查：五个角色各从界面登录，验菜单/直达 URL 的权限矩阵，
                       # 并把「页面 × 控件」的覆盖台账打印出来（未覆盖清单只许变短，按键名逐条比）。
                       # 每次操作还记"是谁点的"，报告单独列「只有 admin 点过」那一批 ——
                       # 总数一样时，仓管那条动线可能一步没走（有**两条**只许变短的键名基线：
                       # `walk-untouched.json` = 没人点过；`walk-warehouse-untouched.json` = 仓管进得去那页、
                       # 却没被仓管自己点过。后者的范围口径是"进不去的页面与被权限收口的页面级按钮不算他的账，
                       # 但弹窗/抽屉里的控件一律算"——浮层只有打开后才存在，谁扫到它都不代表谁能看见它）
                       # 调试开关：WALK_ROLES / WALK_FLOW（逗号分隔片段，开启时跳过棘轮比对）；档位：--quick
                       # 它防的不是"改坏了"（那是 test:ui 的活），是"你以为测全了、其实漏了一整个入口"
npm run test:roam      # 界面随机漫游：固定种子（可复现）先覆盖后随机，禁点名单外的控件逐个点，
                       # 每步之后查"空白页 / 横向溢出 / 错误页 / 5xx / 写请求 4xx / 对账冒新问题"
                       # 探索性跑法：ROAM_SEED=random ROAM_STEPS=400 npm run test:roam
npm run verify         # 发版前跑这个 = check + test:browser:full（都自带临时实例；
                       # 走查这一支发版跑**全档**，所以发版前的覆盖面比日常那次只多不少）
```

**每条规矩由谁守着、分档可信度、哪些只有注释没有断言**，见 [docs/工程门禁.md](docs/工程门禁.md)
（那里是唯一出处，本节只留最常用的几条命令，别再往这里加清单）。

**自检一律是"自带环境"的**（2026-11-27 起）：`scripts/lib/instance.mjs` 会起一个独立临时实例
——独立临时库 + 空闲端口 + 灌演示数据 + 跑完自杀，界面类自检还会先按需重建 `dist/web`。
所以**不需要事先 `npm start`，也不要有别的服务占着端口**，`check` 在任何干净机器上都能跑通。
之前这里写的是"`test:api` 要连一个已经在跑的服务，缺演示数据会有 14 项假失败"——那句话现在不成立了。

**为什么值得为这件事单独做一层**：那句话不是"不方便"，是**假绿**。旧写法下"181 项全绿"
并不蕴含"当前这份代码是对的"——服务起着但跑的是改动前的代码，就全绿给你看。这一轮改架构时
它一共咬了四次（ECONNREFUSED、14 项假失败、测的是旧进程、全线 500 只报成"覆盖：出库 0 次"），
而且 `test:label-pages` 因为不在 `check` 里、选择器早就被界面重构改掉了也没人发现——
换成自带环境后第一次跑就把它抓出来了。

还剩下的两个坑：

- **想对着一个已在跑的实例复现现象**（比如部署环境上的问题），显式设 `WMS_URL=http://127.0.0.1`；
  不设就是自建临时实例。此时脚本里的清理段会跟着 `WMS_DB_FILE` 走，不会砍到正式库。
- **别把自检管道进 `tail`/`head`**：`npm run check | tail -80` 的退出码是 `tail` 的，失败会看起来像成功。要么直接跑，要么先重定向到文件再取 `$?`。

自检脚本的清理段统一走 `scripts/lib/db-url.mjs`：跑临时实例时必须让它跟着 `WMS_DB_FILE` 走，否则前面测得再干净，最后几刀 `deleteMany` 仍砍在默认库上。

界面自检里"等某个元素出现"的超时只用 `scripts/lib/browser.mjs` 的 `WAIT`，**不要写 `timeout: 15000` 这类就地数字**。
`test:browser` 连着跑好几支界面自检（每支自建一个临时实例）时机器是忙的，固定短超时会表现成"一条红 + 后面全部级联红"
（一步点击超时 → 抽屉留在打开状态 → 后续每步点不动），看着像代码坏了，其实只是慢。

## 五、发布与版本

- 版本号只在 `package.json` 的 `version` 写一次；服务端运行时读它，前端通过 `/api/health` 拿。**不要在第二处写死版本号。**
- 发版固定**两个文件**：`npm run release` 一次出 `release/wms-<版本>-linux.tar.gz`
  （Linux 服务器，机器自己装 Node）与 `release/wms-<版本>-setup.exe`（Windows 安装程序，给不懂技术的人）。
  **Windows 不再有绿色解压 zip**（2026-12-01 定，在那之前是三个文件）：Setup.exe 的源那份 staging
  照旧会建（`release/wms-<版本>-win`，安装程序的镜像 = 它去掉 `data/backups/logs`），只是不再压出去。
  **2026-12-01 起不再出薄升级包**（原来每平台多两个 `wms-<版本>-upgrade-<win|linux>.tar`）：
  覆盖安装不动 `data/`、备份恢复兜得住现场、更新本来就不常做，
  不值得为省一次重装保留一条"换掉正在运行的程序文件"的路径。
  **"覆盖安装不动 `data/`"是谁保证的，别记成"Inno 的属性"**：两个产物都不带 `data/wms.db`，
  首启由 `src/server/boot.mjs` 从 `data/wms-template.db` 建库（`package-check` 断言包里不许有这个文件，
  少模板则当场红）。同一天之前，整包带着建好的空库，而《安装说明》只写了一句"不要覆盖 data/"——
  Linux 上照字面解压就把现场数据库换掉了，且服务照常启动不报错。
  **别再恢复成"小包 / 含依赖 / 绿色版"三种模式，也别把 Windows 的解压 zip 加回来** ——
  多一条路只是让"这次发哪些文件"每次都要重新想一遍（2026-12-01 一天之内连着删了两条：薄升级包、绿色 zip）。
- **包里只带运行时需要的那一份**（2026-12-01 定，同一天下午）。收掉的是 `docs/`、`web/` 前端源码、
  `README.md`、`AGENTS.md`、`DESIGN.md`、`CHANGELOG.md`、`package-lock.json`、`tsconfig.json`、
  `vite.config.ts`，以及 `scripts/` 里没被运行时引用到的那几十个门禁脚本。
  理由不是体积（约 180 个文件 / 3.9MB，占整包 1.8%），是**这些东西本就不该外发**：
  包里那份 `CHANGELOG.md` 实测有 4 处已销毁云机的公网 IP，`AGENTS.md` 第六节写着默认口令和
  没做的加固，`docs/审查发现.md` 是一份 299KB 的缺陷清单。文件仍在仓库里，需要时从仓库取。
  以前那句"协作规定与设计约定要跟着包走，接手的人先看这三份"仍然成立，但承担它的位置换成了
  **仓库 + 随包的《安装说明.txt》**。**别再往 `RUNTIME_INCLUDE` 里加回文档**：
  `package-check` 有一条"客户用的包里不该有这些文件"的断言顶着，加了会当场红。
  `scripts/` 留哪几个**不写死清单**，由 `trimToRuntime()` 从包内实际引用算闭包 ——
  `src/server/services/relaunch.ts` 是在运行时 spawn `scripts/restart-after.mjs` 的，
  手写清单必漏这种，而漏掉的表现只在客户现场看得见（"恢复完数据服务起不来"）。
  读法（怎么算"点名了一个脚本"）只有 `scripts/lib/package-refs.mjs` 一份，打包与核对共用。

- **远端只有一个要维护**（2026-12-02 定，同一天改口过一次）：`github` =
  `https://github.com/xiaochengzina/wms.git` 是**公开主仓库**，提交、标签、发布都只认它，
  而且 `branch.main.remote` 已经指到它（2026-12-02 设，`git push --dry-run` 实测
  「Pushing to https://github.com/…」），**所以裸 `git push` / `git push --tags` 就是推主仓库**。
  `origin` = Gitee 是**私人备用仓库，不要求同步**，要推它得显式写 `git push origin …`。
  他的原话是「Gitee不管了，反正是私人仓库」。
  **origin 的地址已换成 SSH**（`git@gitee.com:xiaochengzina/wms.git`）：Gitee 对 HTTPS 密码推送
  开了 2FA 拦截（403 要私人令牌），而本机那把 `~/.ssh/id_ed25519.pub` 加进他账号之后就通了 ——
  **别再试着用 HTTPS 推 Gitee**，那条每次都会撞 403。
  截至本次同步：Gitee `main` = 主仓库同一个提交，**标签一个都没有**（`v0.1.9` 只挂在 GitHub，
  旧的 v0.0.1/v0.1.6/v0.1.7 两边都删了）。别把 Gitee 当"有没有发布"的参照物 —— 看发布只看 GitHub Release。
  他知道这个公开仓库里带着 `docs/审查发现.md`（缺陷清单）、本节下面的默认口令与未做加固、
  `CHANGELOG.md` 里已销毁云机的公网 IP —— **这是知情后的选择，别再当待修泄露反复提**；
  但**新增文件时先想一想是不是又一批"发布包里不许带"的东西**。
- 发版：改 `version` → `npm run verify`（= `check` + `test:browser:full`）→ `npm run release`
  → `npm run test:installer`（真装 / 真覆盖 / 真卸载 —— 发版动作的一部分，不是可选的）
  → 提交并打 tag → **两个文件传到 GitHub Release**（`gh release create v<版本> …`），Gitee 只同步代码与 tag。
  发版细节与升级/回滚步骤以 [README.md 第九节](README.md) 和 [docs/运维手册.md](docs/运维手册.md) 为准，本文件不复述。
- 打包机需要：Git Bash 的 **GNU tar**（Windows 自带的 bsdtar 会段错误并静默少文件）、
  **Inno Setup 6**（打 `Setup.exe` 用的 `ISCC.exe`；`winget install --id JRSoftware.InnoSetup -e` 装的是用户级，
  在 `%LOCALAPPDATA%\Programs\Inno Setup 6\`，不在 Program Files —— 找不到时脚本会报出这三条候选路径与env 变量 `WMS_ISCC`）、
  能访问 npm registry、以及跑过 `npm run prisma -- generate`
  （`schema.prisma` 的 `binaryTargets` 里要有 Linux 目标，否则服务器上 PrismaClient 连不上库）。
  **跑 generate 之前必须先停服务**——运行中的进程占着查询引擎 DLL，替换会 `EPERM`，
  结果是"库是新 schema、Client 是旧的"，每个接口 500（见第四节）。
- 打完包之后要真验一次安装链路：`npm run test:installer`
  （真装到 `.artifacts\installer-*` → 放哨兵 → 真覆盖安装 → 真静默卸载，
  断言"覆盖安装不动 data\"与"卸载保留 data\"；它要弹一次 UAC，所以不进 `check`，也不进 `verify`
  —— `verify` 在出包**之前**跑，那时还没有 `Setup.exe` 可装）。
- **打 tag 和发版是单独的决定**，不要和日常代码提交混在一起做。

## 六、明确不处理的项（决定，不是遗漏）

下面三件是**评估后决定不做**的。看到它们不要"顺手修一下"，也不要当成 bug 报上来——
除非文末的复核条件被触发。决定于 2026-11-26，前提是本系统是**纯局域网内部服务**。

| 项 | 现状 | 为什么不修 | 什么情况下要重新评估 |
|---|---|---|---|
| 首登强制改密 | 默认口令 `admin/123456`，只在 seed 时提示修改，不强制 | 内网单点部署，改密流程带来的摩擦大于收益 | 系统暴露到 VPN/外网、或多租户网络、或有外部人员访问 |
| `data/certs/key.pem` 权限收紧 | 用系统默认权限，没有额外设 ACL | ① 自签证书本来就不被任何设备信任，泄露后果是内网中间人，不是凭据失窃；② Windows 上 `fs.chmod` 只映射到"只读属性"，真要收紧必须调 `icacls`，复杂度和收益不匹配 | 证书换成受信任 CA 签发的（那时私钥才真正值得保护） |
| 防爆破计数器持久化 | `routes/auth.ts` 的失败计数在内存 Map 里：重启清零、只按来源 IP | 持久化会让每次登录失败都产生一次数据库写；内网下"重启即重置计数器"可接受。清理与耗时枚举已修，剩下的是这个权衡 | 出现真实的口令爆破尝试，或部署到不可信网络 |

### 2026-12-01 追加两件、2026-12-21 追加一件（同样是决定，不是遗漏）

| 项 | 现状 | 为什么不修 | 什么情况下要重新评估 |
|---|---|---|---|
| **型号档案页（`Product` 的界面入口）** | `Product` 整张表**没有任何界面入口**：`POST /products`、`PUT /products/:id`、`/products/:id/toggle` 三个端点都在，`web/src` 里的调用次数是 0。型号只能由采购入库 / 换绑自动新建，之后它的档案成本 / 售价 / 品牌 / 机型 / 屏幕 / 颜色 / 最低库存**只能在 API / 对接里改** | 他要的只是"改这一台机器"，而那件事已经由「单据中心 → 修改这台机器」覆盖（含这台自己的成本与备注）。做一页档案 CRUD，等于把"改一台"和"改整份档案、影响同型号 N 台"两个后果完全不同的动作摆进同一个界面，误操作面比它解决的问题大 | 出现"要批量纠正型号档案"的真实需求；或者自动新建的档案多到成本 / 售价空缺开始影响报表（**库存金额不受影响**，那一栏算的是每台机器自己的入库成本） |
| **自动化测试工具不再扩容** | 停在 2026-12-01 这一版：`check`（24 条约定 + 611 项接口回归 + 57 项单元 + 18 项演示数据断言 + 并发 + 崩溃自愈 + 版本变化自动备份 + 结构同步四分支 + 文档漂移 + queryKey / 入参 / DTO 契约）+ 九步界面自检（41 条真动作流程 + 随机漫游 + 两条只许变短的台账棘轮。流程数现数自 `node -e "import('./scripts/walk-flows.mjs').then(m=>console.log(m.FLOWS.length))"`；上一版这里写 35，本轮加 5 条 —— 「批量序列号」那一格、「出库直接写客户名」那一条、「改档案后记录里那一行的『查档案』跳转」、「连扫收回」那条弹窗、两张日报表那两颗按钮，五句都是"接口有断言、界面没人点过"，第一条还被棘轮当场红出来）+ 安装链路（`test:installer`，要弹一次 UAC，只能人点） | 边际收益已经掉到零以下：本轮新加的三条判据里，**两条的第一版自己是错的**（指路词表收了字段名于是放过本次那个错；演示库那条"不在库不许有腿"摘掉半个条件照样全绿）。每加一条判据都要付维护费，而付的人是我，不是他 | 出现一次"他在演示 / 使用时点出来的缺陷，而现有任何判据都没红" —— 那不叫扩容，那叫补一条本来就该有的 |
| **Linux 包的实机更新链路（v0.2.0 起暂不验）** | 上一次真机验证停在 v0.1.6→v0.1.7（`docs/审查发现.md` 的《专项：Linux 更新链路实机》）。v0.2.0 带了四条真迁移（`20261221000000_inbound_line_handler`、`20261221090000_stocktake_spec_filter`，加上上线前加固那轮的 `20261222003000_serial_updated_at_index`、`20261222010000_session_token_hash`）却没在 Linux 上重跑那条链路，`test:installer` 又只测 Windows 且要弹 UAC | 他 2026-12-21 明确决定：**生产只上 Windows，Linux 这台不发也不测**。发不出去的东西不需要为它付真机验证的时间 | 一旦决定给任何 Linux 机器部署（含"顺手也发一份"）—— 那时必须先跑真机链路（首装建库、覆盖不动 `data/`、真迁移、无历史拒绝、`重置数据.sh`、版本变化备份）再发 |



**"停在现在这个程度"具体是什么意思**：已有判据坏了要修、口径变了要跟着改（改了界面显示口径必须搜一遍谁在拿旧口径做判据），
但**不要新增"再防一类错"的门禁**。要防的新错误形态，优先靠已有机制自动覆盖：接口层改动由 `test:docs` 与
`test:param-contract` 拦，数据口径由 `verifyBalances` 的哨兵与演示数据断言拦，控件覆盖由走查台账与两条棘轮拦。

**已经修掉、不要重复评估的**：失败计数 Map 永不清理、用户名不存在时跳过散列（可按耗时枚举）、
本机端点的浏览器跨站防护、日期入参校验、500 回显内部错误、外键错误码映射。
**造数工具的 B2（演示库悬空出库单号）已于 2026-11-29 结案** —— 生成器改成"先有事件时间线、
所有表从时间线派生"，并接上门禁 `npm run test:demo-data`（同一批还修掉 571 条未来时间戳与
`bookedAt` 全 NULL，并给演示库加了第二个仓库 `WH002 分仓（华东）` + 每仓一个正好放满的限容货架，
让"调拨 → 撤销调拨"和"满位拦下"在界面上直接点得到；详见 `docs/审查发现.md` 那两节）。
**它的重新评估条件已经触发**：这份库正被当成演示数据用，所以它必须自洽。

## 七、不要提交的东西

`data/`（数据库，含真实业务数据）、`backups/`、`logs/`、`.artifacts/`（自检截图与临时库）、`.env`、`dist/`、`node_modules/`、`release/` 都已在 `.gitignore` 里。

`docs/images/*.png` 是界面截图，**由 `npm run docs:shot` 生成**（自带临时实例 + 演示数据，
不需要事先启服务，也不会碰仓库里那份正式库）。以前是手工截的，于是 11-26 那一轮一直用到
12-01 界面重构之后 —— 菜单、表格、按钮全变了而 README 还挂着旧画面。
**界面动过（`web/src/pages/**` 有实质变化）就重跑一次**，别把手工截的图当"更新过"。
现在共 15 张（NAV 每个页面一张 + 标签 + 手机端；**桌面那张按目标分辨率 1920×1080 截** —— 1600 宽下内容区只有 1319px，最宽的出入库记录表会被横向滚动切掉三列，图就把页面说坏了），**少哪一页是脚本自己从 `readNav()` 算的**，
所以加了页面忘了配图，它会当场说出来。出库 / 盘点 / 单据中心三张是"造过状态"的样子
（扫 2 台、建一张整仓盘点单、查一台机器的履历），造状态那一步在 `PAGES` 的 `prep` 里。

重新截屏后仍然要**逐张看图**（这条不靠脚本兜底）：
2026-11-26 那批核实过客户名（广州锐创、深圳云图）与序列号前缀（`C02…` 仿 MacBook）都来自
`prisma/seed.ts` 的演示数据；2026-12-01 重截的这一批同样只有那份名单。
脚本能机械核的三样已经钉在 `docs-shot.mjs` 里（画面上出现公网地址 / `C:\Users\` / 计算机名
就当场红），每一屏的文字还会导出到 `.artifacts/docs-shot-text.txt` 供对着核 ——
**但"这个名字是不是真实存在的公司"仍然只有人能判断**。
另外注意：界面左下角印着版本号，所以每次发版后这批图都会变成"旧版本的样子"。
