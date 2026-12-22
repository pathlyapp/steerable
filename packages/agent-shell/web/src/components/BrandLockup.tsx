import { BRAND_NAME, BRAND_TITLE, getBrandLockupHeight, getBrandLockupUrl } from '@/brand';
import { useDarkMode } from '@/lib/color-scheme';

export interface BrandLockupProps {
  className?: string;
  onClick?: () => void;
}

/**
 * 侧栏品牌锁头。配了 brand.title 就 logo + 标题；没配标题则只显示 logo，
 * 并按原图宽高比缩放（一体字标不要压成方图）。
 * 自带 px-2.5 内边距，与侧边栏下方各功能行、会话行的图标在一条垂直参考线上（left: 20px）精准对齐。
 */
export function BrandLockup({ className, onClick }: BrandLockupProps = {}) {
  const title = BRAND_TITLE.trim();
  const lockupHeight = title ? null : getBrandLockupHeight();
  const isDark = useDarkMode();
  return (
    <div
      onClick={onClick}
      data-tauri-drag-region={onClick ? 'false' : undefined}
      className={[
        'flex min-w-0 items-center gap-2 px-2.5',
        title ? '' : 'flex-1',
        onClick ? 'cursor-pointer select-none transition-opacity hover:opacity-85' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <img
        src={getBrandLockupUrl(isDark)}
        alt={title || BRAND_NAME}
        className={`${title ? 'h-5 max-w-[10rem] flex-shrink-0' : `${lockupHeight ? '' : 'h-6'} min-w-0 max-w-full`} w-auto select-none object-contain object-left`}
        style={lockupHeight ? { height: lockupHeight } : undefined}
        draggable={false}
      />
      {title ? (
        <span className="truncate text-sm font-semibold tracking-tight text-agent-foreground leading-none">
          {title}
        </span>
      ) : null}
    </div>
  );
}

