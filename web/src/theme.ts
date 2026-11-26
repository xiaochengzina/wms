/**
 * 全局主题 —— 设计系统的唯一令牌出处。
 * 基于 Ant Design v6 官方设计规范：
 *  - 主色 #1677ff（Color-6），语义色沿用官方色板
 *  - 圆角 8px 体系（SM 6 / LG 12），留白以 8 的倍数步进
 * 严禁在页面里写魔法色值，一律 useToken() 或本文件导出的常量。
 */
import type { ThemeConfig } from 'antd';

/** 品牌与布局常量（供 CSS、大屏等需要裸值的场景引用） */
export const BRAND = {
  primary: '#1677ff',
  primaryActive: '#0958d9',
  siderFrom: '#00101f',
  siderTo: '#0b2a52',
  layoutBg: '#f5f7fa',
  ink: '#0f1729',
  /** 大屏（数据看板）专用深色画布 */
  screenBg: '#071426',
  screenPanel: 'rgba(15, 34, 61, 0.72)',
  screenBorder: 'rgba(64, 144, 255, 0.24)',
  screenGlow: '0 0 24px rgba(22, 119, 255, 0.28)',
} as const;

/** 大屏数据可视化取色（按 antd 色板 6 级） */
export const CHART_COLORS = [
  '#1677ff',
  '#13c2c2',
  '#52c41a',
  '#faad14',
  '#722ed1',
  '#eb2f96',
  '#13a8a8',
  '#f5222d',
] as const;

export const themeConfig: ThemeConfig = {
  token: {
    colorPrimary: BRAND.primary,
    colorInfo: BRAND.primary,
    colorLink: BRAND.primary,
    borderRadius: 8,
    borderRadiusLG: 12,
    fontSize: 14,
    controlHeight: 36,
    colorBgLayout: BRAND.layoutBg,
    fontFamily:
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif",
    // 现代化：去掉按钮/卡片投影，层次用边框与浅色底表达
    boxShadowSecondary:
      '0 6px 16px 0 rgba(9, 30, 66, 0.08), 0 3px 6px -4px rgba(9, 30, 66, 0.12), 0 9px 28px 8px rgba(9, 30, 66, 0.05)',
  },
  components: {
    Layout: {
      siderBg: 'transparent',
      headerBg: '#ffffff',
      headerHeight: 64,
      headerPadding: '0 24px',
      bodyBg: 'transparent',
    },
    Menu: {
      // 深色侧栏由外层渐变衬底，这里全部透明
      darkItemBg: 'transparent',
      darkPopupBg: '#0b1e3a',
      darkSubMenuItemBg: 'transparent',
      darkItemColor: 'rgba(255, 255, 255, 0.68)',
      darkItemHoverColor: '#ffffff',
      darkItemSelectedColor: '#ffffff',
      darkItemSelectedBg: BRAND.primary,
      itemHeight: 40,
      itemMarginInline: 10,
      itemBorderRadius: 8,
      iconMarginInlineEnd: 10,
      collapsedIconSize: 17,
    },
    Card: {
      headerBg: 'transparent',
    },
    Table: {
      headerBg: '#f8fafc',
      headerColor: 'rgba(0, 0, 0, 0.65)',
      headerSplitColor: 'transparent',
      // antd 默认 headerBorderRadius = borderRadiusLG(12)，表格通栏时表头圆角会露出卡底白边、
      // 与本来就直角的表尾不对称，统一压成直角
      headerBorderRadius: 0,
      borderColor: '#f1f3f6',
      rowHoverBg: '#f0f7ff',
      cellPaddingBlock: 13,
      cellPaddingInline: 16,
    },
    Button: {
      fontWeight: 500,
      primaryShadow: 'none',
      defaultShadow: 'none',
      dangerShadow: 'none',
    },
    Modal: {
      titleFontSize: 16,
    },
    Drawer: {
      colorBgElevated: '#ffffff',
    },
    Tag: {
      borderRadiusSM: 4,
    },
    Segmented: {
      itemSelectedBg: '#ffffff',
    },
    Statistic: {
      contentFontSize: 28,
    },
    Descriptions: {
      labelBg: '#fafbfd',
    },
  },
};
