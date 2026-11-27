/**
 * 是否手机/窄屏。
 * 以 antd 的 md 断点（768px）为界：小于它就是手机竖屏或小平板。
 *
 * 初值必须同步算出来，**不能首帧返回 false**：`Grid.useBreakpoint()` 首帧返回空对象，
 * 于是手机端的第一帧按"桌面"渲染 —— 侧边栏先挂上来、下一帧才换成抽屉，
 * 用户在手机上看到的就是"整页闪一下宽布局再挤回窄屏"（横向滚动条也会跟着抖一次）。
 * `window.matchMedia` 是同步 API，直接用它拿初值就没有这一帧。
 *
 * 监听走 `addEventListener('change')` 而不是已废弃的 `addListener`。
 */
import { useEffect, useState } from 'react';

const QUERY = '(max-width: 767.98px)';

function readMobile(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia(QUERY).matches;
}

export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(readMobile);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia(QUERY);
    // 挂上时先同步一次：初值算好后窗口可能已经变了（例如开发者工具改了视口宽度）
    setMobile(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return mobile;
}
