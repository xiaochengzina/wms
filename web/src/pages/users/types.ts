/**
 * 账号管理页共用的类型与角色元数据（从 `Users.tsx` 切出来，字段与文案未改）。
 *
 * 单独立一份的原因与 `inbound/types.ts` 一样：状态层和渲染两边都要用 `UserRow` 与那三张
 * 角色表，类型若住在页面根文件里，状态层就得反向 `from '../Users'` 引它。
 */
import { ROLES, ROLE_LABELS, type Role } from '@shared/constants';

/** GET /users 返回的行（服务端按 createdAt 升序，附 roleLabel） */
export interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: string;
  roleLabel?: string;
  active: boolean;
  createdAt: string;
  lastLoginAt?: string | null;
}

/** 新建 / 编辑弹窗的表单值（对应 POST /users 与 PUT /users/:id 的入参） */
export interface UserFormValues {
  username?: string;
  password?: string;
  displayName: string;
  role: Role;
}

export interface FilterValues {
  q?: string;
  role?: Role;
  active?: 'active' | 'inactive';
}

export const ROLE_OPTIONS = ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] }));

/** 角色一句话说明：弹窗选择时和表格角色列共用 */
export const ROLE_DESC: Record<Role, string> = {
  ADMIN: '全部权限',
  MANAGER: '除新建用户外的全部业务权限',
  WAREHOUSE: '出入库、库位移动、标签补打',
  SALES: '查看库存、开出库单',
  VIEWER: '只能查看，不能修改',
};

export const ROLE_TAG_COLOR: Record<Role, string> = {
  ADMIN: 'red',
  MANAGER: 'purple',
  WAREHOUSE: 'blue',
  SALES: 'cyan',
  VIEWER: 'default',
};

export const roleLabel = (role: string) => ROLE_LABELS[role as Role] ?? role;
