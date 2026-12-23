import { useWorkspaceStore } from '../../store/workspaceStore';
import { CURATED_ICON_MAP, ICON_COLOR_MAP, parseIconSpec } from './iconRegistry';

interface BlockIconProps {
  icon?: string | null;
  fallback?: 'page' | 'database';
  size?: number;
  /** 页头/库头大图标容器风格（带轻柔色调底纹与精致圆角边框） */
  badge?: boolean;
  className?: string;
}

export function BlockIcon({
  icon,
  fallback = 'page',
  size = 15,
  badge = false,
  className = '',
}: BlockIconProps) {
  const theme = useWorkspaceStore((s) => s.theme);
  const fallbackId = fallback === 'database' ? 'database' : 'file-text';
  const parsed = parseIconSpec(icon, fallbackId);

  if (parsed.kind === 'emoji') {
    return (
      <span
        className={`kerno-block-icon is-emoji ${badge ? 'is-badge' : ''} ${className}`.trim()}
        style={badge ? undefined : { fontSize: size, lineHeight: 1 }}
      >
        {parsed.raw}
      </span>
    );
  }

  const def = CURATED_ICON_MAP.get(parsed.id) ?? CURATED_ICON_MAP.get(fallbackId)!;
  const IconComp = def.component;
  const colorToken = ICON_COLOR_MAP.get(parsed.color);
  const colorValue =
    parsed.color === 'default'
      ? undefined
      : theme === 'dark'
        ? colorToken?.dark
        : colorToken?.light;

  if (badge) {
    return (
      <span
        className={`kerno-block-icon is-badge is-color-${parsed.color} ${className}`.trim()}
        style={colorValue ? { color: colorValue } : undefined}
      >
        <IconComp size={size} strokeWidth={1.75} />
      </span>
    );
  }

  return (
    <span
      className={`kerno-block-icon is-color-${parsed.color} ${className}`.trim()}
      style={colorValue ? { color: colorValue } : undefined}
    >
      <IconComp size={size} strokeWidth={1.85} />
    </span>
  );
}
