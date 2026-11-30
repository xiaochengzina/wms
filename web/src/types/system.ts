/** 账号、审计、备份与升级。 */

export interface CurrentUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
  lastLoginAt?: string | null;
}

/** 备份目录里的一个文件（服务端 listBackups 的投影） */
export interface BackupFile {
  name: string;
  size: number;
  mtime: string;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AuditRow {
  id: string;
  at: string;
  username: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  detail?: string | null;
  ip?: string | null;
}

export interface UpgradeState {
  version: string;
  platform: 'win32' | 'linux';
  nodeVersion: string;
  depsFingerprint: string;
  appliedMigrations: string[];
  hasMigrationHistory: boolean;
  maxUploadBytes: number;
  /** 上一次升级/回退做到哪了；从没做过是 null */
  pending: UpgradePending | null;
  rollback: { canRollback: boolean; prevVersion: string | null; whyNot: string | null };
}

export interface UpgradePending {
  mode: 'upgrade' | 'rollback';
  phase: 'staged' | 'backed-up' | 'swapping' | 'migrating' | 'verifying' | 'done' | 'failed-rolled-back' | 'failed-needs-human';
  uploadId?: string;
  from: string;
  to: string;
  pendingMigrations: string[];
  createdAt: string;
  updatedAt: string;
  log: string[];
  error?: string;
  snapshot?: string;
}

export interface UpgradeInspect {
  ok: boolean;
  problems: string[];
  warnings: string[];
  summary: string;
  from: string;
  to: string;
  pendingMigrations: string[];
  extraMigrations: string[];
  files: number;
  bytes: number;
  manifest: { version: string; builtAt: string; platform: string; migrations: string[]; files: number; bytes: number; nodeMin: [number, number] };
  source: string;
}
