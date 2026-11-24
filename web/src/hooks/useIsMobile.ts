import { Grid } from 'antd';

/**
 * 是否手机/窄屏。
 * 以 antd 的 md 断点（768px）为界：小于它就是手机竖屏或小平板。
 */
export function useIsMobile(): boolean {
  const screens = Grid.useBreakpoint();
  // 首帧 screens 可能全为空对象，此时按桌面处理，避免闪一下
  if (!screens.md && !screens.sm && !screens.xs) return false;
  return !screens.md;
}
