import { LIMITS } from '@shared/constants';

export interface LocFormValues {
  code: string;
  name: string;
  /** 界面上的选择：无限制 / 限容。落到服务端时 unlimited → capacity: null */
  capacityMode: 'unlimited' | 'limited';
  capacity?: number | null;
}

export interface WhFormValues {
  code: string;
  name: string;
  address?: string;
  manager?: string;
}

/** 新建 / 编辑库位弹窗的目标（新建时 id 为空） */
export interface LocEditing {
  warehouseId: string;
  id?: string;
  code?: string;
  name?: string;
  capacity?: number | null;
}

/** 新建 / 编辑仓库弹窗的目标 */
export interface WhEditing {
  id?: string;
  code?: string;
  name?: string;
  address?: string | null;
  manager?: string | null;
}

/** 危险操作只需要的库位最小信息（总览 tile 与档案行都满足） */
export interface LocRef {
  id: string;
  code: string;
  warehouseId: string;
}

/** 能打开「编辑库位」弹窗所需的信息：总览的热力块与档案的表格行都满足 */
export interface LocEditable {
  id: string;
  code: string;
  name: string;
  warehouseId: string;
  capacity?: number | null;
}

/**
 * 库位明细一次拉多少台 —— **界面取数条数**，不是"后端会拒的上界"，
 * 所以不进 `LIMITS`（那里只放业务限额），但必须具名并和 `LIMITS.pageSizeMax` 绑住：
 * 写超过它后端直接把 pageSize 夹到上界、或按 zod 拒掉，明细就少一截还不报错。
 * 表格上方的"共 N 台，这里只列前 M 台" Alert 靠它和 total 对比得出。
 */
export const LOCATION_ROWS = Math.min(300, LIMITS.pageSizeMax);
