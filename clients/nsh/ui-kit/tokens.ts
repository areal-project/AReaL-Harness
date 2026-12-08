/**
 * 单一设计 Token 源：对齐 `clients/gui/packages/ui/tokens.json` 的语义层级，
 * 禁止 `ui-kit` 反向依赖任何 Feature 或传输实现。
 */
export const tokens = {
  spacing: {
    xs: 4,
    sm: 8,
    md: 12,
    lg: 16,
    xl: 24,
  },
  radius: {
    sm: 6,
    md: 10,
    lg: 14,
  },
  typography: {
    title: 18,
    body: 14,
    meta: 12,
  },
} as const;
