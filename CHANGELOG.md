# 更新日志

本项目遵循"可靠性优先"的演进原则。版本号说明：
- `0.x` 阶段：功能逐步完善，允许破坏性调整
- 从 `0.1.0` 起：进入"可正式使用"的加固阶段，重点转向数据完整性、并发安全、故障恢复

---

## v0.1.3（测试版 · 未打 tag）—— 全项目审查与文档体系

### 审查体系（2026-11-28 全量审查）

- 新增 **`docs/审查标准.md`**：规定审查怎么做——七个维度、P0-P3 分级与处理时限、什么才算一条发现
  （位置 / 证据 / 触发条件 / 后果四件缺一不可，且必须标"确认缺陷 / 可疑待确认 / 设计取舍"）、
  量化红线、审查流程、报告格式与必填节、复审触发条件。核心一条是：
  **每条规矩要么变成会失败的机器断言，要么明确登记为"靠人自觉"并写清代价** ——
  本项目没有第二双眼睛，"再看一遍"抓不到自己的盲区。
- 新增 **`docs/审查发现.md`**：本轮全量审查的结论。四路并行审查（服务端 / 数据层 / 前端 / 工程基建），
  回收后逐条复验，**推翻 15 条听起来更像真的的结论**（含"前端不在 typecheck 范围内"、
  "Linux 包缺 Prisma 引擎"、"e2e 首条失败即中断 240 项"、一个**根本不存在的 `test-refresh-coverage.mjs`**、
  以及我自己写错定级的一条），
  全部记在那份文件的"被推翻的结论"节里，防止下一轮重新提。
  确认的问题：**2 个 P0**（写路径自杀后 Windows 无人拉起；已发布包里「更新数据库结构.bat」
  指向包里被明令禁止的 tsx）、**16 个 P1**、约 40 个 P2。
- 顺手改掉本轮抓到的文档漂移（数字全部按实测重写）：端点数 **82 → 87**（README 两处 + 接口清单开头）、
  接口回归 **251 → 307** 项（README / AGENTS / 扩展指南）、`npm run check` **约 20 秒 → 58 秒**、
  `test:browser` **2 分 10 秒 → 59 秒**、技术栈 **Ant Design 5 → 6**、
  扩展指南里那句 `npx tsx scripts/parser-check.ts` → `npm run test:parser`（tsx 早已移除）。
- 实测基线补记：`npm run check` 全绿 58 秒 / `test:browser` 59 秒 / 并发自检 6 会话 72 请求 5xx=0、p95 45ms。


第一次"整个仓库系统性过一遍"：后端、前端、文档与代码一致性、基础设施与脚本四路并行审查，
逐条验证后修掉阻断级缺陷与真 bug，并补齐文档与一条**可机械校验**的协作规定。

### 崩溃自愈（P0-1）

- **写路径自杀之后，Windows 上真的会有人把它拉回来**。`writeQueue.ts` 那句"服务退出由 systemd/托盘
  重新拉起"此前是**假的**：全仓库只有 `restore.ts` 认 systemd 的环境变量，托盘那个每秒探活的线程只改图标
  颜色、不重启进程，`autostart.ts` 只管登录自启。于是那次"自愈"把"一个卡死的写"升级成了
  "整套系统永久停服"，而且现场看着一切正常。现在拉起逻辑抽成 `services/relaunch.ts` 给恢复流程和
  崩溃路径共用，`boot.mjs` 在加载业务代码之前装上 `unhandledRejection` / `uncaughtException` 兜底
  （Node ≥15 会把未处理的拒绝直接终止进程，实测 v24），并给连续崩溃加了刹车（5 分钟内第 3 次就不再拉起，
  免得一个必现的崩溃变成无限重启、把日志刷满还冲掉现场）。
- **两个坑都是实测出来的，不是推演**：① `spawn` 是异步的，`scheduleRelaunch()` 之后紧跟
  `process.exit()` 会让子进程**根本没被创建** —— 日志照打"已安排自动拉起"，端口却再没人监听；
  必须等 `child.on('spawn')` 再退。② `scripts/lib/paths.mjs` 里误写了 TS 类型标注，
  而 Node **不在 `.mjs` 里剥类型** → 整条自愈链在第一步就 SyntaxError。
- **PID 文件与日志现在跟着数据库走**（新增 `scripts/lib/paths.mjs` 作为唯一出处）：
  写死 `<项目>/data/server.pid` 的话，临时实例自愈会把**正式实例**的 PID 顶掉，
  之后 `npm run stop` 砍不到真正在跑的进程。顺带把散在三处的 `PORT` 解析收成一份，
  并把优先序改成"`process.env.PORT` 优先于 `.env`"——临时实例的端口只存在于环境变量里。
- **新增 `npm run test:crash`** 并并入 `check`：把写队列上界压到 0 毫秒逼出真实自杀，
  断言"端口先死、60 秒内自己回来、PID 落在临时目录没有覆盖正式那份"。
  用 1 毫秒压不出稳定自杀（登录会在定时器开火前跑完），实测前 4 笔写正常返回 200、第 5 笔才死。

### 工程门禁（本轮新增，全部零依赖）

- **新增 `scripts/conventions-check.mjs`（`npm run test:conventions`，已并入 `check`）**，
  把六条一直只写在注释里的规矩变成会点名到 `文件:行` 的断言：
  ① 查询串不许 `req.query as Record<...>` 裸转；② **所有写都要排进写队列**
  （以前 `docs-drift-check` 只 grep `prisma.$transaction(`，于是它一边打印
  "✓ 写事务都走 writeTx"一边放着 15 处裸写 —— 那就是本轮唯一实锤的假绿）；
  ③ 代码里不许再引用转译器 tsx；④ **`.mjs` 里不许出现 TS 类型标注**
  （Node 不在 `.mjs` 里剥类型，写了就是运行时 SyntaxError —— 本轮崩溃自愈链就断在这一句上）；
  ⑤ 自检里不许有恒真断言；⑥ 相对导入不许写 `.js`。
- **这条检查一次就抓到三件真事**：`index.ts` 启动探针两条裸写、
  `e2e-api.mjs:917` 那句 `check('演示借出数据已还原', true)`（上面 reloan/confirm 的返回一个都没判，
  所以它无论发生什么都会打 ✓ —— 已改成验机器状态真的回到 LOANED 并挂着出库单号）。
- **`.editorconfig`**：仓库里同时存在 CRLF 与 LF 文件，而两种都"跑得过去"，
  差别只在两处：shell 脚本混进回车符时 Linux 报 `bash: command not found`（脚本名后面那个
  回车就是证据）；以及按换行 split 的代码扫描遇到 CRLF 文件会 0 命中还不报错
  （本轮我自己写补丁脚本时踩了后者）。
- **`.githooks/pre-commit` + `pre-push`**：提交前跑"快的"（typecheck / test:docs / test:conventions /
  test:querykey），推送前跑 `npm run check`。**钩子目录需要每台机器自己启用一次**：
  `git config core.hooksPath .githooks`（我没有替你改 git 配置）。
  慢的几项刻意不进 pre-commit —— 门禁一旦慢到让人想 `--no-verify`，它就等于不存在。

### 数据层：把两条"只写在注释里的口径"落到数据库上

- **`Product.specKey` 改成 NOT NULL**（底线 5 以前只是约定）。可空 + `@unique` 在 SQLite 里
  **等于没有约束**：唯一索引不管 NULL，而 `findUnique({where:{specKey}})` 也永远匹配不到 NULL 行 ——
  于是老库没跑过 `db:backfill-spec`、或恢复了一份早于该特性的备份之后，同一配置会继续裂成两个 SKU，
  而 A（流水重算==余额）和 G（余额==在库 SN 数）两条对账**都查不出来**：数量对、状态也对，
  只有"这批机器被记在两个型号名下"是错的。
  迁移 `20261128120000_spec_key_not_null` 把历史 NULL 行填成 `'LEGACY:' || id` 而**不是在 SQL 里重算规范键**：
  SQLite 压不出 JS 那种"连续空白折成一格"，重算会把两个真不同的配置算成同一个键、
  再被唯一索引当成重复行合并掉 —— 那是静默的错误数据，比留着 NULL 更糟。
  真要合并仍走 `npm run db:backfill-spec`（用的是 `specKeyOf` 同一份 JS 实现）。
  本机实测：历史 NULL 行 **0 条**（所以这条在这里是"防未来"而不是"补旧账"），迁移后 `PRAGMA table_info` 确认 NOT NULL 生效。
- **生产体检从 2 条不变量扩到 7 条**：`/stock/verify` 过去只查 A 和 G，而模糊测试里断言的
  B1/B2/B3/C/D 五条**正式系统被违反后永远不会被发现**（界面照常显示、体检照常报平）。
  现在五条都进 `verifyBalances`（都是走索引的便宜查询），返回体新增 `invariants` 与 `sentinels`。
  **过程里我自己造了一个假绿**：第一版把列名写成 `balanceQty`（实际叫 `qty`），
  SQL 每次都抛异常、被 catch 记成 `found: -1`，而 `ok` 依然是 `true` ——
  跑不起来却报全绿的哨兵比没有哨兵更危险。现在哨兵执行失败会推一条 `SENTINEL_ERROR` 让体检变成不通过，
  并加了断言"五条都必须返回可判定的结果"。
- **`db:baseline` 不再"看见 User 表就把 8 条全标已应用"**：改为从每条迁移的 SQL 里抽出
  它应当引入的表/列/索引，逐个到库里探测，只把**确实是干净前缀**的那几条记成已应用；
  判定出现非单调（前面缺、后面却有）时**中止并要求人工**——基线化是在对历史签字，
  签错的后果是以后每次 `db:migrate` 要么跳过该做的 ALTER、要么重跑已做过的 CREATE。
- **`npm run prisma -- <破坏性子命令>` 不再会砍错库**：`env.ts` 会无条件覆写 `DATABASE_URL`，
  所以 `DATABASE_URL=file:./tmp.db npm run prisma -- migrate reset` 实际执行在 `data/wms.db` 上
  （本机有正式实例在跑，这是一条"你以为是临时库"的毁灭路径；`AGENTS.md` 记过同一根因的自检版）。
  现在外部显式给的 URL 优先，且 `reset/deploy/dev/push` 会把目标库打出来。
- **补四条索引**：`OutboundOrder.warehouseId`（出库列表要按仓库筛，InboundOrder 早有、这边是漏加）
  与商品/入库/出库三张主列表的 `createdAt`（都是 `orderBy: {createdAt desc}`，缺索引就是全表扫再排序）。
- `schema.prisma` 里 `StockLedger.bizType` 的注释清单与 `shared/constants.ts` 对齐
  （原来少一多半、还留着一个不存在的 `ADJUST`；这行注释是这套口径的出处）。
  **但 `InboundOrder.status` 那条注释没动**：`VOIDED` 是**序列号**的状态，
  单据状态本来就只有 DRAFT/CONFIRMED/CANCELLED —— 审查里报的"缺 VOIDED"是误报。

### 工程结构：tsconfig 拆分与清库护栏

- **`npm run typecheck` 现在分两份跑**：`tsconfig.server.json`（`src/server`、`src/shared`、`prisma`、
  `scripts`，带 `types:["node"]`）与 `tsconfig.web.json`（只 `web/src`，**不给 node 类型**）。
  以前一份 tsconfig 同时服务两侧，`types:["node"]` 把 Node 全局灌进浏览器代码 ——
  `process.env` / `Buffer` / `__dirname` 在前端也能通过类型检查，要到运行时才
  `process is not defined`。**变异测试验过这条拦截是真的**：往 `web/src` 塞一句
  `process.env.NODE_ENV` → `TS2591: Cannot find name 'process'`，删掉探针即 0 错误。
  根 tsconfig 保留给编辑器用（`typecheck:all` 仍可跑整体）。
- **开 `noUnusedLocals` / `noUnusedParameters`**（12 处一次清掉：6 个死 import、
  两个"算完没用上"的局部变量 `pastedRow.filled` 与 `stock.ts` 循环里解构的 `sns`）。
  查过这两处不是逻辑漏洞，只是死值。
- **`prisma/clear.ts` 加护栏**：以前是 12 行 `deleteMany` 一路砍到底，无确认、无 `--yes`、
  也**不告诉你它准备砍哪个库** —— 而本仓库已经栽过两次"以为在动临时库、其实砍的是默认库"
  （自检清理段的 `db-url.mjs`、`npm run prisma -- migrate reset`）。
  现在默认是 dry-run：打印目标库路径 + 各表行数后退出并置非零码，必须显式 `--yes` 才动手；
  同时补清 `LocationMove`（原来不清，清完留下一批指向已删机器的孤儿移动记录）。
  实测：不加 `--yes` 跑完打印"序列号 74、入库单 462…"后退出 1，数据一行没少。

### 权限粒度与前端正确性

- **撤销已确认单据独立成 `order:cancel` 一档**。以前撤销跟着 `inbound:write` / `outbound:write`，
  而销售角色天然有 `outbound:write` —— 销售能在无人复核下撤销别人确认的出库单、把库存反向冲回来，
  等于"开单的人"和"改账的人"是同一个权限。撤销会产生反向流水、改变机器状态，
  不是"删掉刚才点错的那一下"。**拆得尽量小**：作废草稿仍只要 `:write`
  （草稿只占着 SN、没动库存，是丢弃自己的未完工单；一起抬走会让销售连误建的草稿都清不掉）。
  新档给 `ADMIN` / `WAREHOUSE`（仓管才是发现扫错码的人），不给 `SALES`。
- **报废与调拨另外要求 `stock:adjust`**，由 `OUTBOUND_TYPES[type].minPermission` 声明，
  `/history/dict` 回传。放在元数据里和 `requiresPartner` 同一个理由：
  一条规则有三个消费者（服务端校验、界面藏按钮、自检换身份下单），手抄三份必有人漏一处。
- **前端：请求失败不再被显示成"数据是空的"**（本轮最贵的一类，因为它发生在看库存的界面上）：
  新增 `<LoadError>`，`Screen` 的库位明细、`Inbound` 的库位下拉与待确认草稿、`Loans` 的归还库位
  全部区分开 `isError` 与"真的是空"；`Money` 不再把 `0` 当空值（服务端确实会写 `unitPriceCents: 0`，
  零元单据以前和"没填"长得一模一样）。
- **前端：抽 `useSnResolve()`** 共用序列号解析（debounce + `LIMITS.serialResolve` 预检 + 错误可见），
  出库与库位页接上 —— 以前同一件事有两份实现，库位页那份既无上限预检也无错误提示，
  贴 600 个号只得到"已识别 600 个 / 移动 0 台"。
- 入库页「配置」列改用 `specLine()`（手拼会漏掉"空显卡=核显"，
  而那条规矩存在的理由就是"之前三处各写一种拼法导致台账对不上"）；
  `localStorage` 读写包 try/catch（阻止站点数据时是抛异常而非返回 null，而外壳在 ErrorBoundary 之外）；
  `can()` 参数收成 `Permission` 联合类型；撤销按钮的可见性与服务端档位对齐。

### 接口层健壮性（第三轮审查 P1/P2）

- **查询串终于有校验了**：新增 `listQuery(req)`，12 个列表接口的 `req.query as Record<string,string>`
  全部换掉。那个断言以前是谎话 —— Fastify 对重复键给出**数组**，于是
  `GET /stock/serials?q=a&q=b`、`GET /partners?q=x&q=y` 实测直接 **500**（请求体 22/22 都有 Zod，
  查询串 0/12 有）。现在重复键报 400 并点名是哪个键。新增 6 项回归断言（含"单次查询不被误伤"的反向断言）。
- **改草稿的状态检查移进事务**（`claimDraft`）：`PUT /inbound/:id`、`/outbound/:id` 原来是
  事务外读状态、事务内 `deleteMany(明细) + create`。中间只要有人确认了这张单，
  就会把**已记账**单据的机器集合换掉而流水仍是原来那批 —— 余额和 SN 都没动，所以
  A（流水重算==余额）与 G（余额==在库 SN 数）两条对账**都查不出来**，撤销时按新明细冲错机器。
  解法和"双击确认只成一次"一样：条件写进 UPDATE 让数据库判。
- **删库位不再是"先数后删"**：`count` 与 `delete` 现在同一个 `writeTx`。原来那对语句之间有窗口，
  而 `SerialItem.locationId` 的外键是 `ON DELETE SET NULL`（init 迁移实测），
  并发移库会把机器搬进去再被静默抹掉库位 —— 正是那句注释想防的事。
- **改密/停用与踢会话变成原子**：`POST /users/:id/reset-password`、`/auth/change-password`、
  `PUT /users/:id` 原来都是两条裸写。第二条失败 = "密码已改但旧会话在别的设备还能用"、
  界面却回"失败"，管理员会以为没改成再点一次。`PUT /users/:id` 里
  "至少保留一个启用的管理员"那个**数出来的**判据也移进了事务（读在事务外时，两人同时降号
  会各自看到 adminCount=2、双双通过，系统一个管理员都不剩）。
- **单位编码不再是读全表算 max+1**：实测 **8 个并发「新建客户」只有 1 个成功**，
  其余 7 个拿到同一个号，撞唯一索引后被翻成两种互不相干的错误
  （自家的"编码 KH0003 已存在"和兜底的"数据重复，违反唯一性约束"）。
  现在取号与建号在同一个写事务里（写队列串行化 → 竞态从根上不存在）。
  仍然取 `max` 而不是只信计数器：历史库里一堆手工号，纯计数器会和实际号段脱节、从此每次新增都撞车。
- **手工填的商品编码不再永久堵住自动发号**：新增 `bumpProductSkuPast()`。
  原来发号器停在 5 而有人手工建了 `LN0007`，之后每次自动发号都算出 LN0007 撞车，
  表现像"自动编码坏了"，只能永远手工填号。
- **`PUT /products/:id` 不能再绕开停用守卫**：以前 schema 用 `.partial()`，`active` 是可写字段，
  实测 `PUT {active:false}` 直接 200 绕过"还有在库机器不许停用" —— 商品从下拉消失、
  在库机器还挂在它身上，界面再也开不出这个型号的单。现在 PUT 明确拒绝 `active` 并指路。
- **按序列号搜流水终于搜得到**：`where.OR` 里写的是 `{ serialId: { contains } }`，
  而 `serialId` 是 cuid、操作员输入的是机身上的 SN —— 实测真 SN 返回 0 条、改用内部 id 才出得来，
  同时对最大的那张表做全表扫。改为走 `serial.sn` 关系（顺带把 `bizNo` 也纳入，这才是"这台机器经历了什么"）。
- **单条写补进写队列**（档案 / 用户 / 会话 / 盘点 / 体检存档 / 备份设置共 15 处）。
  `writeQueue.ts` 早就论证过"登录、审计这类单条写也要排队，否则写路径卡死时看门狗数不到它、
  自愈链永远不触发"，而实际只有 3 处照做。现在它们撞长事务时是排队或明确的 503，
  不再是 5 秒 `busy_timeout` 之后的裸 500 `database is locked`。
- **配置填错不再变成"查不到的启动失败"**：`PORT`/`HTTPS_PORT`/`SESSION_DAYS` 原来是裸 `Number()`，
  `PORT=8O80` 得到 NaN，`listen({port: NaN})` 报的 `uv_addr_info_error` 和"端口被占用"长得一模一样。
  现在当场警告并回落到默认值；启动失败的 `EADDRINUSE`/`EACCES` 也分别说清怎么办
  （绿色包是双击启动的，控制台一闪就没，那句原文对使用者毫无意义）。
- **流水的 `q` 参数补进接口文档**（以前它存在但从未登记，参数级别的同步没有任何机械校验）。
- `schema.prisma` 里 `bizType` 的注释清单与 `shared/constants.ts` 对齐（原来少一多半、
  还留着一个不存在的 `ADJUST`，而注释是这套口径的出处）。

### 发布与依赖（P0-2）

- **绿色包的「更新数据库结构.bat」修好了 —— 它在已发布的 v0.1.3 包里是坏的**。生成时写的是
  `node_modules\tsx\dist\cli.mjs scripts\sync-schema.mjs`，而同一个包的 `package-check.mjs:52`
  正是**断言包里不许有 tsx** 的那一条。于是"唯一的双击升级入口"指向一个必然不存在的文件，
  一执行就 `Cannot find module`；两条规定各自都"对"，合起来是坏的，因为没有任何一方检查
  "脚本引用的东西在不在包里"。现在 bat 用裸 node（Node 22.18+ 自带类型剥离），
  并给 `package-check` 补上那条"引用可满足性"检查 —— 注意它**必须先剥注释再匹配**，
  第一版没剥，把 `package.mjs` 里解释这段历史的注释本身判成了违规。
- **内置库改为用 `migrate deploy` 建**（原来是 `db push --skip-generate`）。实测原包里
  `_prisma_migrations` 命中 **0 次**，即"带着 8 条迁移却没有迁移历史"：从包安装的实例第一次补
  `db:migrate` 就会重跑 init 撞 `table already exists`，而补救用的 `db:baseline` 是开发机脚本、
  《安装说明》从未提过。打包末尾现在自动跑 `migrate status` 自证，不是 "up to date" 就不产出文件。
- **打包不再经过 `npx`**。`npx tsx prisma/seed.ts` 能跑通只是因为打包机的 `npm-cache/_npx` 里
  还留着上一次下载的残留（`npm ls tsx` 是空的）—— 换一台干净离线机器发版，会在第一步断掉，
  而且报的是"下载失败"，看不出和发版有什么关系。
- **`package.json` 的依赖分类改正**：react / react-dom / antd / @ant-design/icons /
  @tanstack/react-query / react-router-dom / dayjs / @zxing/browser / jsbarcode 这 9 个纯前端包
  移到 `devDependencies`（服务端只 import 7 个包，已 grep 核实）。以前它们错在 `dependencies`，
  才需要发布脚本里那份手工 PRUNE 清单去把它们捞回来。并加了一条断言：
  **`dependencies` 里的任何一个包都不许出现在 PRUNE 里** —— 打脸的后果是"打包成功、
  装到服务器上第一次请求才 Cannot find module"，那是只在另一台机器上发生、最难查的一类现场。
- **删掉 `package.json` 的 `allowScripts` 字段**：npm 核心不读它，全仓也没有任何消费者（grep 只命中定义处），
  而且键名钉死了精确版本，一升级就静默失配 —— **留着它的代价不是没用，而是让人以为供应链脚本被管过**。
  本项目的实际管控是"人工 review `package-lock.json`"。
- **`scripts/install-autostart.ps1` 去掉重复的 BOM**（头 12 字节实测是 `EF BB BF EF BB BF`，
  另两个 ps1 都是单 BOM）。PowerShell 会把第二个 BOM 当正文，第 1 行直接解析失败 → 这脚本从没跑起来过。
- **`package.mjs` 不再对未知参数装聋**：以前 `--hepl` 或任何拼错的 flag 会被静默忽略，
  然后闷头把两个包都打一遍（robocopy + tar 几分钟，还覆盖 `release/`）。现在未知参数直接报错退出，
  并补了 `--help`。
- **`npm run setup` 补上 `db:sync`**：新克隆按文档跑完 `setup` 后拿不到结构指纹文件，
  而这是文档给新手的第一条命令。

### 正确性（后端）

- **撤销冲销的流水补记 `occurredAt`**：三处 `reverseRows` 都省略了这个字段，落到 `@default(now())`。
  撤销一张三个月前的补录单，IN 腿在三个月前、OUT 腿在今天 —— 大屏趋势、流水筛选、历史记录全部错位，
  而这正是同文件调拨那处注释自己写下的理由。现在冲销记在**被冲那一笔的时间**上，
  作废单在任何一个时间桶里净额都是零。
- **归还"建草稿 + 确认"收进同一个事务**：`/loans/:id/return` 原来分两个事务、靠 catch 里补偿作废，
  进程挂在中间就留下孤儿 DRAFT 单。`/inbound/quick` 早就改成同事务了，这条没跟上。
- **「调拨入库」不再接受建单**：`RETURN_INBOUND_STATUS` 里没有 TRANSFER，它的确认路径恒定失败，
  等于让人建一张永远确认不了的死单。跨仓移动本来由「调拨出库」一张单写完两腿流水。
  `INBOUND_TYPES.TRANSFER` 保留，让历史草稿还能渲染出中文名。
- **改库位补上归属校验**：`PUT /warehouses/:id/locations/:locationId` 整个没用过路径上的 `:id`，
  任何有 `warehouse:write` 的角色都能改到别人仓库的库位（同文件删除分支是有这道守卫的）。

### 安全

- **本机免登录端点挡住浏览器跨站请求**：`/system/shutdown`、`/system/backups/run-local`、
  `/system/autostart` 原来只凭回环地址放行。而"在服务器那台机器的浏览器里挂一个网页"发出来的
  跨站 POST 恰好就是来自 127.0.0.1、不带 Cookie 的请求 —— 任何人诱使运维打开一个网页就能关停系统
  或刷满备份目录。现在要求：带 `Origin` 必须同源、带 `Sec-Fetch-Site` 必须 same-origin/none；
  本机进程（托盘、curl、PowerShell、脚本）不带这些头，正常放行。
- **日期入参全部校验**：`bizDate`/`dueDate`/`from`/`to` 原来是裸 `new Date(...)`，无效值得到
  Invalid Date 后一路传到 Prisma 才炸，抛的是没有 `statusCode` 的校验错误 → 落进 500 分支，
  而 `isProd` 为假时还会把含完整请求体的 Prisma 原文回给客户端。现在统一 400 + 中文原因。
- **未预期错误不再回显内部信息**：500 一律只回一句通用提示，原始错误进日志
  （`npm start` 不设 `NODE_ENV`，原来那条"开发模式才泄露"的分支实际上是默认路径）。
- **Prisma 错误码补映射**：`P2003`/`P2014`（外键）以前落 500，现在 409 + 中文说明。
- **翻页深度上界 10000 条**：`/history` 是"两张表各取到 skip+take 再合并排序"，
  `?page=999999&pageSize=500` 会把单据表连同明细整表载入内存。

### 前端

- **补打标签不再丢「入库人」**：`labelOfSerial` 没带 `handler`，而 `/stock/resolve` 的返回里也从来没有
  这个字段 —— 顶栏补打和库位批量补打出来的标签，都比入库时自动打印少一行。入库人/备注的归一逻辑
  从 `/stock/serials` 里抽成 `attachHandler()`，两个接口共用（"两处各写一遍"正是这类缺陷的成因）。
- **动过库存的刷新收成一处**：新增 `web/src/refresh.ts`。各页面原来自己列 `invalidateQueries`，
  已经漏过三次（借出后待还清单看不到、刚入库的机器在库位查询里查不到、移位后移动记录不更新），
  而漏掉的那条不会报错，只会让人以为数据丢了。
- **入库页 SN 输入框不再比同排高 5px**：带 `suffix`（相机按钮）的 Input，affix wrapper 默认由内容撑高，
  而 antd 小按钮 27px 比文字行高 22px —— 于是那个框 41px、同排其它 36px，旁边的「入库人/备注」被衬得偏小。
  现在把 wrapper 高度锁在 `token.controlHeight`（`style` 在带前后缀时正是落在 wrapper 上）。
  **按钮尺寸没动**：它是手机上的点击目标，缩到行高就不够按了 —— 第一版这么改过，量出来 22×22 后回退。
  实测十个框现在全是 36.0px，相机弹窗仍能正常打开。
- 入库页「确认入库」按钮补上 `inbound:write` 判断（SALES/VIEWER 原来能整页填完再吃 403）；
  待还导出的「配置」列改用 `specLine()`（手拼会丢"核显"兜底，导出列和界面不一致）；
  两处 antd v6 违规写法（`Tag bordered`、`Drawer width`）按 DESIGN.md 改正。

### 运维脚本

- **`backfill-serial-remark.mjs` 不再硬编码 `D:/WMS`**：它绕过 `.env`/`WMS_DB_FILE` 直接写死安装路径，
  在"本仓库在别处、副本在 D:\WMS"的机器上会静默改到另一份真实数据。
- **自检脚本的清理段跟着实跑的库走**：新增 `scripts/lib/db-url.mjs`。`ui-check` 与 `label-check`
  原来用无条件赋值把 `DATABASE_URL` 钉在 `<cwd>/data/wms.db`，于是"指定临时实例跑自检"在清理阶段失效 ——
  前面测得再干净，最后几刀 `deleteMany` 仍砍在默认库上。
- **`重置数据.bat` 先停服务再覆盖**：WAL 模式下服务还在写就覆盖 `.db`，活动连接的 WAL 会回放到新库上，
  得到"模板 + 半截旧数据"的混合体。现在请求优雅关闭，并用 `move` 代替 `copy` —— 改不动就说明库还被占着，
  直接报错让人先停服务，而不是把数据搅浑。
- **开机自启只有一条实现**：`install/uninstall-autostart.ps1` 原来自己写 `WMS-Laptop.bat`，
  而服务与托盘用 `WMS-Tray.bat` —— 两边文件名不一致，卸载脚本报"无需操作"而自启其实还生效。
  现在两个脚本直接调用 `services/autostart.ts`，关闭时新旧两个文件一起清。
- **备份轮转口径统一**：CLI 备份原来按 `startsWith('wms-')` 排序删除，手工改名保留的
  `wms-keep-*.db` 会被当成"最旧的一份"删掉；现在与服务端同样的严格正则。CLI 也认 `WMS_DB_FILE`。
- 打包新增两道闸：`WMS-Tray.cs` 比 `WMS-Tray.exe` 新时警告（发版流程不含重编）；
  绿色包在没跑过 `prisma generate` 的机器上直接拒绝打包（那种包双击即崩）。
- `test:qr` 缺测试视频时现生成（原来只提示一条没注册进 package.json、还依赖未声明传递依赖的命令）；
  `@zxing/library` 补进 devDependencies；`engines` 提到 `>=20.12`（`process.loadEnvFile` 的下界）。
- `xlsx-to-json.py` 的输入表路径改为命令行参数（原来写死某个人微信下载目录里的文件名 + `D:\WMS`）。

### 文档（新增体系）

- **`AGENTS.md`**：协作硬性规定 —— 改接口层必须同一次更新文档，且**有机械校验**。
- **`scripts/docs-drift-check.mjs` + `npm run test:docs`**（已并入 `npm run check`）：
  覆盖率（代码 82 个端点逐个必须在接口文档里出现，文档不得残留已删除的端点）
  + 同步性（动了 `src/server/**`、`src/shared/**` 却没动 `docs/**` 就失败）。
  首轮就抓出：3 个端点从来没进过文档（`/system/shutdown`、`/system/backups/run-local`、
  `/system/health-report`），1 个幽灵（`/stock/loans` 早已改名 `/loans`）。
- **`docs/架构.md`**（新）：分层与依赖方向、请求生命周期、双层库存与流水唯一真相、
  库存引擎的两遍法与三条撤销防线、八条不变量、SQLite 下的并发现实、前端结构、运维可靠性、
  **被否决的方案**（图表库、计划任务自启、`DATABASE_URL` 指路、migrations）。
- **`docs/接口清单.md`**：从"接口名 + 一句话"重写成 82 个端点的完整参考 ——
  请求参数与 body 字段、返回字段逐个列含义、真实 JSON 样例、拒绝条件、错误码表。
  同时修掉三处**语义与代码相反**的描述：`/stock/serials` 的默认状态（不是 IN_STOCK，是"排除 VOIDED"）、
  `/history` 的 `from/to` 基准（业务日期不是录入时间）、"统一分页契约"（近 10 个接口返回裸数组）。
- README / DESIGN / 扩展开发指南 / CHANGELOG 的失真项全部核对修正
  （接口回归项数 132→162、绿色包体积 100→80MB、不存在的 `停止服务.bat`、网页开机自启开关、
  目录树漏 `ModelStats.tsx`、`TYPES`→`TYPE_KEYS`、options 上限 3000→5000、`buildSpec` 归属等）。

### 第二批：把审查里剩下的问题做完

**后端**

- 登录防爆破的两个真缺口：失败计数 Map 只在"该 IP 登录成功"时删（失败过的 IP 永久留在内存里，
  长跑只增不减）；用户名不存在时短路跳过 scrypt，两条路径耗时差一截，可按时序枚举有效用户名。
  现在过期即清理、不存在也走一次真实散列比较。
- **并发防线从"隐式"变成代码写的**：入库/出库的确认与撤销都改成**原子抢占**
  （`updateMany({where:{status:'DRAFT'}})` / `status:{not:'CANCELLED'}}`），抢不到的那次直接失败。
  原来靠 find-then-update + Prisma 单连接串行化，换库或加连接数就会静默失效，
  而失效的表现是"同一单确认两次、库存翻倍"——两条流水各自都合法，对账查不出来。
  撤销尤其要紧：并发撤销两次会写两批反向流水，余额被多扣一倍。
- 备份写完立刻 `PRAGMA quick_check` 验快照，验不过就删掉这份并报错。
  原来只 `statSync` 看一下大小就报"备份成功"，等于把备份的价值留到出事那天验证。
- 盘点扫码补齐三件事：写 `STOCKTAKE_SCAN` 审计（它是盘点模块唯一不留痕的写接口）、
  一次最多 2000 条、逐条 update/create 的循环改成一条 `updateMany` + 一条 `createMany`。
- `AuditLog` 加保留期（默认 730 天，`AppSetting` 的 `audit.retentionDays`，0 = 永不删）；
  `logs/server.log` 超过 64MB 在体检里提醒（文件被托盘持有，服务内改名会撞 Windows 文件占用）。
- 去掉 `PRAGMA synchronous=NORMAL`：实测 Prisma 每条连接本来就会设 `foreign_keys=1 / busy_timeout=5000`
  （所以那两条不是隐患），但 `synchronous` 只在初始化那条连接生效、URL 参数又不认它 ——
  等于一个"看着全局生效其实只管一条连接"的开关。本系统写入量下 FULL 的额外 fsync 完全无感，
  而 FULL 才配得上"优雅关闭 + WAL 检查点"这套断电叙事。
- **启动结构自检**：把 `schema.prisma` 的列与实际库比一次，缺哪列直接说，不再等到第一次写入炸
  `no such column`。配套 `npm run db:sync`（`scripts/sync-schema.mjs`）**只补加法**
  （只 `ADD COLUMN`，缺表/改名/改类型一律拒绝），绿色包对应「更新数据库结构.bat」双击可用。
  仍然没有引入 `prisma/migrations`：历史库缺 `_prisma_migrations`，切过去要先 baseline 每个已装好的库，
  而绿色包用户没命令行 —— 切错的后果是跑着的系统起不来，比"少一列"更糟。
- 索引：`SerialItem` 补 `locationId` 与 `(warehouseId, status)`（库位查询和大屏按库位统计一直在扫最大表），
  删掉与 `@unique` 重复的 `@@index([sn])`、与复合唯一前缀重复的 `StockBalance @@index([productId])`。

**自检体系的一个严重问题**：模糊测试的出库分支从来没带 `partnerId`，而 v0.1.2 起服务端强制要求 ——
于是出库路径 100% 被拒、归还路径永远走不到，统计行明明白白写着「出库 0」，
**而不变量 F 的并发测试因为建单失败被 `if (status===200)` 静默跳过，等于一直在"通过"却从未执行**。
现在补上客户档案与 `partnerId`，并加三条覆盖面断言（出库≥20、归还≥3、撤销≥10），
跑出来是 入库 120 / 出库 64 / 归还 34 / 撤销 21 / 被拒 23，八条不变量在新覆盖下全部成立。

**前端**

- `/stock/resolve` 与 `labelOfSerial` 补 `handler`：顶栏补打和库位批量补打的标签一直少一行「入库人」。
  入库人/备注归一从 `/stock/serials` 抽成 `attachHandler()` 共用。
- 出库页改成**一次调用**（`POST /outbound` 带 `confirm:true`，服务端同一事务建单+确认），
  不再留"机器没动、单据却挂着"的孤儿草稿。
- 历史页类型下拉的 value 加方向前缀（`IN:PURCHASE`/`OUT:OTHER`），后端 `/history` 认前缀并按方向只查一张表。
  `TRANSFER`/`OTHER` 两表同名，裸值既造成 option 重复 key，又会让"出库·其它"把入库单一起筛出来。
- 库位明细与大屏库位弹窗不再静默截断：超出列出条数时明说"共 N 台，此处只列前 M 台"。
- 客户页空态区分"真的没有客户"与"接口没取到"（后者显示原因 + 重试按钮）；大屏取数失败时挂红色横幅，
  否则四个 KPI 全是 0，值班的人会读成"库存空了"。
- 库位按序列号移位补同仓库校验，跨仓机器直接列进问题清单并提示改走「发货出库 · 调拨」，
  不再让后端整批拒绝。
- 打印出口收敛成一个：入库页不再自挂 `PrintLabel`，改走全局队列 ——
  `#print-root` 是同一个容器，两处同时有内容就会打出两张标签。
- `types.ts` 与真实响应对齐：删掉后端从不返回的 `ScreenData.models.brand`、
  `Options.partners` 改成实际的 4 字段投影、补 `productsTotal/productsTruncated`；
  删掉没人 import 的 `DashboardData`/`BalanceRow` 和已分叉的第二份配置拼法 `buildSpec`。
- 图标按钮补 `aria-label`（大屏切换、相机扫码、草稿刷新、导出格式下拉）。

**脚本与运维**

- `backfill-serial-remark.mjs` 不再硬编码 `D:/WMS`；`ui-check`/`label-check`/`e2e-api` 清理段统一走
  `scripts/lib/db-url.mjs`；`重置数据.bat` 先停服务再用 `move` 覆盖（move 不动就说明库还被占着，直接报错）；
  自启安装/卸载脚本改为调用服务自己的实现，卸载连旧文件名一起清；CLI 备份轮转口径与服务端一致并认 `WMS_DB_FILE`；
  `ui-check` 盘点不再写死 `A-01-01`（那条追了三轮的 400 就是这么来的）；
  `tsconfig` 纳入 `scripts`（`parser-check.ts` 以前不在类型检查范围）；`load-bench` 端口跟随 `PORT`；
  `build-tray` 不再为了编译往源码文件里写 BOM（改成编译临时副本）；`import-inbound` 凭据走环境变量
  并对 5xx/网络错误退避重试；`env.ts` 不再静默吞掉写坏的 `.env`；绿色包附带 AGENTS/DESIGN/CHANGELOG。

**界面补齐的入口**：出库放开「调拨 / 报废 / 其它出库」（调拨带目标仓库选择），
入库页加「客户退货入库」。上一轮记的那个"待决定的产品问题"到此解决 ——
之前盘点页写着"差异请走其它出库/报废"、库位页写着"跨仓请走出库里的调拨"，而这两个入口根本不存在。

### 回归从 162 项加到 177 项

本轮每条修复都配了断言：坏日期报 400、翻页深度上界、调拨入库拒绝建单、本机端点跨站 403、
`confirm=true` 一次调用即落流水、退货入库全链路、在库机器不能再退货、退货一次只接受一个 SN、
`type=OUT:OTHER` 不串表、盘点扫码超上限。

两条值得记下来的自我纠正：

- 有一条断言我按想象的文案写死了（"只接收已售的机器"），实际代码先撞上更前面的
  "已在库，不需要再次入库"守卫 —— 行为是对的，断言按真实文案改回。
- 更要紧的一条：我给撤销加原子抢占时用了 `replace_all`，而入库撤销和出库撤销的守卫文本
  **一模一样**，于是 `tx.inboundOrder.updateMany` 被同时塞进了出库撤销函数 ——
  撤销出库改的是入库表，永远抢不到，全部报"单据已作废，无需重复操作"，连带 20 项回归崩掉。
  教训很直白：**同文本的守卫出现在两个函数里时，不能用 replace_all 改行为**；
  现在那段代码加了注释点名这一点。这类错误只有"跑全套"能发现，也说明为什么每批改动都要跑。

### 第三批：把"还有什么没修"的那张表做完

**后端原子性与正确性**

- `move-location` 原来是"循环校验状态 → `updateMany({where:{id}})`"，校验与写入之间有窗口：
  并发出库能把一台刚变成「已售」的机器悄悄改了库位。现在整段进事务，写入条件带上
  `status:'IN_STOCK'` 与同仓库，`count` 对不上就抛错回滚。
- 盘点的结束/作废同样改成条件更新（并发双击只有一次真正改状态）。
- `findOrCreateProduct` 挪进入库事务（`nextProductSku` 也接受外部事务句柄，避免嵌套 `$transaction`
  在单连接上自己抢写锁）。以前型号在事务外创建，SN 重复这类"后面才失败"的请求会留下
  一个没有任何机器挂着的半成品型号 —— 而接口文档一直写着"不会留下半成品型号"，文档现在才是对的。
- 改密码补 `max(64)`（与 `users` 重置密码一致）；`/options` 的 `count()` 进 `Promise.all`；
  `/stocktakes` 列表不再 `include` 全部明细行，改用两条 groupBy 聚合出 stat
  （20 单 × 每单上千条明细时，以前是把整张明细表搬进内存只为算五个数字）。

**补覆盖之后翻出的两个真缺陷（调拨路径）**

模糊测试以前只随机 `SALE/LOAN/REPAIR`，调拨这条"一单写两腿"的路径从未被跑到。补上
`SCRAP/TRANSFER/OTHER`（并建第二仓库让调拨走得通）之后当场炸出两条：

- **违反不变量 B1**：调拨把机器留在「在库」却给它写了 `outboundOrderNo`。
  撤销调拨需要的原仓库/原库位本来就从流水腿里取，不依赖这个字段 —— 于是不再写指针，
  "本单之后有没有被动过"改由流水判断（取本单之后、且不属于已作废单据的其它流水）。
- **违反不变量 A**：撤销调拨的两条反向腿方向记反了（IN 记到目标仓、OUT 记到原仓），
  与余额增减正好相反，撤销一次调拨两个仓库都对不上账。

用最初失败的那个种子复现验证通过。现在除了不变量，脚本还断言**操作分布**
（出库≥20、归还≥3、撤销≥10、调拨≥3、报废≥1、其它≥1）—— 数字要打印，更要被检查。

**前端**

- **盘点差异一键开单**：结束盘点后差异提示条上直接给「按盘亏开其它出库」「按盘亏开报废」，
  按商品分组走 `/outbound` 的 `confirm=true`。以前只有一段文字让人去出库页逐台重扫几十台。
  盘盈不一起做：系统里没有的机器必须走采购入库建档（要填型号价格），一键开单会造假数据。
- 侧栏渐变收成 `theme.ts` 的 `SIDER_GRADIENT` 一处：以前桌面写在 `global.css`（三档、还带
  `!important`）、手机抽屉写在内联样式（两档），同一个品牌色两处不一致。
- 页面里的魔法色值改走 `BRAND` 常量与 `token.colorWarning/colorError`；
  标签打印的纯黑纯白保留（热敏纸只能黑白，是刻意的）。
- 库位/机型格子补键盘可达（`role=button` + `tabIndex` + Enter/空格）—— 以前 `role="button"`
  甚至已经写了，但没有 `tabIndex`，键盘用户仍然进不去。
- 宽表首列锁定：出入库记录、库位查询、客户管理、出库核对。
- 又三处"查询失败显示成空数据"补上错误态：入库页草稿列表、下拉数据、顶栏补打解析。
  后者尤其容易误导——解析失败时说"没有可打印的机器"，人会去检查序列号，其实是没取到数据。

**运维**

- 自签证书启动时核对 SAN 是否覆盖当前局域网 IP，不在就自动重签（以前只能靠人知道"删 data/certs 重启"）。
- `GREEN_PRUNE` 裁剪后核对每一项确实处理过，找不到的直接告警 —— 手工清单最容易出的问题不是多删，
  而是"删不掉还没人知道"，绿色包会因此静默变胖。
- 8 个浏览器自检不再硬绑 Edge：`scripts/lib/browser.mjs` 依次尝试 Edge / Chrome / 自带 chromium。
- 9 个从未注册的脚本进 `package.json`（`import:inbound`、`test:load`、`stop`、`start:bg`、
  `start:console`、`db:backfill-remark`、`xlsx:to-json`、`test:qr:fixture`、`prisma`）。

**核实后判定"不是问题"的两条**

- 文档截图里是否有真实数据：逐张核过，客户名（广州锐创/深圳云图）与 `C02…` 前缀都来自
  `prisma/seed.ts` 的演示数据，不是真实客户或真实序列号。
- 表格里 `size="small"` 链接按钮的触摸目标：antd 的 small 控件高度本来就是 24px，
  满足 WCAG 2.5.8 的最小尺寸；再放大只会破坏密集表格的行高与横向布局。

### 第四批：托盘、迁移历史、对账索引，并把"明确不修的"写成决定

**托盘程序（`scripts/WMS-Tray.cs`，已重编，PE 子系统仍是窗口型 = 不弹黑框）**

- 状态检测移出 UI 线程。`System.Windows.Forms.Timer` 的 Tick 本来跑在界面线程，而 `UpdateStatus()`
  在里面同步做 TCP 连接（最坏 400ms）+ 向服务问地址（最坏 2s）—— 服务卡死时右键菜单会跟着"未响应"，
  而那恰好是你最需要用它重启服务的时刻。现在探测走后台线程、结果用主线程上下文回投更新菜单，
  并加了重入保护（上一次没回来就跳过这次，不排队堆积）。
- 单实例互斥不再静默 `return`：第二个实例弹一句"托盘已经在运行"。以前双击没反应，
  分不清"已经有一个在跑（正常）"和"托盘崩了/被安全软件拦了（异常）"。
- `StartServer()` 从 bool 改成四态（已运行 / 已启动 / 正在启动 / 失败）。
  冷启动要建数据库连接、跑自检、可能还要生成证书，1~3 秒很正常；
  以前"进程活着但还没监听"直接返回 false，运维看到"启动失败"会去翻日志甚至再点一次，
  反而把正在好的状态搅乱。
- 启动服务前轮转 `logs\server.log`（>16MB 归档，留 5 份）。这件事只能由托盘做：
  日志文件句柄在托盘手里（子进程 stdout 由它重定向），服务去改名/删除会撞 Windows 文件占用。
- `build-tray.mjs` 加两道改进：编译前探一次 exe 是否被占用，是就说人话
  （以前只甩一句 CS0016 加一长串堆栈，看不出"要先退出托盘"）；
  编译不再为了 csc 认 UTF-8 而往**源码**里写 BOM（改成编译临时副本）。

**迁移历史（`prisma/migrations/`）**

- 补上基线：`20261126000000_init/migration.sql` 是从空库到当前 schema 的完整 DDL（416 行）+ `migration_lock.toml`。
- 新增 `npm run db:baseline`（`scripts/baseline-migrations.ts`）：给一直用 `db push`、
  没有 `_prisma_migrations` 表的老库补迁移历史 —— 只建历史表 + 插一行"已应用"，**不动业务数据**。
  不做这一步，老库上 `migrate deploy` 会去重跑建表语句撞 `table already exists`。
- 新增 `npm run db:migrate`。两条路径都在副本库上实测过：老库基线化后 `migrate status`
  报 "Database schema is up to date!"（checksum 对得上、不报漂移）；空库 `deploy` 建出 19 张表。
- 保留 `db:push` 与 `db:sync`：绿色包剪掉了 Prisma CLI 与 schema engine，跑不了 `migrate deploy`，
  那种部署仍靠「更新数据库结构.bat」双击补加法列。`schema-check.ts` 顶部那段"为什么不用 migrate"
  已经改掉 —— 它现在描述的是三条路各管什么，而不是"为什么不上迁移"。

**对账性能**

- `StockLedger` 补 `(productId, warehouseId)` 复合索引，并删掉被它最左前缀覆盖的 `@@index([productId])`。
  `verifyBalances` 每 24 小时按这两个字段全量 groupBy 重算，以前是 `SCAN + 临时 b-tree`，
  现在实测执行计划是 `SCAN StockLedger USING INDEX StockLedger_productId_warehouseId_idx`。
  流水只追加不清理，这条不补，将来是体检自己变成故障源。

**明确不处理（写成决定，不是遗漏）**

`AGENTS.md` 新增第六节，把三件事连同理由和**复核触发条件**钉下来：首登强制改密（按决定不做）、
`key.pem` 权限收紧（自签本来就不被信任 + Windows 上 `fs.chmod` 只映射到只读位）、
防爆破计数器持久化（持久化会让每次失败都多一次数据库写）。
目的是防止以后有人"顺手修一下"，也防止同一个问题被反复报成 bug。

**核实后确认无需处理**：`docs/images/*.png` 里的客户名与序列号都来自 `prisma/seed.ts` 演示数据，
已逐张核对并把结论写进 AGENTS.md。

### 第五批：既然没上线，就把底子做正

前提：系统尚未上线、库里全是测试数据、已授权破坏性变更。所以这一批不再为兼容部署绕路。

**结构变更正式走迁移**

- 线上开发库已基线化（`db:baseline`），`migrate status` 报 "up to date"。
- 新增迁移 `20261126160000_drop_unused_extra_columns`：删掉 `Product` / `SerialItem` /
  `InboundLine` / `OutboundLine` 上四个**全项目零读写**的 `extra` 占位列。
  单据表（`InboundOrder` / `OutboundOrder`）的 `extra` 保留 —— 它真的在用
  （`handler`、`source`、`targetWarehouseId`）。schema 顶部新增第 6 条约定：
  档案要加字段就加列写迁移，别往 JSON 里塞。
- 迁移是 Prisma 标准的 SQLite 重建表写法（建新表→拷列→删旧→改名→重建索引）。
  执行前后逐表对过行数：Product 32 / SerialItem 67 / InboundLine 113 / OutboundLine 75 /
  StockLedger 310 / InboundOrder 385 / OutboundOrder 184 / AuditLog 2175，一字不差。

**过程中撞到的两个真问题，都已修 + 写进文档**

- **`migrate deploy` 不重新生成 Prisma Client**。迁移应用成功、Client 仍按旧 schema 查询，
  于是整套系统每个接口 500（`P2022: column main.Product.extra does not exist`）。
  最讽刺的是模糊测试报出来的形式：「覆盖：出库 0 次」——所有请求都失败了，
  而我上一轮刚加的覆盖面断言把它抓住了。`db:migrate` 现在串上 `generate`。
- **优雅关闭可以卡住不退出**。实测那次：检查点已做完、端口已不再监听，进程却停在
  `$disconnect()` 上，数据库一直被占着 → 后续 `migrate` 撞 `database is locked`，
  而托盘显示"已停止"，两件事看起来毫无关系。`shutdown()` 加 8 秒看门狗强制退出
  （检查点完成后，保住的是"进程一定退出"，不是"断开一定干净"）。

**删掉死概念**

- `INBOUND_TYPES.TRANSFER`（调拨入库）整个移除：它既没有创建入口也没有确认路径
  （`RETURN_INBOUND_STATUS` 里没有它），以前建出来就是一张确认不了的死单。
  `INBOUND_BIZ_TYPE.TRANSFER = 'TRANSFER_IN'` **保留**并加注释说明：那不是入库单据类型，
  而是「调拨出库」那张单写的第二条腿（转入腿）的流水 bizType。
  两处都写了"要恢复它请先回答什么问题"，免得下次又半加不加。

**测试自身的环境依赖又清掉一处**

- 接口回归里"作废盘点单"这一项偶尔假失败：第二张盘点单还建在 `locs[0]`，
  那个库位常被本段前面的出入库/移位掏空 → 建单 400 → `id` 是 undefined →
  cancel 打到 `/stocktakes/undefined` 变 404 → 报一条不带信息的失败。
  改成复用"在库最多的库位"，并补一条"建第二张盘点单"的前置断言，让失败说得清。
  回归 177 → 178 项。

**自检结果**：`check` 全绿（41 / 八条不变量 / 178 / 文档 83 对 83）、
`test:ui` 22 张无错、`test:mobile` 14 页无溢出。

### 架构调整第一批：库位移动记录从审计日志里搬出来

架构评审后按"底子优先"排了六项，先做第一项——它同时是我自己引入的一个缺陷。

上一轮我给 `AuditLog` 加了 730 天保留期清理，而「历史记录 → 库位移动记录」是
**查审计日志再 `JSON.parse(detail)`** 拼出来的。两者一叠加：**两年后这份业务历史会静默消失且不报错**。
根因是架构错位：审计日志回答"谁干了什么"，可以清理；业务查询要的是事实本身。

- 新增 `LocationMove` 表：**一台机器一行**，同一次操作共享 `batch`；界面仍按批次折叠成"一次操作"。
  `fromCode` / `toCode` / `operatorName` 是故意的冗余快照 —— 库位会被删、账号会停用，
  但历史必须还能读出来当时叫什么。别改成 relation 去 join 实时名字。
- 迁移带一次性回填：用 `json_each` 把历史 `MOVE_LOCATION` 的 `sns` 数组展开成每台一行，
  `batch` 沿用原审计行 id。回填不到 4 行（那些 SN 已被测试清理掉），
  按"宁可少几行也不要造错行"直接丢弃，迁移文件里写明了这个取舍。
- `findMoves` / `mapMove`（含两处无 try/catch 的 `JSON.parse`）整体删除，改为按 batch 分组查询。
- 接口形状不变，但**分页单位从"行"变成"批次"**：`total` 现在是操作次数。
  第一版我写成"按行 LIMIT/OFFSET 再折叠"，于是一次挪 3 台在界面上显示成 1 台 ——
  是新增的回归断言抓出来的（`一次操作在历史里折叠成一行、台数与 SN 都对`）。
- 回归 178 → 181 项：批量移动折叠成一行、台数与 SN 完整、库位/操作人取的是快照值。
- `AGENTS.md` 底线加第 6 条：业务事实不寄存在审计日志里。

### 架构调整第二批：自检不再依赖"恰好有一个服务在跑"

这一轮改架构时被同一个根因咬了四次，所以按结构性问题处理，而不是每次现场绕。

原来 `check` 里的接口回归、以及全部界面自检，打的都是**一个已经在跑的、恰好是最新代码的、恰好灌过演示数据的服务**。于是"全绿"这个词是有水分的，四种失败长得完全不像失败：

| 现象 | 真实原因 |
|---|---|
| `ECONNREFUSED` | 服务根本没起 |
| 14 项假失败 | 库里没演示数据，不是代码坏了 |
| 改完代码跑 `check` 全绿 | 打的是改动前那个进程，测的根本不是这次改动 |
| 整套系统 500，报告只写「覆盖：出库 0 次」 | 所有请求都失败，被当成"没操作过" |

- 新增 `scripts/lib/instance.mjs`：独立临时库 + **真空闲端口** + 演示数据 + 按需重建 `dist/web`
  + 进程退出钩子回收。8 条自检（接口回归、模糊测试、UI、手机端、标签 ×3、相机、二维码、扫码基准）
  全部改成调它，只有一份实现——模糊测试原来是这套写法的出处，现在反过来向 launcher 看齐。
- **`WMS_URL` 保留成后门**：对着现成实例复现部署环境的问题时，不希望脚本另起一个干净库把现象盖掉。
- 端口原来是 `8090 + random(60)`，会撞上用户自己起的服务；改成先 bind 0 拿真实空闲端口。
  HTTPS 场景必须显式给 `HTTPS_PORT`，否则临时实例去抢 443（撞用户的实例，且普通权限 bind 不上）。
- **这条改动立刻抓到两个一直在坏掉的自检**（它们不在 `check` 里，所以坏了没人发现）：
  - `test:label-pages` 点的是"表格里每行的打印机图标"，而那个图标早就被界面重构收成
    「勾选 + 批量补打」按钮了 —— 它每次都超时失败。重写动线时还发现它的判定本身是假绿：
    只看"PDF ≤ 1 页"，而打印队列早已排空，量到的是一张空白页。现在让 mock 的 `print()` 抛错
    冻结队列，量真实那张标签，并加断言：勾 N 台 → `window.print` 调用 N 次（串行出纸）+ 每张 1 页。
  - `test:camera` 断言 `video.videoWidth ≥ 1280`，但当前 Edge 构建的 `--use-fake-device-for-media-stream`
    虽然把轨道写成 1920×1080，实际只吐 2×2 的帧、`drawImage` 全黑 —— 用旧脚本对着正式实例跑也是同样结果，
    确认不是这次改动引起的。改成断言**轨道约束有没有被接受**（改小或写错 `exact` 会掉），
    并把"有效像素必须真机验"写进脚本头，不再让一条测不了的东西挂在红灯上。
- 新命令 `npm run test:browser`：7 条界面自检一次跑完，约 2 分 10 秒；`npm run check` 约 20 秒。
  两者都**不需要事先 `npm start`**，在干净检出上直接跑。
- 文档同步：`AGENTS.md` 第四节、`README.md` 第十节、`docs/架构.md` 第九节、`docs/扩展开发指南.md`
  第十/十一节 —— 删掉"要连一个已经在跑的服务""缺演示数据会有 14 项假失败"那套已经不成立的说明。

### 架构调整第三批：业务规则只住一处，接口枚举由清单推导

「哪几种出库必须挂客户」这条规则原来有**三份手抄**：`routes/outbound.ts` 的
`['SALE','LOAN','REPAIR'].includes(body.type)`、`web/src/pages/Outbound.tsx` 的 `PARTNER_REQUIRED`
（注释还写着"与后端 validateRefs 一致"——那种一致靠人记得改两处）、以及
`scripts/integrity-fuzz.mjs` 的 `PARTNER_TYPES`。出库类型的清单本身又是另外两份
（两个路由里的 `z.enum([...])` 和界面的 `TYPE_KEYS`）。

- 规则改成 `src/shared/constants.ts` 里类型元数据上的两个标记：`requiresPartner`、
  `requiresTargetWarehouse`，配套 `outboundRequiresPartner()` / `outboundRequiresTargetWarehouse()`。
  服务端校验、界面必填、脚本造数全部读它。
- 新增 `INBOUND_TYPE_KEYS` / `OUTBOUND_TYPE_KEYS` 作为类型的唯一清单，
  两个路由的 `z.enum` 由它推导（zod 3.25 支持 `as const` 元组，枚举成员类型不丢）。
  文件末尾加 `Record<InboundType, BizTypeMeta>` / `Record<OutboundType, BizTypeMeta>` 完整性断言：
  **清单里加了类型但元数据忘了写，是编译错误，不是线上 400。**
- 顺手修掉一个已经漂移了的事实：`REPAIR` 的元数据里既没有 `partner` 也没标必须挂客户，
  而服务端却一直强制它挂客户、并且拒绝供应商。现在明确成 `partner: 'CUSTOMER'` + `requiresPartner: true`
  （送修对象在我方档案里就是客户类的往来单位，待还清单的「借给」也读这个字段）。
- `/api/history/dict` 的 `outboundTypes` 现在回传 `requiresPartner` / `requiresTargetWarehouse` /
  `requiresReturn`。**接口响应形状变了**（只加字段）。这么设计的理由：模糊测试是 `node` 直跑的
  `.mjs`，import 不了 `.ts` 的 shared 常量——让它从字典现取规则，比手抄第四份清单诚实。
- 模糊测试相应改成读字典，并加硬断言「字典必须标出必须挂客户的类型」和「必须标出需要目标仓库的类型」。
  这正是上次「覆盖：出库 0 次」那类事故的防线：规则取不到就红，而不是退化成只跑 SALE 还一片绿。
- 界面唯一的可见差别：出库原因下拉的顺序由共享清单决定，「调拨」和「报废」换了位置。
- 回归 181 → 187 项：字典回传全部 6 种出库类型、规则位取值正确、只有调拨要求目标仓库、
  借出/送修标为需归还、送修不挂客户确实被拒（规则位与校验配对）、未登记类型进不了枚举。
- 文档纠正两处过期内容：`docs/架构.md` 把「调拨」列进了入库类型（入库单里没有这一种，
  见上一批）；`docs/扩展开发指南.md` 曾建议"新类型要额外字段就存进 `extra` JSON" ——
  那与底线第 6 条冲突，改成"加真实列、走迁移"，并把旧写法标成反例。

### 架构调整第四批：记账时间存进单据，不再用 36 小时时间差猜"是不是补录"

`stock.ts` 里的 `occurredAtOf()` 原来是 `Math.abs(now - bizDate) > 36h ? bizDate : now`。
这个魔法数站不住：`bizDate` 存的是**当天 00:00**，所以"昨天的单"离现在的间隔天然在 24–48 小时之间浮动 ——
同一张昨天的补录单，**早上 9 点确认（33 小时）记在今天，晚上 8 点确认（44 小时）记在昨天**。
记账时间取决于操作员几点上班。本轮修的两个撤销时间 bug（冲销腿缺 `occurredAt`、调拨撤销两腿记反）
根子都在它身上：撤销时又调一次这个函数，而"现在"已经和被确认的那天无关了。

- 新规则按**日历天**：`bizDate` 就是今天 → 记真实时间（能看到"刚才几点动的"）；不是今天 → 记业务日期。
  没有阈值、没有浮点比较，也和几点操作无关。
- **算出来的值存进单据**：`InboundOrder` / `OutboundOrder` 新增 `bookedAt`（迁移
  `20261127000000_booked_at_on_orders`）。确认时和流水同一事务落定；撤销时取
  `被冲那一笔的 occurredAt ?? 单据 bookedAt`，**复用而不是重算**。
- 迁移带回填：已确认/已作废的单据取其流水的 `MIN(occurredAt)`（调拨两腿同时间、作废单冲销腿与
  原始腿同时间，所以 MIN 就是记账时刻）；没有流水的退到 `confirmedAt` 再退到 `createdAt`；
  **草稿保持 NULL** —— 还没记账，不能用现在的时间冒充记过账。
  实测回填 680 张非草稿单据，0 张为空、0 张与流水时间不一致。
- `/history` 的每条记录多返回 `bookedAt`（只加字段）。三个时间现在都在接口上，
  调"流水和大屏为什么对不上"时不用再翻数据库：
  `bizDate` 业务上属于哪天、`confirmedAt` 人什么时候点的确认、`bookedAt` 这笔账落在什么时候。
- 顺带修正 `InboundOrder.type` 的注释：里面还写着 `TRANSFER(调拨入库)`，而上一批已经把这个死类型
  从建单接口去掉了。
- 回归 187 → 192 项：历史记录带出 `bookedAt`、补录单记账时间落在业务日期那天、
  该单全部流水与 `bookedAt` 同一时刻、当天作业 `bookedAt ≈ confirmedAt`（没退化成 00:00）、
  **撤销不产生"今天"的流水**（冲销腿复用原时刻）。

### 架构调整第五批：刷新改成 queryKey 前缀约定，"忘登记"从根上做不出来

`web/src/refresh.ts` 原来维护一份 17 条的视图清单，`refreshStockViews()` 逐条 invalidate。
那个设计把"新页面会不会跟着刷新"交给人的记性 —— 历史上已经漏过三次（借出后待还清单看不到那条、
刚入库的机器在库位查询里查不到、移位后库位移动记录不动），**而漏掉不会报错**，
只会让人以为数据丢了。补断言治不了这类问题，只能让正确的做法成为唯一可行的做法。

- 新增 `web/src/queryKeys.ts`：库存派生视图的 key 一律 `stockKey('视图名', 参数)` → `['stock', '视图名', …]`。
  `refreshStockViews()` 因此只剩一行 `invalidateQueries({ queryKey: [STOCK_ROOT] })`，
  **加页面不需要再去任何地方登记**。文件里的 `STOCK_VIEWS` 降级成给人看的目录（漏了也不会不刷新），
  这是它和原清单的本质区别。
- 30 处调用点改写（10 个页面 + `refresh.ts`）；与库存无关的域（`system`/`users`/`partners`/
  `health`/`label-reprint`）保留自己的字面量前缀，避免每次入库都去重拉审计和备份列表。
- 新增 `npm run test:querykey`（已并入 `npm run check`，5 项）拦住约定的三种破法：
  库存派生视图写字面量数组、来历不明的新前缀（逼人显式表态它是不是库存派生）、
  `STOCK_VIEWS` 里留过期条目。思路同 `test:docs`：靠机械校验，不靠自觉。
- **`test:ui` 补上真正能失败的断言**：`screen-after` / `12b-location-moved` 这两步原来只截图不判定，
  所以"刷新没发生"这种失效模式在界面上完全看不出来。现在移位之后逐个核对 12 个库位卡片
  （`aria-label` 里的台数）与 `/api/stock/screen` 的真值。查询的 `staleTime` 是 10 秒，
  所以看到的数字只可能来自那次 invalidate —— **把 `refreshStockViews()` 临时改成空函数，
  这条断言立刻红**（`A-01-01 界面 4 台 / 接口 3 台`），改回来即绿。
- `stockKey()` 的参数类型放宽到 `unknown[]`：视图参数有对象（分页筛选）、有数组（一批 SN）、
  也有 null（还没选中库位时的明细查询）。收窄成 `string|number` 只会逼人绕回字面量数组，
  正是这个文件要消灭的写法。

### 架构调整第六批：明细行的序列号从 JSON 字符串列搬进真正的表

清单最后一项，也是范围最大的一项。`InboundLine.snList` / `OutboundLine.snList` 是
"序列号清单塞进一个字符串列"，三宗罪都是实测踩过的：
**查不了**（"这台机器被哪些单子占着"只能对字符串做 `contains` 全表扫）、
**`JSON.parse` 散在十几处**（任何一处漏了 try/catch 就是一个 500）、
以及**两张草稿可以写同一个 SN，到确认时才拦** —— 而那时标签可能已经贴错了。

- 新增 `InboundSerial` / `OutboundSerial`（迁移 `20261127120000_order_serial_table`）：**一行一个号**，
  FK 到明细行 + `onDelete: Cascade`。用**两张**而不是一张 `OrderSerial`，是因为明细行本来就分属
  两张父表；只有一张表的话 `lineId` 只能是裸标量，改明细时就得手工清子表 —— 漏一次就留下
  一个永远释放不掉的占位。FK + 级联把这类错误变成不可能。
- **草稿占位靠 `heldSn` 上的唯一索引**：草稿期间 `heldSn = sn`，确认或作废后置为 null。
  SQLite 的唯一索引不约束 NULL，所以一个索引正好表达"同一台机器最多被一张未确认的单据占着"，
  由数据库保证，不是靠应用"先查后写"。先查仍然保留 —— 是为了能在错误信息里点名"被哪张单占着"，
  只报"已存在"的话仓管得自己翻草稿列表。
- **接口形状基本没变**：请求仍然收 `snList`（数组或粘贴文本），响应仍然给 `lines[].sns: string[]`，
  只是 `snList` 字段从响应里去掉了。`/history` 按 SN 搜索改成走关系查询（有索引），行为一致。
- 迁移带回填：用 `json_each` 展开旧 JSON 列，`upper(trim())` 与 `parseSnList` 的归一化保持一致。
  同一个 SN 被多张草稿占着时（旧写法允许，正是要修的缺陷）只有**最早那张**保留占位、
  其余的照常建行但 `heldSn=null` —— 否则建不起唯一索引、迁移直接失败。坏 JSON 值丢弃而不是让迁移崩。
  取舍写进迁移文件，和 `LocationMove` 回填同一套原则：**宁可少标几个占位，也不造出错行**。
  在正式库的一致性快照上演练过，再应用到正式库：两边都是 133 + 110 = 243 行、
  0 处"占位落在非草稿单上"、`snList` 列确认已删。
- 新增 `src/server/services/orderSerials.ts` 收住全部读写入口（`serialCreates` / `lineSns` /
  `findDraftHold` / `releaseHolds`）。它**故意不接受原始输入**（解析函数在 `stock.ts`，
  而 `stock.ts` 要用它，引过来就是循环 import）。
- 回归 192 → 202 项：两张入库草稿抢同一台机器被拒、错误信息点名占用方、改自己草稿不被拦、
  撤销后占位释放、出库侧同样三条、明细响应仍带 `sns` 且不再带 `snList`、按 SN 仍能搜到历史。
  **占位这条新防线做了变异测试**：把 `serialCreates` 的 `heldSn` 改成恒 null，
  三条断言立刻红（`{"a":200,"b":200}`），改回来即绿 —— 证明它们不是"恒真"的摆设。
- 新踩到的 Windows 坑（已写进 `AGENTS.md`）：服务在跑的时候 `prisma generate` 会
  `EPERM: operation not permitted, rename query_engine-windows.dll.node`，因为它占着那个 DLL。
  表现是 `db:migrate` 前半段成功、后半段报 Error —— **数据库已经迁移、Client 却仍是旧 schema**，
  正是 AGENTS 里那条"500 全线但只报覆盖 0 次"的同一个雷。改结构前必须先把服务停掉。

### 审查修复：压测与读接口里的三处"看起来绿、其实没测/会崩"

六项架构清单做完之后重新评审了一遍底子。发现的六项里，三项是能直接修的缺陷，这一批改掉；
另三项是新的架构决策（`extra` 里的一等字段、前后端重复的限额），列在最后待挑。

- **`npm run test:load` 整个是坏的**：`make-loadtest.mjs` 还在往上一批删掉的
  `InboundLine.snList` / `OutboundLine.snList` 列里写数据。因为压测不在 `check` 里，
  这个断裂不会被任何门禁发现。改成写 `InboundSerial` / `OutboundSerial`，
  实测万级重建 6.6 秒、`InboundLine` 12000 = `InboundSerial` 12000、`OutboundLine` 9000 = 9000。
- **压测库根本没法测出库**：`make-loadtest.mjs` 建的 9000 张出库单**一个客户都没挂**，
  而 SALE/LOAN/REPAIR 从 v0.1.2 起服务端强制挂客户。所以那份万级数据本身就是违规形状，
  待还清单在万级下全是空「借给」。现在生成 20 家客户并按 `code` upsert（`Partner.name` 没有唯一约束，
  只有 `code` 有 —— 按 name upsert 会运行期报错），重跑后 9000/9000 都挂上客户。
- **`load-bench` 的出库用例一直在压空气，却打 ✓**：查询用了不存在的 `?sn=` 参数
  （`/stock/serials` 只认 `?q=`），于是拿到未过滤的第一台机器，productId 和 SN 对不上，
  建单必然失败，再拿 `undefined` 的 id 去 confirm 得 404 —— 脚本照样打 ✓。
  另外 `q=LT0001` 那条"关键字搜索"也是空的：历史搜索**不含 SKU 字段**，永远 0 命中，
  计的是"扫完全表没找到"的时间。现在两条都改成搜真实存在的值，并给 `bench()` 加了
  `minTotal` 命中数断言 —— **命中不够就红并退出码 1**。
  这和"模糊测试统计写着出库 0 却全绿"是同一类失效：压测必须断言自己真的压到了。
- **脏 `extra` 会让读接口 500**：`OutboundOrder.extra` 是字符串列，
  `GET /outbound/:id` 原来裸 `JSON.parse` 它，一条坏数据就能让这张单"点开就报错"。
  新增 `src/server/lib/extra.ts`（`readExtra` / `writeExtra`）统一入口：坏值当空对象，
  于是接口走"字段缺失"的可读报错（调拨拿不到目标仓 → 400「调拨出库必须选择目标仓库」），
  而不是 500。四处读写全部改走它。
  **变异测试做过**：把读接口改回裸 parse，回归立刻红（`服务器内部错误`），改回来即绿。
- `make-loadtest.mjs` 的用法注释补全（要**绝对路径** + 先跑基础 seed，两个都是这次实际撞到的）。
- 回归 202 → 205 项（坏 extra 三条）。文档同步：`docs/接口清单.md` 增加 `extra` 读写约定、
  "历史搜索能搜什么/不能搜什么"，并把"两套时间"改成**三个时间**（bizDate / confirmedAt / bookedAt）；
  `prisma/schema.prisma` 设计约定第 6 条点名 `lib/extra.ts`。

### 架构调整第二批（续）：限额数字收进 `LIMITS`，前后端不再各抄一份

第二轮评审剩下的两件事，先做风险低的那件。

`500` 这个数以前写着三份：`routes/stock.ts` 里 `.max(500)` 两处（核对 SN、批量移位）、
`web/src/pages/Outbound.tsx` 的 `const MAX_RESOLVE = 500` 一处；`20000` 写两份
（后端 `EXPORT_LIMIT`、前端 `EXPORT_MAX`）；`5000` 还在 `web/src/types.ts` 的注释里第三次出现。
和"业务规则抄三份"是同一类病：**改一处忘另一处，就是界面放行、后端 400**（或反过来，
界面拦住一批本来能过的请求）。

- `src/shared/constants.ts` 新增 `LIMITS`：`pageDepth` / `serialResolve` / `stocktakeScan` /
  `exportRows` / `optionsProducts`。前后端一律引用它，界面文案里的"一次最多 N 台"也取自它。
- 刻意**没有**把 `z.string().max(500)`（备注字数）一起收 —— 那个 500 是文本长度，和 SN 条数
  只是长得像。机械校验也因此只匹配"限额常量定义"，不匹配入参校验，否则会误伤。
- `test:docs` 增加一条规则：在 `src/shared/constants.ts` 之外定义
  `const MAX_… = <LIMITS 里的值>` 直接失败，并提示改引用。
  变异测试过：临时塞一行 `const LOAN_PAGE_LIMIT = 20000;`，门禁立刻点名到文件与行。
- 盘点那条把提示语也改成读常量：`一次最多登记 ${LIMITS.stocktakeScan} 条` ——
  被拦的数字和告诉你的数字必须是同一个值，不然用户按提示分批还是过不去。

### 架构调整第二批（续）：`extra` 里的两个业务事实提成真列

评审剩下的最后一件。仓库自己在 `docs/扩展开发指南.md` 里写着"别往 extra 塞 JSON，加一列并写迁移"，
而 `prisma/schema.prisma` 顶部的设计约定第 6 条却明明白白列着两个塞在 JSON 里的**一等字段** ——
文档与实现互相矛盾，这一批把它对齐。

- `InboundOrder.handler`（入库人）：界面表格、标签、导出都要显示的东西。
  迁移先取 `extra.handler`，再取更早的备注前缀「入库人：张三；真备注」——
  SQL 里的 `substr`/`instr` 写法逐字对应 `shared/remark.ts` 的正则。
  **验证方式是独立比对**：另写一份脚本按现有 `orderHandler()` 算法算出每张单的应有值，
  与迁移回填的列**逐行比对**，真库 459/459 一致。
- `OutboundOrder.targetWarehouseId`（调拨目标仓）：它直接决定第二条流水腿记到哪个仓，
  塞在 JSON 里既查不了也没法加约束。**故意不建外键** —— 已确认的历史调拨单不该因为目标仓
  后来被删而读不出来 / 删不掉，取舍同 `LocationMove.toCode` 与 `SerialItem.inboundOrderNo`；
  存在性在写入与确认时校验（`validateRefs`）。
- 回填的三条分支都是在**注入的合成数据**上验的，因为这份测试库里根本没有：
  调拨单一条没有、备注前缀的老数据一条没有、脏 JSON 更没有。
  注入后确认：extra 目标仓进了列、`入库人：测试甲；九成新` 和没有分号收尾的变体都解析正确、
  `{坏掉的 JSON` 不会让迁移崩也不会污染列。
- 再补一条 `20261127180100_drop_stale_extra_keys`：上一条迁移只是把值**复制**到列里，
  `extra` 里那 115 个旧 `handler` 键还在 —— 两份真相并存正是这轮一直在消的东西。
  用 `json_remove` 摘掉（摘完若只剩空对象就置 NULL），单独一条而不是改上一条，
  因为上一条已经应用到库上，改动已应用的迁移会让 Prisma 的 checksum 校验报错。
- **读侧保留三级回落**（列 → `extra.handler` → 备注前缀，见 `shared/remark.ts`），
  但那是给没跑过这两条迁移的老部署兜底，不是留三条写入路径 —— 新代码只写列，旧键也已清掉。
- 回归 205 → 213 项。其中两条断言在我改完代码后**先红后改**：
  「坏 extra 时确认给出 400」现在应该是 200（目标仓读的是列，JSON 坏掉不再影响确认），
  「粘贴入库回显 handler」原本就不回显（界面用的是表单自己填的值）——
  改成验读取链路末端 `/stock/serials` 带出的 handler。这两处改的是断言的前提，不是放宽标准。

### 顺带修掉的自检基础设施抖动

`test:browser` 跑第二轮时 `test:mobile` 红过一次：`临时实例没能在 30 秒内就绪（端口 1719，退出码 未知）`，
单独重跑立刻绿 —— 是**环境抖动被报告成代码故障**，正是这一整轮要消灭的那类东西。两处修掉：

- 就绪等待从 30 秒放宽到 45 秒（机器忙、杀软在扫新建的 `.db` 文件时，冷启动会顶到窗口边缘）。
- 服务子进程的 stderr 从 `ignore` 改成收集尾部若干行，**起不来时把 stderr 一起打印**。
  原来那句"退出码 未知"什么线索都不给，只能靠重跑碰运气判断是不是偶发。

### 归还 / 返库沿用原入库人

机器从借出或维修回来时，系统会自动开一张「借出归还 / 维修返库」入库单 —— 但以前这张单
**根本不写入库人**。结果是这台机器出去一趟再回来，「这台机器谁收的」就在界面表格、
标签、出入库记录和导出里全变成空白，而那正是这些地方的第 8 列。

- 新增 `src/server/services/inboundHandler.ts`，取法二级：
  1. 机器当前挂着的入库单 —— **外借期间 `SerialItem.inboundOrderNo` 不会被清空**
     （只有新的入库确认才覆盖它），所以建归还单的那一刻它指的就是当初那张采购单；
  2. 第 1 级读不到时**按流水回溯**：翻这台机器的 IN 流水，取最早那张有入库人的入库单。
     走流水而不是走 `SerialItem` 上的快照字段，是因为流水是唯一真相、快照会被后续单据改写
     —— 这一级是为了多轮借还也能传下来。
- 优先级：**界面上显式填的 > 原入库人**。"这次是别人代收的"这种场景必须盖得过继承值。
- 顺带修掉三处文档漂移：`docs/接口清单.md` 与 `README.md` 里还写着入库人"存进 `extra.handler`"
  /"写进单据备注" —— 上一批已经把它提成真列了，说明文档也漏改。
- 顺带修掉一处"功能做了但演示不出来"：`prisma/seed.ts` 从来不写入库人，所以全新装完打开界面
  第 8 列全是空白（`docs/images` 的截图也出自这份数据）。现在三张演示采购单分别记
  李仓管 / 王仓管 / 陈仓管，并加了两条回归盯着（`演示数据里入库人不是空的`、
  `历史记录读得出演示单的入库人`）—— 后者一开始写成"看 /history 第一页"，
  结果抓到的是本脚本自己刚建的测试单，改成定点查 `RK-DEMO-0001` 才是真的在验演示数据。
- **修掉一类自检抖动**：`test:browser` 连着跑时曾出现"一条红 + 后面全部级联红"
  （`outbound-submit` 等待超时，抽屉被留在打开状态，之后每一步点击都点不动），
  单独重跑立刻绿 —— 根因是机器忙时固定 15 秒的等待太紧，不是代码坏了。
  原来 7 个脚本散落着 **50 处** `timeout: 15000`，现在收成 `scripts/lib/browser.mjs` 的
  一个 `WAIT = 45_000`（同 LIMITS 的思路：一处定义，别各自抄）。
  连跑两轮 `test:browser` 全绿、零失败才敢这么说。
- 没有回头改已有库里的演示单（那是运行期数据，重灌 seed 只会把库搞乱）。

- 回归 213 → 222 项：借出归还沿用、归还后机器档案仍显示、**送修返库第二轮仍传得下来**
  （证明第 2 级流水回溯不是摆设）、退货入库显式填写时以填写为准。
  变异测试：把归还单的 handler 改回 `null`，三条断言立刻红。
- 自检基础设施补了一处自己的不足：临时实例启动失败时，上一版只收集 stderr，
  而**启动横幅走的是 stdout** —— 于是报"进程还活着但没响应健康检查"却给不出任何线索。
  现在两个流的尾部都打进错误信息。

### 客户退货入库：补相机、留空全部沿用、提示里写清"配置变了别走这里"

三件事一起做的，因为它们是同一个动线上的三个"用户只能靠猜"：

- **序列号框补上相机扫码**。以前这个弹窗只能扫码枪或手打，而主表单早就有相机入口 —— 手机上退货时没法扫。
  相机是全局一个组件，所以加了 `scanTarget` 决定结果写进哪张表单（主表单 / 退货弹窗），
  而不是再挂一个 `CameraScanner`（两个同时持有摄像头流是新的麻烦）。
- **经手人和备注留空 = 沿用这台机器当初的值**。经手人上一批已经做了；备注在**机器档案**层面本来就跟着机器走
  （`stock.ts` 的 `existing.remark` 兜底），但**单据上**那张退货单的备注列还是空的，
  于是出入库记录里看起来"什么都没写"。现在单据与行都带上沿用值，和经手人行为一致。
  价格沿用当初入库成本、型号取机器档案，这两条本来就有，一并写进文档。
- **提示里加"配置变了请走收货入库"**。退货入库沿用机器原来挂的型号，换了内存/硬盘/显卡也不会新建型号 ——
  这个后果界面上原来完全看不出来。同时写明留空会沿用旧值、库位留空是"未归位"而不是回原位。

顺带被自己的新断言抓到一件事：**退货弹窗里的相机按钮只有 20×20**，而主表单同样的写法是 27 ——
"看起来一样"的两个按钮，点击区差了三分之一，手机上就不是一回事。现在两处都显式给到 28×28，
`test:ui` 里加了一步专门量它（阈值 28，改小就红）。同时修掉我那个新步骤的收尾：
弹窗没关干净会把遮罩留在页面上，后面每一步的点击都被吃掉，表现成"全线超时"，
根因却在这一步 —— 现在关闭失败会自己报错，并明确提示后面那些失败不是独立问题。

回归 222 → 227 项（沿用三件套 + 原始单建立 + 只填 SN 也能成功）；`test:ui` 多一步、23 张截图。

### 新增「单据中心」：一台机器经历了什么，一页看完；补打标签的入口搬到这里

后端 `/stock/serial/:sn` 早就写好了，注释里就叫"售后追溯的核心接口" —— 但**没有任何页面在用**，
所以它也没有一条回归。想知道一台机器的经过，只能分别在库位查询、出入库记录、待还清单里翻。

- **新页面 `/machine`（导航「日常操作」组，权限 `stock:read`）**：扫 SN（扫码枪 / 粘贴 / 相机都行）
  → 机器档案 + 履历时间轴 + 打印这张标签 + 批量补打。
- **接口补齐三块**：
  - `moves` —— 库位移动**不在流水里**（它是独立业务表 `LocationMove`），不并进来履历就缺一块；
  - `holder` —— 机器在外面时"在谁手上"：从 `outboundOrderNo` 反查出库单，带类型、客户、应还日期、单号；
  - `handler` —— 复用 `attachHandler()`，不在这里再拼一遍三级回落的口径（那个函数原来是私有的，现在导出）。
- **顶栏的「补打标签」图标移除**，入口搬进这一页：来找机器和补标签本来就是同一件事。
  批量补打的能力没丢 —— 原来的 `LabelReprintButton` 组件整体挪到页底的「批量补打标签」卡片里，
  没有重写，所以"扫一串号一次打完、查不到的单独列出"这些行为原样保留。
- **`BIZ_TYPE_LABELS`**（`src/shared/constants.ts`）：流水 `bizType` 的中文名。
  大部分由两张单据类型表反推（中文名不重抄），只有撤销腿和调拨两腿单独交代；
  类型写成 `Record<BizTypeValue, string>`，**新增流水类型没配中文名 = 编译错误**。
  中途我一度在 e2e 里抄了一份 bizType 清单来断言"中文名有映射" —— 那是第四份真相，删了：
  编译期已经保证的东西，不该在测试里再维护一份列表。
- 履历里 `remark` 常常就是事件名本身（"送修 … 送修"），重复显示只是噪音，相同就不渲染。
- 回归 227 → 237 项（履历三块、库位移动合并、holder 内容、404 而不是 500）；
  `test:ui` 多一步（顺带断言顶栏那个入口真的不在了）、`test:mobile` 覆盖到 15 页。

### 修复：入库后打印弹窗一直弹

`web/src/pages/Inbound.tsx` 里 `labelData` 是组件体中的**对象字面量**，每次渲染都是新身份；
而自动打印的 `useEffect` 把它写进了依赖数组。于是：

入库成功 → 300ms 后 `printLabels()` → provider 的 `queue` 变 → `value` 变 → 本页重渲染
→ `labelData` 换了身份 → effect 依赖变化 → 再排一次 300ms 定时器 → 又调一次打印……

只要页面还在被别的东西驱动重渲染（react-query 的 30 秒轮询、鼠标悬停、任何 setState），
这个环就一直转 —— 表现就是**打印弹窗没完地弹**。

- 修法：`labelData` 改成 `useMemo(..., [result])`，依赖只放"真的会变"的东西。
- **按你的要求查了其它打印入口**：库位批量补打、单据中心单张打印、批量补打弹窗，三处都在点击
  回调里，不是 effect 驱动，没有这个问题。进一步把全项目 20 个 `useEffect` 的依赖都过了一遍，
  只有这一处同时满足"依赖是每次渲染新建的对象"**且**"副作用可重复触发"。
  另外两处本来容易踩的地方已经安全：`Outbound` 的 `grouped` 是 `useMemo` 过的，
  `CameraScanner` 早就用 ref 兜住回调（否则父组件每次渲染都会重开摄像头）。
- **补上能抓住它的断言**：`test:ui` 原来就拦截了 `window.print` 并计数，但**从来没人断言那个计数**。
  现在入库之后要求"入 N 台正好调起 N 次打印"，多了少了都红。
  变异测试：把依赖数组改成含一个 `{}`（复现同一个"依赖不稳定"机制），断言立刻报
  `入库 2 台却调起打印 5 次`。
- 教训写进 `DESIGN.md`：派生对象进 `useEffect` 依赖前必须 `useMemo` 到它的来源；
  凡是"副作用改变渲染、渲染又重跑副作用"的地方，测试必须断言**次数**而不是只看有没有报错。

### 履历明细补全：每一笔都写清当时的库位、往来单位与型号

「单据中心」第一版每笔事件只有 仓库 / 操作人 / 单号 —— 只有仓库等于没答，
一个仓库几十上百个库位；而"当时借给谁""从哪家供应商进的货"根本不在流水上，在单据上。

- 每笔事件新增：**库位**（`locationId` → 编码 + 名称）、**往来单位**、**原始单号**（采购）、
  **应还日期**（借出）、**当时的型号**。往来单位按 `bizNo` 批量回查入库单与出库单，
  一次查完不是每行一查。
- **`库位已删除` 与 `当时未归位` 分开显示**：`locationId` 有值但查不到那格 = 库位后来被删了；
  `locationId` 为空 = 当时就没归位。混成一个显示会把历史读成"机器乱放"。
  （对比：`LocationMove` 存的是编码快照，所以搬架记录不受库位删除影响。）
- 型号只在**和现在不一样时**才显示；流水的 `remark` 常常就是事件名本身，重复的不渲染。
- 回归 237 → 244 项：入库那条带得出当时的库位与型号、借出那条带得出客户与应还日期、
  以及"建单到临时库位 → 挪走 → 删掉该库位"之后接口必须标 `locationGone` 而不是谎报未归位。
  `test:ui` 也加了一条：接口给了库位，时间轴那一行就必须看得见它。
- 顺手修掉一个我自己写错的断言：`借出那条带得出应还日期` 一开始是红的 ——
  查下来是测试建借出单时**根本没传应还日期**，不是代码错。补数据而不是放宽断言。
  另有一条新写的断言是第一条的子集（凑数），删了。

### 顺带查清的一件事：正式库里 210 张出库单没有客户，是历史残留不是现行漏洞

做"往来单位"时发现 `data/wms.db` 里 221 张出库单有 210 张 `partnerId` 为空，
而 SALE/LOAN/REPAIR 是服务端强制挂客户的。三个怀疑方向都查了：

1. **自检还在写正式库？** 不是 —— 跑一次 `test:api` 前后对比三张表的行数与文件 md5，完全没变，
   日志也明确是临时实例。这条正是第 2 项（自检自带环境）断掉的。
2. **删客户级联置空？** 不是 —— `/partners` 根本没有删除接口，只有新建/改名/停用，
   而且查过没有 `partnerId` 指向已删客户的悬空行。
3. **有路径绕过校验？** 不是 —— 直接对正式服务不带客户建 LOAN/REPAIR/SALE，三种都被 400 拦住。

结论：那 210 张是**更早的构建**写进正式库的历史数据（当年自检直接打在正式服务上）。
客户是谁已无从考证，**不写迁移去编造**，履历里这些条目就如实显示"没有客户记录"。
记在这里是为了下次再看到这个数字，不用再查一遍。

### 待还清单：关键词框加相机扫码，导出补上 Excel（并搬到服务端）

两件事同一条页面上，一起做完。

- **关键词框右侧加了相机扫码**：扫完直接把号填进关键词并自动查。这个页面此前只能手打，
  而仓库现场是"手里拿着机器和扫码枪"的场景 —— 出库页、入库页、单据中心、退货弹窗都能扫，
  唯独待还清单不能。
- **导出从前端拼 CSV 改成服务端两个端点**：`GET /loans/export.xlsx` 与 `GET /loans/export`。
  原来后端根本没有待还清单的导出端点，前端逐页拉 500 条再自己拼 —— 所以界面上只有
  「导出 CSV」一个按钮，想要 Excel 得人打开 CSV 另存。
  现在按钮是「导出 Excel」+ 旁边小箭头选 CSV，和其它页面（出入库记录、机型统计、库位移动）一致。
- **顺手消掉一份两份真相**：取数、筛选、排序、列定义收进 `buildLoanRows`，
  列表分页和两个导出端点共用。以前列定义写在页面里（`CSV_HEADER` + 一段行构造），
  再加一个服务端 Excel 导出就会有两套列 —— 改一处忘另一处，导出的表和界面就对不上。
  前端那份 `CSV_HEADER` / `csvCell` / `dueText` 已删除（`noUnusedLocals` 是关的，
  编译器不会提醒这种死代码，得自己清）。
- 输入框带 suffix 会被按钮撑高的老问题，这一页也一并处理了（锁 `token.controlHeight`，
  点击区显式 28×28）。
- 回归 244 → 251 项：Excel/CSV 都能导出且是合法文件、**导出条数与列表条数一致**、
  CSV 表头 15 列逐字对死、**带 `q` 筛选时导出条数同步收窄且内容确实是那台机器**
  （最后这条盯的是"界面筛了、导出全量"——筛选参数没带过去时最容易漏，而且不报错）。
- `test:ui` 的待还清单那一步原来**只截图不判定**，现在断言四件事：关键词框有相机按钮、
  点击区 ≥28×28、有「导出 Excel」且有格式选择下拉、关键词框没被 suffix 撑高；
  另外真的填一个在借 SN 回车，断言列表只剩那一行。
  变异测试：把按钮 aria-label 改掉、把「导出 Excel」写成「导出 CSV」，两条断言立刻红。

### 导出按钮统一成一个控件（在库机型那处已经漂了）

「在库机型」的导出是蓝色主按钮、只写「导出」，而其它页面是默认样式、写「导出 Excel」，
菜单文案也各写各的。根因不是谁写错了，而是**同一个控件在四个地方各写一遍**
（出入库记录的两个 Tab、待还清单、在库机型），抄四份迟早漂。

- 新增 `web/src/ui/ExportButton.tsx`：样式、文案、菜单项（`EXPORT_MENU_ITEMS`）、
  悬停说明都只这一份。四个调用点全部换成它，各页删掉自己那份 `Space.Compact` + `Dropdown`
  和随之失效的 import。
- **`test:ui` 新增「在库机型」一步** —— 这一页以前完全没有自检覆盖，所以它漂了没人发现。
  现在断言四件事：按钮文字是「导出 Excel」、**不是 primary 样式**、有格式选择下拉、
  菜单文案与其它页逐字一致。变异测试：把那一处改回旧的蓝色「导出」，两条断言立刻红。
- 顺带把默认悬停说明里的"最多 2 万条"改成从 `LIMITS.exportRows` 取 ——
  以前是写死的「2 万」，限额改了文案不会跟着改。

### 在库机型的「数量排序」改成正序 / 倒序

原来是「多 → 少」「少 → 多」，按你说的换成**正序 / 倒序**。

映射按仓库的使用习惯定：**正序 = 数量由多到少**（默认，也就是统计报表的正常看法），
**倒序 = 由少到多**。第一版我按"正序 = 升序"的常规读法写反了，你指出来之后对调回来；
值的顺序也跟着调整，让默认的「正序」落在左边第一个。行为（服务端 desc/asc）始终没动，改的只是标签对应关系。

换文案最怕的是"字改了、方向反了"没人发现，所以 `test:ui` 里那条在库机型的断言盯三件事：
文案必须是 `正序/倒序`、默认必须选中正序、**点倒序后首行台数必须真的变小**（实测 4 → 1）。
变异测试：把两个标签互换（方向不动），三条断言全红 —— 也就是说这个约定现在有东西守着，
以后谁再把对应关系改反，自检会直接报"文案和方向对不上"。
README 里那句"右上角可以切成「少 → 多」"也一起改掉，不留旧文案。

### 网页上可以恢复了：系统设置 → 数据备份 新增「恢复数据」

以前恢复只能在服务器本机手工做（停服务 → 换 `wms.db` → 删 `-wal`/`-shm` → 重启），
README 里甚至写着"为防止误点丢数据，网页上不提供一键恢复"。这次按需求把它做进界面，
所以那句话也一并改掉 —— 留着就是文档和功能互相打脸。

四道闸（后端逐条实现；前端只是让人没法手滑）：

1. **角色必须是 ADMIN** —— 主管也有 `setting:write`，但恢复不给
2. **重新输入本人密码** —— 光有登录状态不够；密码错还会记一条 `BACKUP_RESTORE_DENIED` 审计，
   那是有人反复试探的唯一线索
3. **逐字输入「恢复数据」** —— 不接受变体、不做大小写宽容，否则等于没这道闸
4. **文件必须真是 SQLite** —— 文件头 + `PRAGMA quick_check` 都过才收，改扩展名冒充没用

服务端另外做两件界面管不到的事：**动手前先给当前库留一份安全备份**（选错能退回去，
文件名回给前端显示），以及审计记录。上传走 JSON + base64（服务没装 multipart 插件），
上限 18MB，只收 `.db`。

**重启这一环是靠实测才发现做错的。** 换数据库文件必须先断开连接，所以恢复完必须重启；
第一版换完文件、拉起了新进程，却**忘了让自己退出** —— 于是重启器等满 60 秒超时后硬起，
新进程撞 `EADDRINUSE`，表现成"恢复完服务起不来了"。现在补上 `shutdown()`，
并且用**监听端口背后的 PID** 来验证（只看 `/health` 通不通是没用的：旧进程没死时一样通）。
实测：恢复后第 2 秒 PID 从 460 换成 19432，恢复之后新写入的那条客户随备份消失、
其余数据完好 —— 这才叫真恢复 + 真重启。

也实测出第二个坑：`createBackup` 拒绝同一秒内第二次备份（文件名精确到秒会撞），
而"点完立即备份马上点恢复"正好撞上 → 恢复直接 500。改成等一秒重试，再失败就给一句
看得懂的错（并且明确"恢复未执行"）。

- 回归新增 9 项（四道闸 + 来源互斥 + 两种坏文件 + 密码错误记审计 + 若干次失败尝试后数据仍在）。
  **成功路径不进 `test:api`**：它会重启临时实例，`instance.stop()` 只杀得着原进程，
  会留下占着临时库的孤儿。这一条用独立脚本在受控临时实例里验，靠 PID 变化判定。
- 闸是有效力的：把角色闸和口令闸拆掉，对应断言立刻红。
- 端点 85 → 86，接口清单同步；`BackupFile` 类型从 Settings 页面里提到 `types.ts`
  （恢复卡片也要用，两处定义就会漂）。

### 系统状态页：三张卡合成一张，运维说明从界面撤掉

原来「系统状态」这一页是三张卡（开机自动启动 / 系统体检 / 访问方式与 HTTPS），
每张底下还挂一段"这是维护员该怎么操作"的说明。别人只是想看看服务和库的状态，
却要先划过两大段运维教程。

- 合并成**一张「系统状态」卡片**，12 项信息用同一个 Descriptions 排：
  服务版本、已运行、上次体检、清理过期会话、WAL 检查点、开机自动启动、启动项文件名、
  当前访问地址、局域网 HTTPS 地址、服务器时间、数据库、自启状态说明。
  **对账结果挪到卡片标题右侧**——这一页唯一需要"看一眼就知道有没有事"的信号，
  不该埋在中间一段文字里。实测卡片高度从三张卡收成 241px。
- **撤掉两段界面里的运维说明**（"请在服务器本机操作"、"HTTPS 在服务器本机配置"）。
  内容没丢：README 里本来就有托盘开自启、自签名证书、`HTTPS=0` 的段落，那些才是维护员会查的地方。
- `test:ui` 加了一条断言：这一页必须只有一张卡、**卡内不能再有提示框**、标题右侧必须有对账标签、
  六项关键信息一项都不能少。变异测试过（塞一个不存在的字段名，立刻红）。
- 顺带修掉**打包说明里两处一直就错的说法**：`说明.txt` 写着"浏览器「系统设置 → 开机自动启动」点一下"，
  但那个开关早就只读展示、实际只能在托盘上勾。这不是这次改动造成的，是文档没跟着改，
  现在改成指向托盘，并注明网页只显示状态。README 里"结果见「系统设置 → 系统体检」"
  也跟着改成「系统状态」。

### 数据备份页卡片顺序调整；修掉「局域网 HTTPS 地址」其实是 http

**卡片顺序**改成 自动备份 → 恢复数据 → 备份文件。恢复是"出了事要立刻找到"的动作，
以前排在备份文件列表下面，得先扫过一长串文件才能看到。

**HTTPS 地址是个真 bug**：`/health` 只有 `lanUrl`（`http://…`），界面却把它放在
标签「局域网 HTTPS 地址」下面显示 —— 于是那一行写着 HTTPS、给的是 http。
照着抄到手机上的人会发现相机扫码根本不能用（非安全上下文不允许调摄像头），
而这恰恰是这一行存在的唯一理由。

- `/health` 新增 `lanHttpsUrl`：用与 `lanUrl` 同一个内网地址、按 `HTTPS_PORT` 拼 https；
  `HTTPS=0` 时返回 `null`。界面在 `null` 时如实显示"未启用（手机相机扫码不可用）"，
  而不是摆一个看着能用其实打不开的链接。
- 顺手把"选哪个内网地址"抽成 `lanHost()`：`lanUrl` 与 `lanHttpsUrl` 共用它，
  保证两行指的是同一台机器，不会出现 http 指一个网卡、https 指另一个。
  （启动横幅仍然列**所有**局域网地址，那是给人挑着用另一回事，没动。）
- 验证不是只看接口返回：`curl -k https://…/api/health` 确认那个 https 地址**真能连上**，
  再在浏览器里读渲染出来的单元格（第一次读到 http 是旧页面的缓存，绕缓存后确认是
  `https://192.168.31.89`）。
- `/health` 以前**一条回归都没有**。补了三条：`lanUrl` 必须是 http、必须有 `lanHttpsUrl` 字段、
  HTTPS 未启用时必须为 null。回归 260 → 263 项。

### 库位容量上限：超出就进不去

`Location.capacity`：`null` = 无限制，整数 = 该库位最多放几台**在库**机器。
迁移只加一列，现网 15 个库位全部落进"无限制"，行为一个都没变。

**拦在三个"机器进入库位"的时点**，一处把关（`services/capacity.ts`）：
入库确认、移库、撤销出库的归位。

- 为什么拦在**确认**而不是建草稿：草稿不占库存。两张草稿填同一个满库位时，
  前一张确认成功后后一张必须确认失败 —— 校验点只有落在真正记账的那一刻才不会说谎。
  实测还顺带证明了一件事：被拦的入库**不会留下半入库的机器**，被拦的移库**不会偷偷改库位**。
- **撤销出库归位也被拦**（按确认过的决定：提示先腾位，不做例外）。
  否则"出库再撤销"就能绕过上限，那上限就是装饰。实测：腾开位置前撤销 409 且机器仍是已售
  （整体回滚，没有半撤销状态），腾开后撤销成功并回到原库位。
- **只数在库机器**：出库会清空库位，所以借出/送修/已售都不占容量。
- **调低上限不赶已在架的机器**，只拒绝新机器进入 —— 改上限是收紧规则，不是下达搬家指令。
  库位列表把这种状态显示成红色的「3 / 2 台」，不是悄悄放行。
- 容量**不收 0**：要封一个库位应该用「停用」。限容 0 既赶不走已在架的机器，
  又会让界面出现"限容 0 台却有 3 台"这种没人能解释的状态。
- 界面上：新建/编辑库位多了「无限制 / 指定数量」，库位列表多一列「容量」。
  PUT 是 partial 校验，所以"改回无限制"必须**显式发 null** —— 不发的话这个状态永远改不回去，
  这条专门有回归盯着。

回归 263 → 288 项（25 条容量用例：进得去、进不去、提示内容、半入库、半撤销、
腾位后成功、改回无限制、调低不赶人、超员拒新）。变异测试：把 `assertLocationCapacity`
改成空转，9 条立刻红。

### 已知缺口（本轮之后仍然存在的）

到这里，四路审查列出的问题只剩这些：

- **明确决定不处理**（理由与复核条件写在 `AGENTS.md` 第六节）：首登强制改密、
  `key.pem` 权限收紧、防爆破计数器持久化（现在仍只在内存、重启清零、只按来源 IP）。
- **绿色包的结构性限制**：Prisma CLI 与 schema engine 被 `GREEN_PRUNE` 剪掉，所以那种部署
  跑不了 `migrate deploy`，只能靠「更新数据库结构.bat」补加法列；改名/改类型/删列需要人工。
- **外部启动的服务托盘不接管**：托盘只管理自己拉起的子进程，此时「停止服务」只能依赖优雅关闭端点
  （代码里已注明，不是新引入的）。
- 迁移基线是本轮新加的，**还没有在真实的老部署上演练过一次升级**（副本库上验证过状态与 checksum）；
  第一次用它发版时，建议先在备份库上走一遍 `db:baseline` → `db:migrate` → 启动自检。

> 更正一条我自己在上一轮写错的结论：我说过"没有登录限速"，那是**核实错了文件**
> （grep 的是 `lib/auth.ts`，限速在 `routes/auth.ts`）。实际早就有：同 IP 连续失败 10 次锁 5 分钟。
> 本轮据此只补了两个真缺口：失败计数 Map 永不清理（只在登录成功时删，长跑只增不减）、
> 用户名不存在时短路跳过 scrypt 导致可按时序枚举用户名。

有一条审查结论**在验证后被推翻**，记在这里免得有人照着改：「xlsx 导出未防公式注入（CSV 防了）」不成立 ——
`=1+1` 在 xlsx 里进 `sharedStrings.xml` 当纯文本，全包零个 `<f>` 公式标签，Excel 打开不会求值；
CSV 那层防护是必需的（纯文本无单元格类型），xlsx 不是。

上一轮记在这里的"待决定的产品问题"（报废 / 退货入库 / 盘亏在 UI 里没有入口，而页面提示文字在让人走这些路径）
**已在本批解决**，见上面「界面补齐的入口」。

---

## v0.1.2（2026-11-26）—— 客户档案与界面打磨

### 新增：客户管理页

- 侧栏新分组「基础资料 → 客户管理」，维护名称、联系人、电话、地址、备注；编码留空由服务端
  按前缀取现有最大号 +1 自动生成（KH0001…），前端不再"先取号再提交"，消除打开弹窗立刻回车
  时编码为空报 400 的竞态
- 停用而非删除：停用后出库下拉不再出现，历史单据与记录全部保留
- 权限沿用既有 `partner:read/write`：销售可增改，仓管只读（新增按钮不显示）

### 行为变更：出库必须挂客户

- `SALE` / `LOAN` / `REPAIR` 三种出库原因服务端强制要求 `partnerId`（`SCRAP`/`TRANSFER`/`OTHER` 不受影响）；
  挂供应商或已停用客户直接拒绝。理由：待还清单的「借给」和对账都依赖这个字段，之前可以不填导致逾期不知道找谁
- 出库页未选客户时「确认出库」按钮禁用；客户下拉为空时给出「去客户管理新建」入口
- 回归新增 4 项断言（编码自动生成、KH 编码格式、不挂客户被拒、停用客户被拒），158 → 162 项全过
- 清理段改为 `DATABASE_URL ??=`，跑临时实例验证时不会误碰线上库

### 入库人与备注分列

- 入库人此前被拼在备注开头（`入库人：张三；真备注`），而单据 `extra.handler` 里本来就有独立一份。
  新增 `src/shared/remark.ts` 统一拆分约定：读接口优先取 `extra.handler`，老数据回落解析备注前缀
- 写入端不再拼前缀；`/stock/serials`、`/history`、入库单详情三处归一，导出 Excel 增加「入库人」列
- 存量约 3300 条带前缀的备注**不洗数据**，靠读时归一兼容，界面已看不出拼接痕迹

### 界面打磨

- 库位热力色阶从绝对阈值（≤2/≤5/≤10/≤20，演示数据时代产物）改为按当批 min–max 相对归一，
  1652 台规模下 12 个库位从"全同色"变成 5 档；大屏与库位管理、入库选库位共用同一函数，
  卡头加色阶图例与实际区间
- 表头圆角压平（`Table.headerBorderRadius: 0`）、卡片加 `overflow: hidden`：表格通栏时
  表头圆角露白边、表尾方角盖住卡片圆角
- 大屏「最近出入库」配置列回归正文层级（原来误用副文本 12px secondary）；全站 10 处
  「方向/状态」标签列改 `align: center`，标题与标签中心线对齐
- 空洞收口：出库核对卡空态给最小高度并与右列等高、库位管理左右等高并补占用摘要、
  入库说明卡改 sticky；机型统计默认分页 50 → 20（页面高 2998 → 1588）
- 手机端 KPI 金额单位掉行修复（数字块 `nowrap`）

### 补打标签升到顶栏

- 顶栏新增打印机图标：任何页面扫/粘多个序列号 → 预览（型号·配置·入库日期·状态）→ 一次打完，
  不用再"先找机器在哪个库位 → 进库位管理勾选"
- 打印引擎抽成全局 `LabelPrintProvider`（队列 + `PrintLabel` 挂载点 + `labelOfSerial`），
  顶栏入口与库位管理的批量补打共用同一个引擎，避免两份串行逻辑
- 库位明细表每行的打印图标收成卡头「补打标签 N 张」批量按钮 —— 删控件不删能力
- 图标按钮补 `aria-label`：没有文本的图标按钮，读屏和自动化都定位不到

### 表格列与口径统一

- 「配置」（`CPU · 显卡 · 内存/硬盘`）定为认机表格的必备列：出库核对、库位明细、出入库流水、
  移位弹窗、盘点明细、单据详情抽屉全部补上。两个细分口径例外保留拆列——库位查询（按各维度分别筛）、
  在库机型统计（本身按配置分组）
- 拼法收进 `src/shared/spec.ts`，前后端共用。原先只在前端 util 里，而流水列与导出 CSV 需要服务端
  拼同一串——"两处各写一遍"正是配置漏显卡那个缺陷的来源
- 库位明细表删「状态」列：同一库位里的机器全都在库，这列没有信息量
- 命名收敛：大屏「单据号」→「单号」、待还「成本」→「入库价」、入库草稿「日期」→「业务日期」
- `/stock/resolve` 的 product 投影缺 `cpu/gpu/ram/disk`，导致从顶栏补打会打出**缺配置的标签**，已补齐。
  又一例"接口投影少字段"：界面看着正常，其实数据源没给全
- 单据详情抽屉由 Descriptions + Table 两块改成**一张四列表**（`showHeader={false}`，
  单据信息 6 行 + 每条明细 3 行，多明细单据插跨 4 列的分节行）；抽屉 760 → 880 顺带去掉了横向滚动

### 字体与间距

- 序列号/单据号字体三轮收敛：Consolas 系（含 Cascadia Mono、JetBrains Mono）的「0」中间带墨点 →
  换 Courier New 太细像打字机 → 换等线又与相邻的型号/配置列不成一体。最终**继承正文字体 +
  `tabular-nums`**，只在 `SnText` 上加 500 字重。结论：一行之内的一致性优先于给标识符配"专用字体"
- 分页条补左右 16px：表格卡一律通栏（`body padding: 0`），而 antd 分页自带 `margin: 16px 0`
  只有上下没有左右，「20 条/页」会直接顶在卡片右圆角上

### 踩坑记录

- **CSS 特异度**：antd 运行时样式用 `:where(.css-x)` 前缀（不计特异度），但它注入在静态样式表之后，
  所以同级类名数量的覆盖规则会输。分页间距要写到 `.ant-card .ant-table-wrapper .ant-table-pagination.ant-pagination`、
  单据详情外框要写到 `.wms-doc-panel .ant-descriptions-bordered .ant-descriptions-view` 才压得住。
  两次症状都一样：规则确实在构建产物里，计算值却纹丝不动 —— 靠扫 `document.styleSheets` 定位赢的那条
- **字体零形怎么量**：把「0」画到 canvas、取字形包围盒、再采中心 7×7 的墨点数。
  墨点 ≥ 12 即 dotted（实测 JetBrains 48 / Cascadia 49 / Consolas 48，Courier New 与等线为 0）。
  两个坑：`document.fonts.check()` 在 Windows 上对任何字体都返回 true（无用）；
  按固定坐标采样会把所有字体都判成带点
- `src/server/env.ts`：外部注入的环境变量优先于 `.env`。`process.loadEnvFile` 会无条件覆盖，
  导致 `DATABASE_URL=副本` 起的"临时实例"实际仍连生产库

### 工程

- 接口回归 158 → 162 项（客户编码自动生成、KH 编码格式、不挂客户被拒、停用客户被拒）
- `e2e-api` 清理段改为 `DATABASE_URL ??=`，在副本实例上跑回归不会误删线上数据

### 实机测试反馈：开机后托盘自己起来了，服务却没起来

现象：勾了「开机自动启动」，登录后托盘图标在，服务却是停的 —— 必须右键点一次「启动服务」。

原因不是"忘了启动"：`Main()` 里本来就调 `StartServer()`，绿色包里的 exe 也不是旧编译产物
（`package.mjs` 会比对源码时间）。是**只有一次机会**：托盘拉起 node 之后最多等 15 秒，
没监听就放弃，之后每 3 秒的轮询只负责把"已停止"显示出来，永远不会再试。
而登录后的头几十秒恰好最容易失败 —— 杀软第一次扫 `node.exe`、磁盘 100%、
上一个实例的数据库句柄还没放手、80 端口还被占着。子进程起来又死了，托盘就当作没这回事。

- 启动改成**带退避的重试**：每 3 秒复查一次，最多 12 次。一旦服务起来过就交还给人
  —— 无人监督地反复重启只会把"为什么起不来"变成"一直在重启"；手动点过「停止 / 重启服务」
  也不再自动拉，否则"我想停一会儿"会变成"停不下来"。
- 进程活着但 60 秒还不监听的，重试前先换一个新进程：否则 `StartServer` 只会一路回
  "正在启动"，重试等于什么都没做。
- 拉起的等待循环加了"子进程已退出就立刻返回"，不再白等满 15 秒 —— 那 15 秒挤掉的正是
  本该马上发起的下一次重试。
- 启动动作挪到消息循环起来之后。以前它同步跑在 `BuildTray()` 之前，登录高峰期图标要等十几秒
  才出现，看起来反而像"托盘没自启"。
- **子进程怎么死的现在会进日志**：`[tray] 服务进程退出（PID x，退出码 1）`、每次自动拉起的结论、
  托盘启动时的目录 / node / 端口。以前只有"启动它时抛异常"才留痕，而"起来了、报错退出"
  在日志里一点看不出来 —— "为什么起不来"就完全没有线索。

验证用的是对照实验，不是"看起来对了"：把 0.1.3 绿色包解到临时目录，用 PowerShell 以
`FileShare.None` 独占 `data\wms.db` 20 秒，模拟开机那一阵数据库被占住的窗口。

| 场景 | 结果 |
|---|---|
| 改动前的 exe | 障碍解除后再也没起来：105 秒全程"没监听"，必须人工点一次 |
| 改动后的 exe | t+19s 自己起来（第 7 次尝试成功），日志里留着前 6 次的退出码 |
| 改动后、不设障碍 | t+2s 起来，且**只尝试 1 次** —— 重试不是常态噪音 |

顺带修掉实验本身的两个假失败：上一轮没杀干净的托盘会撞上单实例互斥量（弹个框就退出，
看起来像"改了没生效"）；PowerShell 里 `| Out-Null` 会把 FileStream 丢掉、句柄随即被回收，
锁其实没生效。现在实验前后都断言残留进程数为 0，并断言独占真的成功，否则直接判实验无效。

### 打包修正：zip 条目名用反斜杠，换个解压器就解出一堆乱码文件名

做上面那个实验时顺手发现的：`Compress-Archive` 写出的条目名用**反斜杠**分隔，而 zip 规范
（APPNOTE 4.6）要求正斜杠。资源管理器和 7-Zip 认反斜杠，所以日常发版一直没出事；
但 `unzip`、Python `zipfile`、Mac 的归档工具解出来是一地乱码文件名 —— 现象是"这个包坏了"，
而打包那台机器上验过一切正常，最难联想到一起。

- 打包改成直接走 .NET 的 `ZipArchive`，条目名自己拼（正斜杠、保留顶层目录名）。
  **试过系统自带的 bsdtar**：在这套 `node_modules` 上会段错误（0xC0000005），
  产物比目录少 300 个文件却仍然"看着像成功" —— 这种静默少文件比直接报错危险得多。
- **压缩完核对条目数**：`✓ 12409 个文件全部入包`，目录文件数与 zip 条目数不一致就失败退出。
  漏文件不会在启动时报错，只会在实机上撞到"某个文件不存在"。
- 本机验证：`unzip -l` 里反斜杠条目 0 条；用 `unzip` 全新解压后目录树正常；
  包里的 `WMS-Tray.exe` 确实是新编译那一个（按字节数与 mtime 对过）。

### 发布改成固定两个包：Windows 绿色包 + Linux 服务器包

需求是"再打一份放 Linux 服务器上跑（那台机器有 Node），以后发布只出这两个包"。
原来的三种模式（小包 / 含依赖 / 绿色版）里，"这次该发哪个"每次都要重新想一遍，
所以收成两个固定产物，`npm run release` 一次全出，`--green` / `--linux` 单独出。

- Linux 包是 `wms-<版本>-linux.tar.gz`：不带 Node、带精简后的依赖、带建好的空库，
  外加 `start.sh` / `wms.service`（systemd）/ `更新数据库结构.sh` / `重置数据.sh`。
  `.bat`、`.ps1`、`.exe`、托盘 exe 一概不放 —— 留着只会让人以为能在服务器上跑。
- **两个坑都是"在 Windows 上一切正常，解到 Linux 就崩"**：
  - Prisma 的查询引擎按"打包这台机器"选文件。`schema.prisma` 加了
    `binaryTargets = ["native", "debian-openssl-3.0.x"]`（glibc + OpenSSL 3，
    覆盖 Ubuntu 22.04/24.04、Debian 12、RHEL/Rocky 9；Alpine 要换 `linux-musl`）。
  - `tsx` 依赖的 esbuild 原生二进制同理，本机 node_modules 里只有 `@esbuild/win32-x64`。
    打包时 `npm pack` 取 Linux 那一份塞进发布目录，**不装进仓库的 node_modules** ——
    实测 `npm install @esbuild/linux-x64` 会被 npm 的平台检查直接拒掉（`notsup / EBADPLATFORM`），
    而 `--force` 把它装进开发依赖树又是另一回事。两个包各自删掉用不上的那个平台目录。
- **新增 `scripts/package-check.mjs`，压缩之前把包当"部署目标"问一遍**：关键文件在不在、
  原生二进制是不是本平台格式（按 ELF 魔数，防止取回来的其实是一个 404 网页）、shell 脚本里
  有没有 `\r`（有就是 `bash\r: command not found`）、以及服务端源码里每一个裸 import
  能否在**这个包的** `node_modules` 里解析到。最后这条是重点：裁剪清单删错东西不会在任何地方
  报错，只表现为"服务器上服务起不来"。变异测过：删掉 `@esbuild/linux-x64` 立刻两条红。
- 条目数继续核对 == 目录文件数。Linux 用 GNU tar 打 tar.gz（zip 不带可执行位，也不是 Linux
  上的默认工具）；**bsdtar 在这套依赖上无论打 zip 还是 tar.gz 都会段错误**，产物少 300~1500 个
  文件却仍然"看着像成功"，所以取 tar 时先验 `tar --version` 是 GNU tar。
  还有两个只在这台机器上撞到的：GNU tar 拿到 `D:\...` 这种绝对路径会 `Broken pipe`（改成
  cwd + 相对路径），`execFileSync('npm')` 在 Windows 上 ENOENT（npm 是 npm.cmd）。
- 顺带发现**每个发布包里都白胖了 126MB**：`node_modules/.prisma/client` 里留着 6 个
  `query_engine-windows.dll.node.tmp12345` —— 那是服务在跑时 `prisma generate` 改名失败留下的半成品
  （就是 AGENTS 里记的那个 EPERM）。robocopy 原样搬进包，而它不影响运行，所以没人会发现。
  现在打包时按 `.tmp<数字>` 清掉，并且把**另一个平台的引擎文件**也删掉（Linux 包里的 windows dll、
  绿色包里的 linux so）：两个包从 152.5 / 114.8 MB 降到 97.9 / 59.6 MB，解压后 288 / 196 MB。
- 顺手修一个 Linux 上才会撞到的问题：网页「从备份恢复」完成后原来是**无条件自己再拉起一个进程**
  （Windows 上必须这样，托盘只更新状态文字）。可 systemd 下 `Restart=always` 已经把服务带回来了，
  我们再 spawn 一个就是两个进程抢同一个端口 —— 表现恰好是"恢复完服务起不来了"。
  现在按 `INVOCATION_ID` / `SYSTEMD_EXEC_PID` 认出"是被 systemd 拉起来的"，那种情况下只退出、
  把重启交给 systemd；Windows 与手工 `sh start.sh` 两条路不变。
- 两份产物：green **97.9 MB**（解压 288 MB / 12404 个文件）、linux **59.6 MB**（解压 196 MB / 12399 个文件）。
  Linux 包解出来核对 18 项：关键文件齐、两个原生二进制都是 ELF、shell 脚本没有 \r、
  7 个运行时依赖全部能在包内解析；再用包里的文件把服务跑到端口上，
  `/api/health`、首页（`dist/web`）、`admin/123456` 登录、`/api/stock/verify` 对账全通
  —— 只把两个平台二进制临时换成本机能执行的，其余一律用包里的。
- **一处没法本机验证，说清楚**：这台机器没有 WSL 也没有 Docker，所以"在 Linux 上真跑一遍"
  没做到，只做到"按部署目标核对包"。第一次在服务器上跑，要看的是 `sh start.sh` 起得来、
  启动横幅里有局域网地址、`admin / 123456` 能登录、`systemctl enable --now wms` 后重启仍在。

### Linux 包在真机上跑通了，顺带查出一个所有人都装到的错误证书

放到一台测试机验证：Debian 13（glibc 2.41 / OpenSSL 3.5.7 / systemd 257）。
那台机器其实**没装 Node**（"有 Node 环境"是记错了），`apt install nodejs` 给的是 20.19.2，
正好是 engines 要求的下限之上。

跑通的部分：

- `ldd libquery_engine-debian-openssl-3.0.x.so.node` 全部解析到系统库（libssl.so.3、libcrypto.so.3），
  没有 "not found"；`@esbuild/linux-x64/bin/esbuild` 是静态链接 ELF；`start.sh` 是 LF 换行 ——
  这三个就是"Windows 上打的 Linux 包"最容易翻车的地方。
- `sh start.sh` 起服务：横幅、`/api/health`、首页 `dist/web`、`admin` 登录、`/api/stock/verify` 全通。
- 装 `wms.service` 后 `systemctl enable --now wms` 生效；`kill -9` 主进程，14 秒内 systemd 自己带回来，
  `:80` 始终只有一个持有者。
- 网页「从备份恢复」在 systemd 下走的就是上一轮新加的那条分支：恢复返回 ok → 服务退出 →
  systemd 重启，没有出现两个进程抢端口。

查出来的问题（**两个平台都有，不止 Linux**）：

- **每台装出来的 HTTPS 证书都是 SHA-1 签名的。** `selfsigned.generate` 不写 `algorithm` 时默认就是
  `sha1` —— 而手机相机扫码整条路的成立条件就是"https 能点继续访问"。现在显式 `algorithm: 'sha256'`，
  并让每次启动时认出旧证书是 SHA-1 就重签（自签证书从没被任何设备信任过，重签的代价只是多点一次继续访问）。
  这里有个自己踩的坑值得记下来：第一版判断写的是 `x509.sigAlgName`，**Node 的 `X509Certificate`
  根本没有这个属性**（`signatureAlgorithm` 要到 Node 23 才有，而 engines 只要求 ≥20.12），
  判断会静默不生效。改成在 DER 里认 `sha1WithRSAEncryption` 的 OID，并拿开发机现存那张证书
  做了 A/B：新生成 → 不是 SHA-1；放回旧的 SHA-1 → 日志说"旧证书是 SHA-1 签名"并换成 SHA-256。
- 启动横幅写死"关闭服务 托盘右键「停止服务」"，Linux 上没有托盘，这句让人对着任务栏找半天。
  现在按平台显示 `sudo systemctl stop wms（或 Ctrl+C）`。

两条**没动手的观察**：

1. 这台是公网 IP，journal 里已经能看到外部地址在批量试 `/api/stocktakes`、`/api/options`、
   `/api/stock/screen`（全部 401，没登录态）。测试期间我把 admin 口令从 `123456` 换成了强口令。
   AGENTS 里"默认口令不强制修改"的前提是**纯局域网内部服务**，公网这台已经越过那个前提 ——
   测完关机就好，别让它长期挂在公网上。
2. NAT 后的云主机上，「系统状态」里两行地址的口径不一样：**「当前访问地址」是对的**
   （`http://146.56.193.95` —— 它显示的是 `window.location.origin`，就是用户实际用的那个），而
   **「局域网 HTTPS 地址」给的是内网地址**（`https://10.206.0.6`）—— 服务没法知道自己被映射成哪个
   公网地址，手机在局域网外照着这行抄会打不开。内网部署没这个问题（两个是同一个地址）。
   要不要让 https 那行也按 origin 显示，你定。

### 并发写会把服务钉死：写队列 + 连接池，外加一条并发自检

在 2 核 2G 的 Linux 测试机上压出来的问题，**Windows 部署同样受影响**（同一套代码）。

现象（修复前，一万台规模的库）：

| 同时操作的人数 | 入库请求结果 | 大屏中位耗时 |
|---|---|---|
| 1~2 人 | 全成，53ms | 150~200ms |
| 4 人 | **45% 报 500**，中位 5.2 秒 | 222ms（p95 5 秒） |
| 8 人 | 31/40 报 500 | 5.1 秒 |
| 16 人 | 75/80 报 500 | 10.8 秒 |
| 24 人 | **118/120 报 500** | 15.1 秒 |

而那时 `load average` 只有 0.2、服务 RSS 215MB —— **CPU 是空的，全在排队**。

根因是两层叠加，不是一层：

1. **Prisma 对 SQLite 默认只给一条连接**。每个请求至少要做一次会话查询，于是"大屏那种几百毫秒的聚合"
   和"入库确认的事务"排在同一条连接上，谁先来谁把后面全堵住。
2. **多语句写事务各自占着一条连接等数据库写锁**。把连接数放开到 20 之后，4 个并发确实变快了（6~13ms），
   但 20 个并发时请求反而拖到 185~265 秒 —— 因为 20 条连接被 20 个互相等写锁的事务占满，
   读连一条连接都拿不到。**加池子只是把"快速失败"换成"缓慢失败"。**

修法：

- `src/server/services/writeQueue.ts`：写事务在碰数据库之前先在 JS 里排队。等待不再占连接、
  不占写锁，读始终能立刻拿到连接。排不进去（>30 秒）明确回 503「同时操作的人太多，请稍后重试」，
  而不是让人对着转圈无限等。
- `src/server/db.ts` 新增 `writeTx()`，15 处 `prisma.$transaction` 全部改走它
  （`grep` 扫过：现在只剩 `db.ts` 自己那一处）。
- `src/server/env.ts`：`DATABASE_URL` 带上 `connection_limit=20&socket_timeout=30000`。
  `socket_timeout` 默认 5 秒比业务事务自己的 30 秒上界（`TX_OPTIONS`）还短，
  等于"数据库还在排队就先给用户 500"。三个数都能用 `.env` 覆盖（写进 `.env.example`）。

防回归（这次之所以能发现，就是因为原来没有这一层）：

- 新增 `npm run test:concurrency`（已并入 `npm run check`）：6 个会话同时粘贴入库，
  断言 ①没有 5xx ②p95 < 2.5 秒 ③**在库数正好增加 N 台**（不增加就是在测空气）
  ④跑完之后对账仍然平。
- `npm run test:docs` 加一条规则：`src/server/**` 里不许再出现 `prisma.$transaction(`
  （除 `db.ts`）。变异测过：塞一处回去，立刻报"有 1 处绕开写队列直接开事务"。
- 顺带修 `scripts/make-loadtest.mjs`：**它造的 2 万条流水不挂序列号**，于是"余额按流水重算"
  自洽、但跟在库 SN 数对不上 —— 一万台的库里 200 个型号有 197 个报 `SERIAL_MISMATCH`。
  这直接导致压测报告里"对账不平"分不清是产品写坏了还是数据造坏了。现在改成
  「每台一条 IN + 每台不在库的一条 OUT + 借出/归还成对流水」，并在生成结束时**自检余额 == 在库数**，
  不平就退出非零。旧数据的表现是实测来的：那份库跑之前就有 197 条差异。
- **队列不认上下文，只认顺序**（这一条是被实测打脸之后改的）：第一版用 `AsyncLocalStorage` 做
  "嵌套放行"，怕事务里再开事务自己等自己。压测时发现一个怪现象 —— 用长连接的客户端一压，
  事务耗时是整整齐齐的 5.03 秒（正好 `busy_timeout`）；而每次新建连接的 curl 只要 181ms。
  对上了：ALS 的上下文会顺着 HTTP keep-alive 套接字漏到后续请求上，让下一个写请求以为
  自己已经在队列里，于是**绕过排队直接去抢写锁** —— 队列等于被悄悄关掉了。
  现在去掉 ALS，嵌套改成约定：内层一律把 `tx` 当参数传下去（`confirmInboundOrder(id, ctx, tx)`、
  `nextProductSku(executor)`），不开第二个事务；扫过全部 15 处调用点确认没有嵌套。
  万一将来写错成嵌套，也不该静默卡死 —— 排队上界会把它变成看得见的 503。
- **队列加硬看门狗**（`WRITE_TX_HARD_LIMIT_MS`，默认 35 秒，比事务自己的 30 秒上界晚 5 秒）。
  压测时抓到过一个真实形态：某个入库事务在引擎里再也没返回 —— 客户端、服务端、SQLite 谁都没报错，
  就是没有下文；日志停在 `开始 #9` 再没有 `完成 #9`。FIFO 队列被它一个钉死，之后所有写请求、
  连**不入队的** `session.create`（登录）都挂住，整台机器只剩读还能动。
  现在每一项单独计时，超时带着明确的 503 退出、放行后面的人，并在日志留一行警告。
  说清楚这是**止损不是根治**：放弃等待不等于回滚，那一笔可能稍后才落下去 ——
  所以提示语是"结果未知，请先刷新确认状态再决定是否重试"，而不是给一个好看的假保证。
- **而那个卡死的来源就是 ALS 的漏**：上下文顺着 keep-alive 套接字跑到后续请求上，
  那些请求以为自己已经在队列里，于是**两个交互式事务同时进引擎** —— SQLite 只有一个写者，
  两个事务互相等就成了永久卡死。去掉 ALS、队列严格按顺序之后，同一台机器同一套压测：
  4 会话 × 3 轮 = 36 个请求 1 秒跑完（入库 p50 72ms / p95 372ms），
  8 会话 × 3 轮 = 72 个请求 1 秒跑完（入库 p50 187ms），**0 失败，跑完对账 `ok=true`、差异 0 条**；
  看门狗一次都没开火（这是好事 —— 它只是保险）。
  修复前同一台机器：4 会话 45% 报 500、中位 5.2 秒；24 会话 118/120 报 500、大屏中位 15 秒。

还挖出一个更隐蔽的：**例行维护里的 WAL 检查点用了 `TRUNCATE`，它自己就是那个"顶住所有人"的东西**。
`wal_checkpoint(TRUNCATE)` 要拿到独占才能清空 `-wal`，有人在写的时候它一边等一边把后面的写者挡住 ——
压测时每个入库事务都要等 5.03 秒（正好是 `busy_timeout`），而维护自己的
「会话清理 / 审计清理」直接报失败。现在：

- 周期性检查点改 `PASSIVE`（能合并多少合并多少，从不等待、从不阻塞写者）；
  `-wal` 的日常收缩交给 SQLite 自己的自动检查点（默认 1000 页触发），关闭路径里的
  `TRUNCATE` 保留 —— 那时确实没有别的写者，也正是该归零的时候。
- 维护任务的两个 `deleteMany` 也走写队列：它们以前是"没人排队、跟用户事务抢锁"的写，
  负载一高就静默失败（会话表/审计表就此不再被清理，且不报错）。

修复后：

| 场景 | 结果 |
|---|---|
| 本机 · 一万台的库 · 16 会话 × 5 轮（写+读） | 240 个请求 3 秒跑完，**0 失败**，入库 p50 87ms / p95 284ms |
| 本机 · 6 会话 × 4 轮（`npm run test:concurrency`） | 0 失败，p95 29ms，在库数正好 +24，跑完对账仍平 |
| 那台 2 核机 · 24 会话 × 5 轮（写+读） | 服务端自己记的耗时 **p50 51ms / p95 1.2 秒 / p99 10.3 秒**；27 个写入里约 3 次超时（修复前是 118/120 失败、p50 15 秒）；**跑完之后对账 `ok=true`，差异 0 条** |
| 那台 2 核机 · 单发请求 | health 1.5ms、入库 51ms 级 |

诚实交代两句：

- 那台机器上的阶梯**没跑完** —— 我的压测客户端在 111 个请求时被 SSH 通道断开带走了，
  所以上表里 24 会话那一行是"半程样本"（27 个写入），不是完整的 120 个。
  服务端日志是权威记录，数字取自它自己的 `responseTime`，不是客户端猜的。
- 中途我误判过一次"写队列死锁"：日志里有个入库请求 6 分钟没有完成行。
  实际是客户端被通道断开带走、请求根本没发全；同一时间服务侧统计是"进 458 出 458、无悬挂"，
  本机用同一份一万台的库重跑 4 并发也是 1 秒 60 个请求 0 失败。
  真正在机器上被量到的瓶颈是**每个事务都要等 5.03 秒**（正好 `busy_timeout`），
  而等的是维护任务那个 `wal_checkpoint(TRUNCATE)` —— 这才是要修的东西。
- 24 并发在 2 核机上仍有 p99 10 秒和零星超时：**这台机器的上限就在这儿**，
  不是"修好了就无限扛"。真实柜台同时 5~8 人有余量。

### 容量实测：这台 2 核 2G 到底能同时供多少人用

满仓规模（一万台 / 200 型号 / 21,000 张单 / 30,000 条流水）在 42.192.46.200 上实测，
客户端跑在机器本机（不含真实网络 RTT）。**先纠正一句**：上一节里"32 会话 288 个请求 5 秒、
入库中位 0.8 秒"是在只有 1 个型号、3336 台的小库上量的，满仓下不成立。

| 同时高频操作的人数 | 入库中位 | 大屏中位 | 整机吞吐 | 5xx |
|---|---|---|---|---|
| 24（背靠背狂点） | 3.0 秒 | 0.90 秒 | 14.3 req/s | 0 |
| 48 | 7.4 秒 | 0.96 秒 | 14.5 | 0 |
| 64 | 10.6 秒 | 0.96 秒 | 14.2 | 0 |
| 60（每人每 3 秒一次动作） | 7.5 秒 | 0.78 秒 | 14.7 | 0 |
| 100（同上） | 16.9 秒 | 0.93 秒 | 13.7 | 0 |

结论：**整机吞吐钉在约 14 请求/秒**（约 5 次写 + 9 次读），加人不加吞吐，只加排队时长——
而排队是**有秩序的**：全程 0 个 5xx、0 次看门狗、`NRestarts=0`，1920 次并发入库跑完之后
对账仍然 `ok=true, issues=[]`。查询受影响小得多（大屏从空闲 11ms 到满载 0.9 秒）。
换算成实际使用：十几二十人同时高频录入很宽裕；五六十人可正常用，写入等几秒；
瓶颈是 CPU（满载 load 2.8 / 2 核），不是内存（还剩 1.4GB，虽然这台没配 swap）。
没测的：>100 人、真实广域网 RTT、手机扫码 HTTPS 并发。

### 那两句"诚实的话"都收口了：根因用 strace 钉死，自愈链实测走通

上一节留了两条未验证：① 自愈路径从没被真实触发过；② "事务在引擎里永不返回"的机制没查到底。
现在两条都有证据了。

**① 自愈链实测走通。** 办法很直接：把阈值调到不正常——给 systemd 加一个 drop-in
`Environment=WRITE_TX_HARD_LIMIT_MS=1000`（正常事务要几十毫秒到几秒），再让 32 个会话并发写。日志里
完整走了一遍：

```
[writeQueue] 一个写事务超过 1 秒没有返回（连续第 1 次），放弃等待并放行队列
[writeQueue] 一个写事务超过 1 秒没有返回（连续第 2 次），放弃等待并放行队列
[writeQueue] 写路径连续 2 次卡死，服务退出由 systemd/托盘重新拉起
wms.service: Main process exited, code=exited, status=1/FAILURE
wms.service: Scheduled restart job, restart counter is at 1
Started wms.service   ← 3 秒后
```

重启后写入恢复正常（4 会话 12 次入库全成），而且**被放弃的事务没有留下半截数据**：
124 次入库被 503 中断，跑完之后 `SerialItem / StockLedger / StockBalance` 三张表
只按真正成功的那 43 笔同步增长，对账 `ok=true, issues=[]`。撤掉人为阈值后再压 16 会话，0 失败。

**② 根因钉死：Prisma 的 SQLite 引擎不能同时接两个写。**
把机器上的代码退回会卡死那一版（`88440dc`：队列 + ALS、登录/审计不排队、清理不分批），
用老配方复现（6000 条过期会话 + 重启 + 8 会话并发），卡住之后 `strace`：

- 主线程 `do_epoll_wait`，**引擎的 8 个工作线程全部停在 `futex_wait`，超时参数是 NULL**；
- 12 秒的 strace 里**没有任何一次 `read`/`write`/`fsync`** —— 排除磁盘，也排除 CPU（CPU 时间只有 4 秒）；
- 日志里 P1008（socket 超时）确实报了 4 条，但报完之后那把内部锁仍然被 parked 的线程持有，
  所以后面的写一个个撞上去全挂，直到进程重启。

结论不是"优化空间"，是**一条必须回避的约束**：引擎内部的等待既不能计时也不能放弃，
所以同一时刻只能放一个写进去。这解释了为什么"只排事务、不排登录/审计"会出事
（并发写一进引擎就死锁），也解释了 ALS 那个洞为什么致命（它让写请求绕过硬排队）。
现在的形态是：读并行、写串行、串行点在 JS 层，等待可见可控。

**留下的规矩**（写进代码注释与架构文档，别再被"优化掉"）：
1. 任何写（哪怕一条 `insert`）都走 `writeTx` / `queuedWrite`，不要图省事直接叫 `prisma.xxx`；
2. 不要给写队列加"上下文放行"之类的便利——上一版就是这么把死锁换来的；
3. 真要提升并发写的能力，出路是换数据库引擎，不是调这里的参数。

### 去掉转译器：服务端改用 Node 原生类型剥离直接跑 .ts

动机不是性能（实测：tsx 701ms / 原生 612ms / 编译 502ms 冷启动，运行期三者一模一样），
而是**健壮性**：tsx 依赖一个按平台分的 esbuild 原生二进制，为了把它塞进 Linux 包，
打包脚本要额外从 registry `npm pack` 一份、要在 `start.sh` 里补 `chmod +x`、要在出包前断言它在不在。
这类"只有到现场才炸"的环节，少一个就少一个。现在 Node 自己剥类型，那整层依赖消失了。

改动：

- **151 处相对导入从 `.js` 改成 `.ts`**（Node 不做 `.js`→`.ts` 重映射，tsx 会）。
  这里踩了两个只有自己会撞上的坑：
  1. `prisma/seed.ts` 那种**没有 `from` 的副作用导入**（`import '../src/server/env.js';`）
     第一批正则没覆盖到，跑到模糊测试才炸；
  2. `tsc --noEmit` 对 `.js` / `.ts` 两种写法**都放过**（Bundler 解析会做映射），
     所以类型检查全绿而生产一启动就 `ERR_MODULE_NOT_FOUND` —— 于是给 `test:docs` 加了一条
     机械规则"相对导入必须写 .ts"，并顺手发现端点扫描器自己写死了 `.js` 后缀：
     改完导入后它一个端点都认不出来，报"文档有、代码无 54 个"，看着像文档烂了，
     其实是扫描器的假设过期了。两条都做了变异测试（塞一处 `.js` 回去立刻红）。
- `package.json`：`start` / `dev:api` / `db:*` / `test:parser` / `prisma` 全部改成 `node` 直跑；
  `engines.node` 抬到 **>=22.18**；卸载 tsx，`esbuild`/`@esbuild` 加进出包裁剪清单。
- 所有拉起服务的入口跟着改：`scripts/lib/instance.mjs`、`launch-hidden.mjs`、`start-console.mjs`、
  `WMS-Tray.cs`（托盘要重新编译）、两个 `*-autostart.ps1`。
- `package-check.mjs` 反过来断言**包里不许出现 tsx/esbuild**；Linux 安装说明改成
  "必须 Node 22.18+，apt 的 20.19 不够"，并给出 NodeSource / 官方 tarball / nvm 三条装法。
- tsconfig 开 `allowImportingTsExtensions`（`noEmit` 项目本来就有，不冲突）。

代价说清楚：**Linux 部署的 Node 门槛从"apt 一条命令"变成"要自己装 22"**。这是这次交换的定价，
不是可以忽略的小事。另外语言子集受限（`enum`、`namespace`、`constructor(private x)` 不能用）——
扫过全部代码，现在一处都没有，但以后有人顺手写一个就会在生产炸，所以这条也写进 AGENTS 第 8 条底线。

验证：`npm run check` 全绿（41 解析 + 模糊测试 A-H + 288 接口 + queryKey + 并发自检 + 文档核对）；
本机原生直跑起服务 616ms，health / 首页 / 登录 / 对账全通。
- **顺带补了一道启动版本守卫 `src/server/boot.mjs`**（这条是部署到真机时才暴露出来的）：
  测试机上 apt 装的 Node 是 20.19，`node src/server/index.ts` 报的是
  `TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts"` —— 一句对使用者毫无意义的话，
  而 systemd 每 3 秒拉一次、每次都同样崩，**`NRestarts` 一路涨到 85**，机器被一个永远不可能成功的循环占着。
  现在所有入口（`npm start`、托盘、`launch-hidden`、`start.sh`、临时实例自检）都先经过 `boot.mjs`：
  版本不够就打中文原因 + 三条装 Node 的命令然后退 1；`wms.service` 另加 `StartLimitBurst=5`，
  连续失败就放弃，不再无限循环。守卫必须放在 `.mjs` 里 —— 放在 `.ts` 里会跟业务代码一起炸，轮不到它说话。
  验证：把门槛临时改成 99 再跑，输出就是那句"需要 Node.js 99.18 或更高，当前是 v22.23.5"加装法；
  真机装上 NodeSource 的 22.23.5 后 `NRestarts=0`、服务正常。
- 测试机（Debian 13 + Node 22.23.5，满仓一万台）复测并发：
  8 会话 × 5 轮 = 120 个请求 8 秒、**0 失败**，入库 p50 468ms；
  16 会话 × 5 轮 = 240 个请求 16 秒、**0 失败**，入库 p50 1.53 秒；跑完对账 `ok=true，差异 0 条`。
  两个包也跟着变小：green 97.9 → **93.2 MB**、linux 59.6 → **54.9 MB**（少的就是 tsx + esbuild 那份平台二进制）。
- 过程里又抓到一次"没测到却像测到了"：并发脚本把 4xx 不算失败，
  于是我重装库、口令回到出厂值、登录全 401 的情况下，它照样报"0 失败"。
  现在客户端也断言**必须真的有入库成功**（`一次入库都没成功 → 退出码 2，这一轮数字没有意义`）。


### 并发写第二轮：把"没人报错的永久卡死"关进笼子

上一轮（写队列 + 连接池）之后重压，发现一个比"报 500"糟得多的形态：

> **读全部正常，任何写都不返回，而且不会自己好。** 服务不崩（`NRestarts=0`）、日志不报错、
> CPU 空着（load 0.03）、磁盘不慢（400 次 fsync 中位 2.2ms），维护任务一条会话也没删掉。

新机器（Debian 13 / 2 核 2G，干净环境）上稳定复现：造 6000 条过期会话 → 重启服务 →
压测跨过它启动后 60 秒的那次维护 → 4 会话还能过，8 会话开始全灭，之后登录都要等 20 秒超时。

三件事依次补上：

1. **维护清理改成分批**（500 行一批，每批单独排一次队）。
   原来是一条 `deleteMany` 删几万行 —— 那条语句会**一直占着写锁直到删完**，
   正是它把"启动 60 秒后的批量入库"钉死的。本机验证：6000 条会话 + 3000 条审计，
   分批跑完 84ms，删干净，`npm run check` 全绿。
2. **WAL 检查点已经是 PASSIVE**（上一轮改的），这轮确认它不是唯一元凶。
3. **所有写都排队，不只是事务**。这是被实测打脸的第二次：上一轮只把多语句事务排进队列，
   `session.create`（登录）和审计写入照旧直接落库 —— 于是卡死的那个写**永远不入队**，
   看门狗一次也数不到它，"连续 N 次就重启"的判断根本触发不了。
   现在登录、审计、过期会话删除都排队：SQLite 本来就只有一个写者，排队不会少做任何事，
   只是让等待变得**可见、可计时、可放弃**。
4. **写路径确认废掉就主动退出**（连续 2 次看门狗开火，约 70 秒）：交给 systemd
   `Restart=always` 3 秒拉起来。一次可预期的重启，远好过无限期挂着当僵尸。
   这里故意不走 `shutdown()` —— 它要先做 WAL 检查点，而那把锁正是被卡住的东西。

新机器（42.192.46.200，Debian 13 / Node 20.19.2 / 2 核 2G / 无 swap）改完之后的实测：

| 场景 | 结果 |
|---|---|
| 4 会话 × 3 轮（写+读） | 36 个请求 1 秒，0 失败 |
| 8 会话 × 3 轮 | 72 个请求 1 秒，入库 p50 177ms / p95 218ms，0 失败 |
| 16 会话 × 3 轮 | 144 个请求 2 秒，入库 p50 374ms / p95 460ms，0 失败 |
| **32 会话 × 3 轮** | **288 个请求 5 秒，0 失败**，入库 p50 824ms / p95 886ms，大屏 p50 53ms |
| 稳态 8 会话 × 15 轮 | 360 个请求 4 秒（89 req/s），0 失败，入库 p50 160ms |
| 维护任务开删 6000 条过期会话 | **删干净了**，期间压测照常 0 失败，服务没重启过（`NRestarts=0`） |
| 最终对账 | `ok=true`，差异 0 条；全程 5xx 总数 0，看门狗一次没开火 |

对照修复前同一台机器：4 会话 45% 报 500、中位 5.2 秒；24 会话 118/120 报 500、大屏中位 15 秒。

一句要说清的：**看门狗 + 主动退出这条自愈路径这次没有被真实触发过**（因为卡死本身没再出现），
所以它是"按设计写好、但未经现场验证"的保险。真要验证它，得能人为造出引擎层卡死，我目前造不出来。

### 压测数据生成器改成可按规模缩放

原来 `make-loadtest.mjs` 里的机器数、型号数、库位数、单据数、流水数、审计数是六个就地写死的数字
（10000 / 200 / 60 / 2000+9000 / 30000 / 40000），想造一份小一点的库只能改代码。
现在一个环境变量管全部，比例按一万台时锁死：

```bash
WMS_LT_MACHINES=1000 node scripts/make-loadtest.mjs   # 默认 10000，下限 50
```

**为什么按比例缩而不是只缩机器数**：只改机器数会让"每库位多少台""待还清单有多少条"这些界面观
失真——一万台配 60 个库位是每库位 150 台，一千台还配 60 个库位就变成每库位 16 台，
拿这份库去看界面，看到的根本不是同一个仓库。

这条改动是为云服务器上那份演示库做的（42.192.46.200，1000 台：800 在库 / 50 借出 / 40 维修 / 100 已售 / 10 报废，
20 型号 / 12 库位 / 20 客户 / 1200 入库单 / 900 出库单 / 3000 流水 / 4000 审计）。
最小档（`WMS_LT_MACHINES=1` 被夹到 50）本机验过：`200 条审计 / 149 条流水`，
末尾自检 `余额 == 在库序列号数` 仍然通过 —— 取整到 0、空数组这些是参数化最容易漏的地方，
而它们坏掉的症状是生成器自己不报错、生成的库对账不平。

### 修生成器写流水的 `bizType`：写了枚举里不存在的值

灌完 10000 台去「单据中心」查一台机器的履历，时间轴上两行赫然是
`未登记的流水类型 PURCHASE` / `未登记的流水类型 LOAN` —— 不是界面缺中文名，
是生成器写的是**流水枚举里根本没有的值**。合法值是带方向的
`PURCHASE_IN` / `LOAN_OUT` / `SALE_OUT` / `REPAIR_OUT` / `SCRAP_OUT` / `RETURN_IN_LOAN`
（见 `src/shared/constants.ts` 的 `INBOUND_BIZ_TYPE` / `OUTBOUND_BIZ_TYPE`）。

**为什么没被任何一道闸拦住**：`bizType` 在 SQLite 里是裸文本列，没有 CHECK，
`createMany` 照单全收；而 `BIZ_TYPE_LABELS` 的类型是 `Record<BizTypeValue, string>`，
只有**代码里**新增类型没配中文名才会编译报错——从数据侧写进一个野值，编译器和数据库都不吭声。
界面那句 `?? 未登记的流水类型 ${l.bizType}` 是唯一的诚实出口（比静默显示空白好）。

改的是生成器，不是界面：演示数据必须用真枚举值，否则拿这份库去验履历，
看到的永远是生成器自己的拼写错误。

### 修「下载备份」点下去毫无反应

「系统设置 → 备份文件 → 下载」点一下像没反应，过十几秒文件才突然冒出来。
服务端本身没问题：32MB 那份在机器上走回环 0.15 秒就发完了。慢的是**没有任何反馈**这一段，
两处代码叠出来的：

1. **响应不报长度** —— `reply.send(fs.createReadStream(full))` 默认走 chunked，
   没有 `Content-Length`，浏览器算不出进度。现在用 `fs.statSync(full).size` 显式设上。
2. **前端整份吸进内存才触发下载** —— `downloadFile()` 走 `fetch → await res.blob()`，
   blob 要等全部字节到齐才返回，而按钮又没有 `loading`，于是从点击到文件落地之间
   界面一个字都不变。现在下载按钮按文件名挂 `loading`，点下去立刻转圈。

顺带修一处隐患：`URL.revokeObjectURL(objectUrl)` 原来在 `a.click()` 之后**同步**执行。
`click()` 只是"发起"下载，Safari 上对象 URL 立刻失效会把整个下载取消掉；改成延后 10 秒回收。

验证只读响应头、不读正文（服务器按流量计费，32MB 那份没必要过两遍）：
三份备份的 `Content-Length` 与磁盘大小逐一对上（32256000 / 3620864 / 450560）。

### 修「上传备份文件恢复」报 Failed to fetch

上传一份 32MB 的备份去恢复，界面报 `Failed to fetch`，数据也没恢复。
`logs/server.log` 里留了铁证：

```
FST_ERR_CTP_BODY_TOO_LARGE  statusCode 413   →  res 500  "未捕获的请求错误"
```

三层限制叠在一起，最里面那层本来是要给用户诚实提示的，却被外层抢先：

1. 全局 `bodyLimit: 20MB`；
2. `restore.ts` 的 `MAX_UPLOAD_BYTES = 18MB`，本该回「超过 18MB 请改用备份列表恢复」；
3. base64 每 3 字节膨胀成 4 字节 —— 18MB 编码完是 24MB。

于是原始文件**只要超过 15MB** 就在框架层挨 413，那句诚实提示永远轮不到说话；
而 413 没有映射分支，`err.statusCode === 400` 那道判断放过它、Prisma 分支也不认，
一路落到兜底的 500。浏览器还在传 43MB 的 body，服务端已经回 500 掐线，
`fetch` 读不到响应就抛 `Failed to fetch` —— 用户看到的永远是这句没头没尾的话。

改三处：

- 恢复路由自带 `bodyLimit = 18MB×4/3 + 4MB`（新增导出 `UPLOAD_BODY_LIMIT`，和
  `MAX_UPLOAD_BYTES` 放同一个文件里，防止两边各自改数字再次错位）。边距留 4MB 而不是 128KB：
  否则 18.1MB 的文件 base64 后刚好又顶到上限，那句提示还是说不出来。
- `FST_ERR_CTP_BODY_TOO_LARGE` 明确回 **413 `BODY_TOO_LARGE`**，不再冒充 500。
- 那句 18MB 提示改成可操作的：报出实际大小、说明原因、并给出「放进 backups 目录改用
  『从备份文件选择』」这条路（那条路没有体积限制）。

实测（另起 8099 端口的临时实例 + 临时库，不动正在跑的开发实例）：

| 上传原始体积 | 改之前 | 改之后 |
|---|---|---|
| 19MB | 500 / Failed to fetch | 400 报出「19MB 超过 18MB」并给出改走备份目录的办法 |
| 21MB、40MB | 500 / Failed to fetch | 413 `BODY_TOO_LARGE` |
| 小坏文件 | 400 | 400 文件头不对（不变） |
| 备份目录里的 32MB | — | 200 恢复成功，并先留安全备份 |

顺带记一笔：备份文件名必须匹配 `wms-\d{8}-\d{6}\.db`，不符合的会被 `listBackups()`
静默过滤掉 —— 我第一次试恢复时随手起名 `probe-cloud-32m.db`，回的是「不在列表里」，
这个报错是对的，但值得知道有这道过滤。

### 上传备份改成裸字节流式（不再走 JSON + base64）

上一条把 413 映射对了，但那只是让它**说得清**。真正的问题是上传这条路本身：
base64 走 JSON，服务端要一次性把整份文件的编码结果读进内存、`JSON.parse` 再复制一份、
解码出原始 Buffer —— 32MB 的库峰值能到 ~60MB，上限还得跟着 `bodyLimit` 一起膨胀，
两层数字谁改一下就会再次错位。所以拆成两步：

- 新端点 `POST /system/backups/upload`：body 就是文件本体（`application/octet-stream`），
  原始文件名走 `X-File-Name`（前端 `encodeURIComponent`），流式写进
  `data/restore-upload-<ts>-<rand>.db`，返回 `uploadId`。
- `POST /system/backups/restore` 的 `uploadedName`/`uploadedBase64` 换成 `uploadId`。

口令留在第二次的小 JSON 请求里，这是拆两步的原因：它不能放 URL（访问日志整条记下来），
也不适合放 header（header 是字节串，中文口令得自己编解码）。

三个实现上的坑，都是这次现场撞出来或差点撞上的：

1. **解析器不传 `parseAs`**。Fastify 的 `parseAs` 只认 `string`/`buffer`；不传才会把原始
   stream 直接交给解析函数，同时跳过 `rawBody` 里的 `bodyLimit` 检查。内存因此与体积无关，
   代价是上限必须自己管。
2. **角色与扩展名闸必须放 `preParsing`，不是 `preHandler`**。`preHandler` 跑在 body 解析之后，
   而解析就是"边收边写盘"——把 ADMIN 判断放 `preHandler`，主管（有 `setting:write` 但没有恢复权）
   照样能把文件写进 `data/`，只是最后恢复不了。等于给低权限账号开了往服务器落文件的口子。
   会话解析本来在 `requirePermission` 里，所以 `preParsing` 里显式走一遍同一个 `requireLogin`，
   不自己复制一套判断（过期、停用、清 session 那些细节都在里面）。
3. **超限要先按 `Content-Length` 拒掉**，不能只靠边收边数再断流。客户端还在往上写的时候掐线，
   浏览器读不到响应，用户看到的又是一句 `Failed to fetch` —— 那正是这次要修的症状本身。
   分块计数只作为没有 `Content-Length`（分块传输）时的兜底。新增 `payloadTooLarge()`（413）。

上限现在是**磁盘**概念：`MAX_UPLOAD_BYTES` 默认 200MB，可用 `WMS_MAX_UPLOAD_BYTES` 压小
（自检要验"超限被拒"，总不能真写 200MB 进磁盘）。原始文件名记在 `<uploadId>.meta.json` 里，
恢复与审计用的是服务端自己记下的名字，不回传调用方；超过 30 分钟没人取的临时文件
在下次上传时清掉（只认 `restore-upload-*` 前缀，绝不碰 `restore-candidate-*` 和正式库）。

实测（8099 临时实例 + 临时库，不动开发实例）：

| 用例 | 结果 |
|---|---|
| 上传真的 32MB 备份 | 200，0.3s；服务端 RSS 上传前 99MB、期间峰值仍是 99MB（**内存与体积无关，这是改流式的唯一理由，现在有数字了**） |
| 用它恢复 | 200，临时库字节数变成 32,256,000 与上传完全一致；`-wal`/`-shm` 清掉；临时文件与 meta 都已删除；先留了安全备份 |
| 中文文件名「云上备份.db」 | header 编解码正确，审计与 `source` 里显示的是服务端记下的原名 |
| 主管上传 | 403，且**没有落盘** |
| 非 `.db` / 没带 `X-File-Name` | 400，落盘之前就被拒 |
| `uploadId` 给 `../../data/wms.db` | 400（形状校验，不接受调用方拼路径） |
| 形状对但文件不在 | 404 并说清"请重新上传" |
| 假 `.db` 内容上传后恢复 | 400 文件头不对；拦下后临时文件已清掉，同一个 `uploadId` 再用是 404 |
| 超限 21MB（上限压到 4MB） | 413 带 MB 数，不是 `Failed to fetch` |

`npm run test:api` 295 项全过（新增 7 项，都带断言而不是只跑一遍）。

### 修上传临时文件会永久堆积（上一条自己引入的）

问了一句"上传的文件会不会越堆越多"，查下来答案是会，而且比预期更糟：

| 情形 | 当时 |
|---|---|
| 上传 → 恢复成功 / 校验没过 / 安全备份撞同一秒 | 立刻删 ✓ |
| 流被中断、超限中断 | 解析器当场删 ✓ |
| **上传完没点恢复** | 只等**下一次上传**才顺手清；不再上传就永远留着，重启也不管 |
| **安全备份以非「同一秒」的原因失败**（磁盘满、目录不可写） | **每次都留下一个孤儿文件** |

最后那条是上一条改动引入的。旧版上传是 base64 在内存里解码，失败时**根本没有落盘文件**，
所以 `if (!/同一秒/.test(...)) throw err` 那行不脏；改成流式落盘之后，同一个 `throw`
就开始漏了 —— 我照着旧形状抄了一遍清理，没意识到失败路径多了一条。

两处改法都不是"再补一次清理调用"：

1. **清理收成一条出口**。`prepareRestore` 现在把校验、安全备份、staging 复制整个包进一个
   `try`，`catch` 里统一 `dropStaged(source)`；原来那两处分支内各清一次删掉了。
   枚举式清理就是"漏一条分支就永久留一个文件"的形状，而这次真的漏了。
2. **清扫挂进定时维护**。`runMaintenance` 加了第 6 步 `sweepUploads()`（启动 60 秒后 + 每 24 小时），
   不再只靠"下一次上传"。

顺带把启动日志那句过时描述改对了：它只列了"会话清理 / WAL 检查点 / 自动对账"三项，
实际维护早就有六项。

验证（`test:api` 302 项，新增 7 项）：

- 单元级：造一个过期上传文件 + 它的 `.meta.json` + 一个新文件 + 一个 `restore-candidate-*`，
  跑 `sweepUploads()` → 只删过期那一个（连 meta 一起），新的和换库副本都不碰。
- 扫描级：`maintenance.ts` 必须真的调用 `sweepUploads()`；`prepareRestore` 函数体内
  `dropStaged` 只允许一处，且必须排在最后一次 `createBackup` 之后（即末尾统一 `catch` 里），
  否则就是"分支里各清一次"的老形状。
- **实跑**：在 `data/` 造一个 2 小时前的上传残留，起一个临时实例等 78 秒，日志出现
  `[maintenance] 清理没人取的上传临时文件 1 个（startup）`，文件与 meta 都消失，
  同时新建的那个没被误删。

那条非「同一秒」的 `createBackup` 失败本身没法在自检里造出来 —— 要触发它得让备份目录不可写，
而 `BACKUP_DIR` 写死在仓库 `backups/`，测试里不敢动它。所以那条路径靠的是**结构保证**
（统一出口），不是测试覆盖。想让它也可测，需要给 `BACKUP_DIR` 加一个环境变量覆盖，
那顺带还能解决另一个老毛病：临时实例的自检现在都往仓库 `backups/` 里写真实备份文件。

另外记一笔同样写死的地方：上传/换库的 staging 目录是 `ROOT_DIR/data`，**不跟 `WMS_DB_FILE` 走**，
所以临时实例的临时文件落在仓库 `data/` 里。这次实跑就是靠这个才找对了目录。

### 备份目录改成可覆盖 `WMS_BACKUP_DIR`（顺手解决两件老事）

上一条留了一句"想让它可测需要给 `BACKUP_DIR` 加环境变量覆盖"，这次做了。加完发现它同时
解决了两件一直存在、但没人当回事的事：

1. **自检每跑一次就往仓库 `backups/` 堆几份真实备份文件**。临时实例的 `BACKUP_DIR` 写死在
   仓库里，自动备份、恢复用的安全备份都落在那儿 —— 删掉怕被当成"用户自己备份的"，
   留着就是几十份没人要的库。现在 `lib/instance.mjs` 默认把它指进临时目录，
   实测跑一遍接口回归 `backups/` 从 29 份变 29 份（以前会涨）。
2. **"安全备份非「同一秒」失败"这条路径终于能真测了**。上一条它只能靠结构保证，
   因为要触发就得让备份目录不可写，而测试里不敢动仓库 `backups/`。现在起一个
   `backupDir` 指到普通文件底下的副实例，`mkdirSync` 必然 `ENOTDIR`，就是那条路径。

顺带修一个说谎的文档：`安装说明.txt` 早就写着"想让自动备份目录挂到别的盘：改 backups/
**或用 .env 指定**"，而那时根本没有这个变量 —— 照着做的人会在 `.env` 里写什么都没用。
现在这行话才成立，并且写成了具体变量名。

实现口径：

- `services/backup.ts` 与 `scripts/backup.mjs` **同口径**解析 `WMS_BACKUP_DIR`。两边不一致的话
  CLI 备到 A 盘、服务端备到 B 盘，出事那天在备份列表里找不到对方那份 —— 这跟当年
  `WMS_DB_FILE` 在 `backup.mjs` 里被忽略是同一类错误，那次备过一份空库。
- 值解析成绝对路径；如果指到项目根或它的父目录，忽略并警告（那等于让备份轮转去删项目目录）。
- 网页「系统设置 → 备份目录」显示的是实际生效的那个（`GET /system/backups` 本来就回 `dir`）；
  **Windows 托盘的「打开备份目录」始终打开默认 `backups\\`**，这是已知不一致，写进了 README
  和安装说明，没有偷偷改托盘（托盘是独立编译的 exe）。

一并修的提示语：`createBackup` 失败以前只有"同一秒撞了两次"那一种有可读消息，
其余（磁盘满、备份目录不可写、快照自检没过）都是裸 `throw`，一路落到兜底
500「服务器内部错误」—— 用户完全看不出这跟备份目录有关系。现在所有失败收成同一句
`无法为当前数据库生成安全备份：… 恢复未执行`（400）。

验证（`test:api` 307 项，新增 5）：

- 备份目录不可写的副实例**照样能起来**（自动备份调度器自己 catch，不该拖垮启动）；
- 真 SQLite 能上传成功、临时文件确实落盘（否则"没留孤儿"这条断言是空的）；
- 恢复返回 400 且消息里有「安全备份」「恢复未执行」，不是兜底 500；
- 这条路径同样不留孤儿上传文件（连 `.meta.json` 一起没了）；
- 跑完整回归后仓库 `backups/` 份数不变。

一个踩过的坑记在这里：副实例默认 `adoptEnv: true`，会把父进程的 `WMS_DB_FILE`/`DATABASE_URL`
改成**它的**库；副实例一 stop 那个文件就没了，e2e 结尾的清理段于是砍在空气上报
`Error code 14: Unable to open the database file`。借来的副实例必须 `adoptEnv: false`。

---

## v0.1.1（2026-11-26）—— 设计评审修复版

针对一次完整的设计评审（库存引擎、鉴权、入口、schema 全量走查）逐项修复。
核心主题：**两套库存口径（流水/余额 vs 单件状态）从此互验，且所有分裂路径被堵死。**

### 正确性

- **入库补齐 SN 归属校验**：退货/归还时机器必须挂在明细行同一个商品下（出库早有这道守卫，入库没有 ——
  错位会把余额记在 A 机型、机器留在 B 机型，且原对账查不出来）
- **归还类入库状态机按类型细分**：借出归还只收借出的、退货入库只收已售的、维修返库只收维修中的；
  混用单据会造成单据类型/流水 bizType/审计三者错位
- **撤销改以流水为准**：原来按 `SerialItem.inboundOrderNo/outboundOrderNo` 反查"本单动了哪些机器"，
  字段被后续单据覆盖后会**漏掉**那台机器 —— 作废单流水净额不再为零（不变量 C 的洞）。现在统一查本单流水
- **撤销通用依赖防线**：任何单据撤销前，检查机器在本单之后是否还挂过其他**有效**单据；
  从此归还/退货类入库单也支持直接撤销（旧版只能拒绝并让人"开反向出库单"），
  撤销时回放流水，精确恢复归还前的状态（借出/已售/维修 + 原出库单号 + 原仓库库位）
- **撤销采购入库不再物理删除序列号档案**：改为「作废（VOIDED）」——SN 仍占用保证全局唯一，
  流水引用不断链，`/serial/:sn` 生命周期完整；同一台机器之后可重新采购建档"复活"
- **调拨转入流水补记 `occurredAt`**：补录历史调拨时，一出一进两腿从此在同一时间点
- **型号不再裂号**：「型号+CPU+显卡+内存+硬盘」组合键（specKey）加唯一约束 + 原子 upsert，
  并发粘贴/并发导入同一配置只产生一个型号；手工建档/改档同样查重；
  老库用 `npm run db:backfill-spec` 回填并自动合并历史裂号商品（引用改挂最早那条、余额相加）

### 完整性校验升级

- 对账新增**不变量 G「账实相符」**：`/api/stock/verify`（含每日例行体检）比对
  余额表 == 在库序列号计数（按商品×仓库）——上面堵住的分裂路径，从此一旦出现会被立刻报告
- 模糊测试新增 **G（账实相符，直查数据库独立重算）** 与 **H（并发粘贴同一配置只有一个型号）** 两条不变量；
  归还单撤销纳入随机操作序列

### 安全

- **本机守卫不再可被 X-Forwarded-For 绕过**：服务前面没有反向代理，`trustProxy` 关闭；
  `/shutdown`、`backups/run-local`、`autostart` 改从 TCP socket 取真实来源地址
- 声明了 `Content-Type: application/json` 却解析失败的请求体，直接报 400「请求体不是合法 JSON」，
  不再静默吞成空对象（客户端 bug 会伪装成"请选择仓库"，最难排查）

### 健壮性 / 体验

- 粘贴入库的「建单 + 确认」收进同一个事务：失败整体回滚，不再依赖事后补救
- `/api/options` 商品上限 3000 → 5000，超出返回 `productsTruncated` 标记，不再静默截断
- 明细行报错的行号定位修复（`indexOf` 遇重复行对象会错位）

### 大屏

- **库存大屏新增「近 7 日出入库」折线图**：入库/出库按自然日汇总净额，随大屏 30 秒轮询一起刷新；
  数据并入 `/api/stock/screen` 返回的 `trend`（不额外发请求）。拆成**入库、出库两张卡**，
  各自一条线；卡片头复用侧栏「收货入库 / 发货出库」的 `Import/Export` 图标，右上角给 7 日合计，
  底部给「日均 · 峰值」，悬停换成当天的台数与单数。两张卡**共用同一 y 轴上限**，
  否则出库会被自己的峰值拉满、看着和入库一样多
- 折线图为**手写内联 SVG，零新增依赖**：项目没有图表库，为它引入 `@ant-design/plots` 实测要把
  前端 gzip 从 499 KB 推到 939 KB（LAN 与手机都要加载），试过之后已退回本方案并卸载依赖。
  坐标轴刻度、悬停高亮、净额标签与「0 不标数」都在页面内实现，取色仍走 `CHART_COLORS`
- **「库位分布」与「在库机型 TOP」固定等高（452），内容超出走卡内滚动条**。
  原先两卡按内容自然高度排：8 个机型把右卡撑到 731，12 个库位只把左卡撑到 335，
  左列下方留下 396px 纯页面底色；而让卡片随数据量伸缩又会导致布局每次刷新都在变。
  固定高度把布局与数据量解耦，452 的取值让当前 12 个库位刚好不出滚动条、第 4 行起才滚
- **「最近出入库」保持通栏**，并新增**配置列**（`CPU · 显卡 · 内存/硬盘`）：
  `/api/stock/ledger` 的 product 投影补上 `cpu/gpu/ram/disk`；拼法与「在库机型 TOP」合并为
  共用的 `specLine()`，缺字段不会留空括号
- 库位块补第三行**库位名**（如「A区 1号架 1层」），数字字号 22 → 26：固定高度里应放信息而非空白
- **切日口径踩到的坑（已用回归守住）**：Prisma + SQLite 把 `DateTime` 存成**整数毫秒**而非文本日期，
  直接 `strftime('%Y-%m-%d', occurredAt, 'localtime')` 会让 SQLite 把这个整数当儒略日序号，
  静默算出 NULL / 2000-01-01 之类的垃圾值（接口不报错，只是每天都是 0）——
  必须先 `/1000` 再走 `'unixepoch'`，且日期参数要传整数毫秒：传 ISO 文本会因 SQLite 类型序
  （TEXT 恒大于 INTEGER）静默匹配 0 行。接口回归新增 4 项断言校验趋势的天数、连续性与净额

---

## v0.1.0（2026-11-25）—— 可靠性加固版

这一版**没有新增业务功能**，全部工作用于让系统达到正式仓库软件的严谨度。

### 数据完整性

- **完整性模糊测试**（`npm run test:integrity`）：随机执行数百次入库/出库/撤销/归还/移库，
  然后断言 6 条不变量在任何操作顺序下都成立：
  - A 对账通过（流水重算 == 余额表）
  - B 状态与单号一致（在库不挂出库单、在外必挂有效出库单）
  - C 作废单净效应为零（该单所有流水求和 == 0）
  - D 余额不为负
  - E 序列号全局唯一
  - F 并发双击确认：同一单并发确认三次，恰好一次成功
- **例行维护**（自动，无需干预）：会话清理、WAL 检查点、自动对账，结果在「系统设置 → 系统体检」可见。
  对账发现差异时**只报告不自动改账**（自动改账是危险操作）。

### 并发与事务

- 确认/撤销的状态守卫全部在数据库事务内完成（SQLite 单写者模型 + `busy_timeout=5000`）
- 修复历史记录日期筛选/排序：改用**业务日期**而非录入时间（批量导入时录入时间相同，旧逻辑会导致筛选失效、深分页串页）

### 故障恢复

- **优雅关闭**：`停止服务.bat` / 托盘「停止服务」现在会先请求服务落盘（WAL 检查点）再退出；
  Ctrl+C、系统关机信号同样走优雅关闭。数据不会停在"写一半"的状态
- **启动自检**：开机先验证数据库真的可写、磁盘还有空间，带已知状态启动而非首次写入时才报错

### 运维入口：全部收进托盘

- 托盘程序 `WMS-Tray.exe` 成为**唯一日常入口**：直接把服务作为自己的子进程拉起和管理，
  不再转手调用 `launch-hidden.mjs` / `stop-server.mjs` / `backup.mjs` 脚本
- 停止：先请服务优雅关闭（落盘），不退出再强杀亲儿子进程；实测停止后 `-wal` 归零
- 备份：改走服务端接口 `POST /api/system/backups/run-local`（仅本机可调、无需登录），
  复用运行中服务的数据库连接，不另开连接、不受并发写锁影响
- 日志：服务输出由托盘直接重定向到 `logs\server.log`
- 菜单项随服务状态自动启用/禁用（启动/停止/重启/备份）
- 绿色包内不再附带 `start.bat` / `start-hidden.vbs` / `停止服务.bat`
- 托盘图标改为**手绘仓库图标**（GDI+ 现画：斜顶库房 + 卷帘门 + 货箱，不依赖外部 .ico）
- 托盘状态行显示**局域网地址**（如 `运行中 http://192.168.110.74`）而非 localhost；
  「打开系统」也直接开局域网地址。多网卡时按"真实网卡 > 有网关 > 网段常见度"择优，
  自动避开 VirtualBox/VMware/Hyper-V 等虚拟网卡，选错导致同事连不上的问题解决
- 选中的地址写入 `data/tray-url.txt`（已 gitignore），方便核对"同事该输哪个地址"

### 职责边界：开机自启从网页端移除

开机自启改的是**服务器本机**的 Windows 启动文件夹，属本机运维。网页是局域网任意机器可访问的，
把开关放上去 = 在工位顺手一勾就误改了服务器、还看不到效果。职责分清：网页管业务数据，OS 级操作归托盘。

- 网页「系统设置」开机自启改为**只读状态展示**（当前开启/未开启 + 去托盘操作的指引），去掉可点的开关
- 后端 `POST /api/system/autostart` 加**仅本机回环**限制（与优雅关闭端点一致），远程调用返回 403
- 开关的唯一入口 = **服务器右下角托盘图标**右键菜单（本机操作，语义无歧义）

### 前端体验（对齐成熟 WMS）

- **全局错误边界**：任何组件渲染抛错只影响当前页，给出重试/刷新出口，不再整页白屏
- **统一页面头部**：8 个页面的标题区收敛为同一 `PageHeader` 组件（标题 + 说明 + 右侧操作）
- **连续作业焦点管理**：入库、盘点提交后焦点自动回到扫码/粘贴框，可连续操作不用鼠标点回
- **系统体检卡**：账目一致性、上次体检、会话清理、WAL、运行时长一目了然

### 工程

- **一键回归**：`npm run check` = 类型检查 + 解析器测试 + 完整性模糊测试 + 接口回归
- 接口回归增至 132 项

---

## v0.0.3（2026-11-25）

- 绿色版打包（内置 Node 运行时，零安装）
- 历史记录/机型统计导出 Excel（真正的 .xlsx）
- 在库机型统计页（按配置细分 + 进度条）
- 修复：入库备注未写入机器记录；`16+512+1T` 第三段被丢弃

## v0.0.2（2026-11-25）

- 托盘程序改为原生 exe（窗口子系统，杜绝黑框闪烁）
- 单进程无窗口启动（消除 tsx 子进程弹窗）

## v0.0.1（2026-11-24）

- 首个可部署版本：库存大屏、入库、出库、库位查询、待还清单、库位管理、盘点、历史记录、账号管理、系统设置
