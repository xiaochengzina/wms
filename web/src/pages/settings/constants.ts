/**
 * 系统设置页共用的类型、常量与三个小工具（从 `Settings.tsx` 原样搬出，一字未改）。
 *
 * 备份那一块要 INTERVAL_OPTIONS / sizeText 和这三个类型，审计那一块要 ACTION_LABELS / actionColor / detailText；
 * 两个块不再同文件，共用符号就不能住在其中任何一块里。
 */
import type { BackupFile } from '../../types';

// ------------------------------------------------------------------ 类型（对齐服务端 DTO）
// BackupFile 提到 types.ts 了 —— 恢复卡片也要用它，定义在两处就会漂。

export interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  keep: number;
  lastRunAt: string | null;
}

export interface BackupResp {
  settings: BackupSettings;
  dir: string;
  files: BackupFile[];
}

export interface BackupRunResp {
  name: string;
  size: number;
  removed: string[];
}

// ------------------------------------------------------------------ 常量与工具

export const INTERVAL_OPTIONS = [
  { value: 1, label: '每小时' },
  { value: 6, label: '每 6 小时' },
  { value: 12, label: '每 12 小时' },
  { value: 24, label: '每天' },
  { value: 72, label: '每 3 天' },
];

export const sizeText = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

/** 审计动作的中文说明，查不到的动作原样显示，方便排查新加的埋点 */
export const ACTION_LABELS: Record<string, string> = {
  LOGIN: '登录',
  LOGOUT: '退出登录',
  LOGIN_FAILED: '登录失败',
  CHANGE_PASSWORD: '修改密码',
  INBOUND_CREATE: '创建入库单',
  INBOUND_UPDATE: '修改入库单',
  INBOUND_CONFIRM: '确认入库单',
  INBOUND_CANCEL: '作废入库单',
  INBOUND_QUICK: '快速入库',
  INBOUND_BATCH: '批量入库',
  OUTBOUND_CREATE: '创建出库单',
  OUTBOUND_UPDATE: '修改出库单',
  OUTBOUND_CONFIRM: '确认出库单',
  OUTBOUND_CANCEL: '作废出库单',
  LOAN_EXTEND: '延长借期',
  MOVE_LOCATION: '库位移动',
  PARTNER_CREATE: '新建往来单位',
  PARTNER_UPDATE: '修改往来单位',
  WAREHOUSE_CREATE: '新建仓库',
  WAREHOUSE_UPDATE: '修改仓库',
  LOCATION_CREATE: '新建库位',
  LOCATION_UPDATE: '修改库位',
  LOCATION_DELETE: '删除库位',
  PRODUCT_CREATE: '新建商品',
  PRODUCT_UPDATE: '修改商品',
  STOCKTAKE_CREATE: '创建盘点',
  STOCKTAKE_FINISH: '完成盘点',
  STOCKTAKE_CANCEL: '取消盘点',
  BACKUP_SETTINGS: '保存备份设置',
  BACKUP_RUN: '生成备份',
  BACKUP_DOWNLOAD: '下载备份',
  BACKUP_UPLOAD: '上传备份到临时区',
  BACKUP_DELETE: '删除备份',
  AUTOSTART_ENABLE: '开启开机自启',
  AUTOSTART_DISABLE: '关闭开机自启',
  USER_CREATE: '新建用户',
  USER_UPDATE: '修改用户',
  USER_RESET_PASSWORD: '重置密码',
};

export const actionColor = (a: string) =>
  /FAILED|CANCEL|DELETE|RESET/.test(a)
    ? 'error'
    : /CREATE|CONFIRM|FINISH|RUN|ENABLE|^LOGIN$/.test(a)
      ? 'success'
      : /UPDATE|EXTEND|MOVE|QUICK/.test(a)
        ? 'processing'
        : 'default';

/** detail 存的是 JSON 文本，翻成 "k=v；k=v" 更好读；不是 JSON 就原样显示 */
export const detailText = (d?: string | null) => {
  if (!d) return '';
  try {
    const o = JSON.parse(d);
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      return Object.entries(o)
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
        .join('；');
    }
  } catch {
    /* 非 JSON，原样 */
  }
  return d;
};
