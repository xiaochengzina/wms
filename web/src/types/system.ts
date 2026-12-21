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
  /** 文件头不是 SQLite 数据库：不能用于恢复，列表里要标出来 */
  corrupt: boolean;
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



