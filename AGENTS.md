# 项目协作规定 —— 笔记本电脑仓库管理系统（WMS）

这个文件是**给人和 AI 助手共同读的**。动这个仓库的代码之前先读完它。

## 一、硬性规定：文档与代码同一次提交

**改了接口层就必须同时改文档，否则这次提交不算完成。**

具体到每次 `git commit` + `git push` 之前：

| 你改了什么 | 必须同步更新 |
|---|---|
| `src/server/routes/**`、`src/shared/**`（新增/改名/删端点、改参数、改返回字段、改权限） | `docs/接口清单.md` 对应条目 |
| 模块结构、库存引擎口径、数据模型、状态机、权限表、部署方式 | `docs/架构.md` |
| 用户可见的功能、界面、操作步骤、运维方式 | `README.md` |
| 任何有行为意义的改动 | `CHANGELOG.md` 对应版本条目 |

这条规定**有机械校验**，不靠自觉：

```bash
npm run test:docs      # 已并入 npm run check
```

它检查两件事：

1. **覆盖率** —— 代码里注册的每个端点都必须在 `docs/接口清单.md` 里出现；文档里也不能残留代码中已删除的端点。历史事故：`/stock/loans` 早已改名 `/loans` 而文档没跟着改，托盘依赖的 `/system/shutdown`、`/system/backups/run-local`、`/system/health-report` 三个端点从来没进过文档。
2. **同步性** —— 相对基线（默认 `origin/main`）改动落在 `src/server/**` 或 `src/shared/**` 却没有任何 `docs/**` 或 `README.md` 一起变，直接失败。

### 特例：循环里动态注册的端点

静态扫描看不到 `for (const p of [...]) app.get(p, ...)` 这种写法，所以要在旁边的注释里声明：

```ts
/**
 * docs-endpoints: GET /api/stock/model-stats/export.xlsx, GET /api/stock/model-stats/export
 */
```

改路径时这行必须一起改，否则自检会报"文档有、代码无"。目前只有 `src/server/routes/stock.ts` 的机型统计导出用到。

## 二、改代码必须守住的五条底线

见 [README.md 第十二节](README.md)。摘要，完整表述以那里为准：

1. 序列号 = 单件实物，出库必须落到具体 SN，不能只减数量。
2. 流水（`StockLedger`）是唯一真相，只追加不修改；`StockBalance` 只是缓存；余额必须与在库 SN 数对得上。
3. 只有 `CONFIRMED` 才动库存；作废是反向冲销，不物理删除已发生的单据。
4. 撤销采购入库不删 SN 档案，转 `VOIDED`；归还/退货类单据同样可撤销。
5. 一台机器只有一个归属；同一「型号+CPU+显卡+内存+硬盘」只允许一个型号（`specKey` 唯一约束）。

## 三、前端改动的约束

[DESIGN.md](DESIGN.md) 是前端唯一约定出处，其中列了「只 import、禁止修改」的基建文件清单和 antd v6 的 API 改名对照表。要点：

- 反馈只用 `App.useApp()` 拿到的 `message`/`modal`，**不要** import antd 静态方法（v6 不吃全局 context）。
- 页面内不写魔法色值，走 `theme.useToken()` 或从 `../theme` 引 `BRAND`/`CHART_COLORS`。
- 动过库存的写操作成功后调 `refreshStockViews(queryClient)`（[web/src/refresh.ts](web/src/refresh.ts)）——不要在页面里各写各的 `invalidateQueries`，漏掉一条不会报错，只会让人以为数据丢了。
- 认机的表格必须有「配置」列，拼法只用 `src/shared/spec.ts` 的 `specLine()`。

## 四、自检命令

```bash
npm run check          # 类型检查 + 解析 41 项 + 完整性模糊测试 + 接口回归 162 项 + 文档漂移
npm run test:mobile    # 390×844 逐页查横向溢出（覆盖全部 14 页）
npm run test:ui        # 桌面端全流程 + 截图
```

两个必须知道的坑：

- **`test:api`（以及 `check` 里的接口回归）要连一个已经在跑的服务**，默认 `http://127.0.0.1/api`，且依赖库里有在库演示数据（`npm run db:seed:demo`）。服务没起就 `ECONNREFUSED`；缺演示数据会有 14 项假失败。想隔离跑就仿 `scripts/integrity-fuzz.mjs`：用 `WMS_DB_FILE`（**不是** `DATABASE_URL`，服务侧 `env.ts` 会覆盖它）起独立实例 + 独立端口。
- **别把自检管道进 `tail`/`head`**：`npm run check | tail -80` 的退出码是 `tail` 的，失败会看起来像成功。要么直接跑，要么先重定向到文件再取 `$?`。

自检脚本的清理段统一走 `scripts/lib/db-url.mjs`：跑临时实例时必须让它跟着 `WMS_DB_FILE` 走，否则前面测得再干净，最后几刀 `deleteMany` 仍砍在默认库上。

## 五、发布与版本

- 版本号只在 `package.json` 的 `version` 写一次；服务端运行时读它，前端通过 `/api/health` 拿。**不要在第二处写死版本号。**
- 发版：改 `version` → `npm run release`（`--green` 出绿色版）→ 提交并打 tag → 把包传到 Gitee 发行版。
- **打 tag 和发版是单独的决定**，不要和日常代码提交混在一起做。

## 六、不要提交的东西

`data/`（数据库，含真实业务数据）、`backups/`、`logs/`、`.artifacts/`（自检截图与临时库）、`.env`、`dist/`、`node_modules/`、`release/` 都已在 `.gitignore` 里。

`docs/images/*.png` 是界面截图，提交前确认里面没有真实 SN 或客户名。
