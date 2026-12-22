/**
 * Kerno Design Token Constants (TypeScript mirror of src/styles/tokens.css)
 * 严禁在组件中随意写 11 / 13 / 15 等零散图标字号，统一按四档语义尺寸使用。
 */
export const ICON_SIZE = {
  /** 12px: 表格微操作、芯片内图标、折叠箭头 */
  xs: 12,
  /** 14px: 标准按钮、数据库工具栏、视图标签、侧边栏条目 */
  sm: 14,
  /** 16px: 顶栏操作、搜索框、弹窗关闭、斜杠菜单 */
  md: 16,
  /** 20px: 空状态、加载中、异常提示 */
  lg: 20,
} as const;

export type IconSizeToken = keyof typeof ICON_SIZE;
