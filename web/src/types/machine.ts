/** 单据中心：一台机器的完整履历，以及「修改这台机器」的响应。 */

import type { Product } from './master';
import type { SerialItem } from './stock';

/**
 * GET /stock/serial/:sn —— 一台机器的完整履历（「单据中心」的数据源）。
 *
 * `timeline` 来自流水（唯一真相），`moves` 来自 LocationMove 业务表：
 * 库位移动不是库存变动，所以它**不在流水里**，两块必须都展示才叫"经历了什么"。
 */
export interface MachineRecord extends SerialItem {
  /**
   * 这台机器的型号投影：`/stock/serial/:sn` 只 select 认机要展示的 9 列，
   * 比 `/stock/serials` 与 `/stock/resolve` 少两个价格字段。
   * 这里显式收窄，而不是让它继承 SerialItem 那份"可能有价格"的形状。
   */
  product?: Pick<Product, 'id' | 'sku' | 'name' | 'brand' | 'model' | 'cpu' | 'gpu' | 'ram' | 'disk'>;
  handler?: string | null;
  timeline: {
    id: string;
    at: string;
    /**
     * 这一笔记进流水的真实时刻。撤销腿的 `at` 沿用被冲那一笔（作废单在任何口径净额才为零），
     * 只看 `at` 分不出谁先发生 —— 时间线必须靠这个字段排序、也才说得清为什么这么排。
     */
    recordedAt: string;
    direction: 'IN' | 'OUT';
    bizType: string;
    bizNo: string | null;
    warehouse: string;
    /** 这笔变动发生时的库位编码；当时没归位是 null */
    location?: string | null;
    locationName?: string | null;
    /** 有库位 ID 但库位已不存在 —— 和"当时没归位"是两件事，不能混着显示 */
    locationGone?: boolean;
    /** 这笔变动当时挂的型号：和现在不同就说明机器中途被改挂过，值得单独显示 */
    product?: string | null;
    productSku?: string | null;
    /** 这笔经手的客户/供应商（来自单据，不在流水上） */
    partner?: string | null;
    /** 供应商原始单号（采购入库） */
    refNo?: string | null;
    /** 借出类单据的应还日期 */
    dueDate?: string | null;
    operator: string;
    remark: string | null;
  }[];
  moves: { at: string; fromCode: string; toCode: string; operatorName: string; batch: string }[];
  /**
   * 档案变更史（`SerialEdit`），按提交批次折叠：一次同时改内存和硬盘，履历上算一条。
   *
   * 它**不在 `timeline` 里**：换绑确实有配对的两腿流水，但"从 32G 改成 16G"这句话只有
   * 这张表说得出（改前的值在流水里根本不存在），而且机器不在库时换绑压根不写流水。
   * `serialStatus` 就是那一批当时这台机器的状态 —— 它决定那批有没有配两腿流水。
   */
  edits: {
    batch: string;
    at: string;
    operator: string | null;
    reason: string | null;
    serialStatus: string | null;
    items: { field: string; label: string; from: string; to: string }[];
  }[];
  holder: { orderNo: string; type: string; typeLabel: string; partner: string | null; dueDate?: string | null } | null;
}

/**
 * POST /stock/serial/:sn/edit 与 …/edit/:batch/undo 的响应体。
 *
 * `batch = null` 表示"一个字段都没真的变"（服务端这时什么都不写，履历里也不会多一条"什么都没改的修改"）。
 * `target` 只在换了绑时有值，`created` 为真表示这次顺手新建了一份型号档案 —— 界面必须把这句说出来，
 * 这套系统出过两次型号裂号，"我挂到已有型号了"和"我又造了一个型号"是完全不同的结果。
 */
export interface SerialEditResult {
  batch: string | null;
  target: { sku: string; name: string; created: boolean } | null;
  changes: { field: string; label: string; from: string; to: string }[];
}

/** 退回某一批修改的结果：多带一个 `undone`（被退回的那一批的批次号） */
export interface SerialUndoResult extends SerialEditResult {
  undone: string;
}
