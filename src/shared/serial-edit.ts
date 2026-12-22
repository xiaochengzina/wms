/**
 * 「修改这台机器」这个入口的字段口径（唯一出处）。
 *
 * 从 `constants.ts` 搬出来：那个文件已经堆到 400 行软上限，而这一块是一个完整的小话题
 * —— 可改字段、它们的中文名、哪些参与组合键。搬动不改语义，三处引用（服务层、单元测试、
 * 界面）都从这里取，别在第二处重列一遍名单。
 */

// 「单据中心 → 修改这台机器」那张表单能改哪些项，只有这一份出处：后端的 zod 白名单、
// 前端的表单与履历文案、接口回归的断言都从它派生。不各抄一遍的理由很具体 ——
// 漏一项的表现是"界面有这一格、后端静默丢掉，用户点了保存以为改好了"
// （`/inbound/quick` 的 `inboundAt` 就是这个形状，被入参契约自检抓过一次）。
//
// 三类字段的意义不一样，`kind` 就是这个区别本身：
// - `kind: 'spec'` 住在**型号档案**上、且参与 specKey。改它 = 把这台机器**换绑到另一个配置**
//   （目标不存在就补建档案，见 `services/stock/respec.ts`）—— 同型号其它机器一台都不受影响。
// - `kind: 'serial'` 是这台机器自己的属性，直接改本行。
// - `kind: 'profile'` 也住在型号档案上，但**不进 specKey**：改它要么得修订那份档案
//   （会影响同型号 N 台，那是 `product:write` 的活，而本系统没有型号档案页，只能在 API / 对接里改），
//   所以这个入口**明确拒收**这几项，界面把它们显示成只读并写明「这里没有入口」——
//   比"表单里有这一格、后端静默丢掉"诚实得多（`/inbound/quick` 的 `inboundAt` 就是那个形状）。
//
// **为什么"型号名"是 spec 类、而 `model` 那一列是 profile 类** —— 这一条是真机测出来的：
// 第一版正好写反，于是"换绑"永远命中不到已有档案，一路新建**空型号名的重复档案**
// （正是当初「型号裂号」那个雷的复发，只是换了个入口）。原因在两条历史路径算 specKey 的
// 第一槽用的都是**型号名**，不是 `Product.model` 列：`POST /products` 写的是
// `specKeyOf({ model: body.name, ... })`，而 `findOrCreateProduct` 那个形参名叫 `model`
// 的东西会被写进 `name` 列（`Product.model` 至今没有写入口）。
//
// SN 不在这里（全局唯一 = 实物身份，改它等于把一台机器变成另一台）。
// 状态 / 仓库 / 库位也不在（各有自己的单据：出库与归还、调拨、库位移位），
// 一个入口只干一件事，否则同一次搬动会在履历里出现两遍、而且两边口径可能不一致。
export const SERIAL_EDIT_FIELDS = [
  { key: 'name', label: '型号名', kind: 'spec' },
  { key: 'cpu', label: 'CPU', kind: 'spec' },
  { key: 'gpu', label: '显卡', kind: 'spec' },
  { key: 'ram', label: '内存', kind: 'spec' },
  { key: 'disk', label: '硬盘', kind: 'spec' },
  { key: 'costCents', label: '入库成本', kind: 'serial' },
  { key: 'remark', label: '备注', kind: 'serial' },
  { key: 'model', label: '机型', kind: 'profile' },
  { key: 'brand', label: '品牌', kind: 'profile' },
  { key: 'screen', label: '屏幕', kind: 'profile' },
  { key: 'color', label: '颜色', kind: 'profile' },
] as const;

export type SerialEditFieldKey = (typeof SERIAL_EDIT_FIELDS)[number]['key'];
export type SerialEditFieldKind = (typeof SERIAL_EDIT_FIELDS)[number]['kind'];

/** 中文名（履历、提示、自检文案都从这儿取，别再抄一份） */
export const SERIAL_EDIT_LABELS = Object.fromEntries(
  SERIAL_EDIT_FIELDS.map((f) => [f.key, f.label]),
) as Record<SerialEditFieldKey, string>;

export const serialEditFieldKind = (k: SerialEditFieldKey): SerialEditFieldKind =>
  SERIAL_EDIT_FIELDS.find((f) => f.key === k)!.kind;

/**
 * 这个入口允许改、且**参与 specKey** 的字段（档案上的列名）。
 * 必须和 `SERIAL_EDIT_FIELDS` 里 `kind:'spec'` 那几项完全一致 —— 不一致就会出现
 * "表单让改、后端改了个不进组合键的东西"的静默无效；这条由单元测试钉住。
 *
 * ⚠ 传给 `specKeyOf` 时，第一槽要放 **`name` 的值**（那个函数的形参名叫 `model`，
 * 但两条历史路径喂给它的都是型号名，见上面 SERIAL_EDIT_FIELDS 那段）。
 * 拿 `Product.model` 列去填是这一版真犯过的错：命中不到任何已有档案，只会长出空型号名的重复档案。
 */
export const SERIAL_SPEC_FIELDS = ['name', 'cpu', 'gpu', 'ram', 'disk'] as const;

/**
 * 换绑带出来的那两条流水的 `bizType`。**界面上它们折进「修改档案」那一条**，
 * 不在履历时间线上各占一格（一次改动出现三遍，读的人不知道信哪条）。
 *
 * 为什么要点名成一份清单：这个"折叠口径"有两个消费者（`pages/machine/MachineTimeline.tsx`
 * 与走查那条"界面条数不得少于接口条数"的流程判据），各抄一份的话，将来加第三种腿
 * （比如换绑同时改仓库）就会一边折、一边不折 —— 表现是走查报"界面少画了一条"，
 * 而界面是对的。这条由单元测试钉住"与 `BIZ_TYPE_LABELS` 里 RESPEC_ 开头的那几个一致"。
 */
export const RESPEC_LEG_BIZ_TYPES = ['RESPEC_IN', 'RESPEC_OUT'] as const;

/**
 * 「库内操作 - 修改档案」这一行在**出入库记录**里的身份（那一页的四个列各取一段）。
 *
 * 为什么收在这里而不是各写各的：服务端造行、界面渲染、导出表头、走查流程四处都要认这个名字。
 * 抄成两份的后果这个仓库已经吃过多次（状态标签、按钮文案、上限数字）。
 * 拆成"状态 = 库内操作 + 类型 = 修改档案"两列是因为列宽：84px 装不下整句，
 * 而这两列在读的人眼里连起来就是他要的那句「库内操作 - 修改档案」。
 */
export const SERIAL_EDIT_HISTORY = {
  /** 那一行的行键前缀（`SE:批次:SN`）—— 与单据行 `单据id#SN` 的形状区分开 */
  rowPrefix: 'SE',
  direction: 'EDIT',
  directionLabel: '库内',
  status: 'INTERNAL',
  statusLabel: '库内操作',
  type: 'SERIAL_EDIT',
  typeLabel: '修改档案',
} as const;
