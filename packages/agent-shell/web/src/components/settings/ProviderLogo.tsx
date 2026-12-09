import { useEffect, useState } from 'react';
import { LuSlidersHorizontal } from 'react-icons/lu';
import { SiOllama } from 'react-icons/si';
import featuredLogosRaw from './provider-logos-featured.json';

interface SvgLogoEntry {
  /** SVG viewBox */
  v: string;
  /** Sanitized inner SVG markup */
  b: string;
  /** Optional root fill attribute */
  f?: string;
  /** Monochrome (uses currentColor) */
  m?: number;
}

interface CatalogLogoBundle {
  svgs: Record<string, SvgLogoEntry>;
  aliases: Record<string, string>;
}

const FEATURED_LOGOS = featuredLogosRaw as Record<string, SvgLogoEntry>;

/** Tasteful brand accents for featured monochrome SVGs (light & dark legible). */
const BRAND_COLORS: Record<string, string> = {
  deepseek: '#4D6BFE',
  'alibaba-cn': '#FF6A00',
  alibaba: '#FF6A00',
  zhipuai: '#3859FF',
  'zhipuai-coding-plan': '#3859FF',
  anthropic: '#D97757',
  google: '#4285F4',
  'google-vertex': '#4285F4',
  openrouter: '#6366F1',
  groq: '#F55036',
  lmstudio: '#4F46E5',
};

let catalogCache: CatalogLogoBundle | null = null;
let catalogPromise: Promise<CatalogLogoBundle> | null = null;

function loadCatalogLogos(): Promise<CatalogLogoBundle> {
  if (catalogCache) return Promise.resolve(catalogCache);
  if (!catalogPromise) {
    catalogPromise = import('./provider-logos-catalog.json').then((mod) => {
      const bundle = (mod.default ?? mod) as CatalogLogoBundle;
      catalogCache = bundle;
      return bundle;
    });
  }
  return catalogPromise;
}

function lookupCatalogLogo(bundle: CatalogLogoBundle, id: string): SvgLogoEntry | null {
  const direct = bundle.svgs[id];
  if (direct) return direct;
  const alias = bundle.aliases[id];
  if (alias && bundle.svgs[alias]) return bundle.svgs[alias];
  return null;
}

/**
 * Renders a crisp real brand SVG logo for a model provider.
 * Featured providers + Ollama + Custom render synchronously; long-tail catalog
 * providers lazy-load from `provider-logos-catalog.json` with a monogram fallback.
 */
export function ProviderLogo({
  vendorId,
  label,
  size = 18,
  className = '',
}: {
  vendorId?: string;
  label?: string;
  size?: number;
  className?: string;
}) {
  const id = (vendorId ?? '').trim().toLowerCase();
  const featured = id ? FEATURED_LOGOS[id] ?? null : null;
  const needsCatalog =
    Boolean(id) && !featured && id !== 'ollama' && id !== 'custom' && id !== 'openai-compat';

  const [catalog, setCatalog] = useState<CatalogLogoBundle | null>(() =>
    needsCatalog ? catalogCache : null,
  );

  useEffect(() => {
    if (!needsCatalog || catalogCache) {
      if (needsCatalog && catalogCache && catalog !== catalogCache) {
        setCatalog(catalogCache);
      }
      return;
    }
    let active = true;
    void loadCatalogLogos().then((bundle) => {
      if (active) setCatalog(bundle);
    });
    return () => {
      active = false;
    };
  }, [needsCatalog, catalog]);

  const tilePx = size + 10;
  const tileStyle = { width: `${tilePx}px`, height: `${tilePx}px` };
  const iconStyle = { width: `${size}px`, height: `${size}px` };

  if (id === 'custom' || id === 'openai-compat') {
    return (
      <span
        aria-hidden="true"
        data-testid={`provider-logo-${id || 'custom'}`}
        style={tileStyle}
        className={`inline-flex shrink-0 items-center justify-center rounded-agent-md border border-agent-border/60 bg-agent-muted/40 text-agent-muted-foreground ${className}`}
      >
        <LuSlidersHorizontal style={iconStyle} />
      </span>
    );
  }

  if (id === 'ollama') {
    return (
      <span
        aria-hidden="true"
        data-testid="provider-logo-ollama"
        style={tileStyle}
        className={`inline-flex shrink-0 items-center justify-center rounded-agent-md border border-agent-border/60 bg-agent-muted/40 text-agent-foreground ${className}`}
      >
        <SiOllama style={iconStyle} />
      </span>
    );
  }

  const entry = featured ?? (catalog && id ? lookupCatalogLogo(catalog, id) : null);
  if (entry) {
    const brandColor = entry.m ? BRAND_COLORS[id] : undefined;
    return (
      <span
        aria-hidden="true"
        data-testid={`provider-logo-${id}`}
        style={{
          ...tileStyle,
          ...(brandColor ? { color: brandColor } : undefined),
        }}
        className={`inline-flex shrink-0 items-center justify-center rounded-agent-md border border-agent-border/60 bg-agent-muted/40 text-agent-foreground ${className}`}
      >
        <svg
          viewBox={entry.v}
          fill={entry.f ?? 'none'}
          style={iconStyle}
          className="shrink-0"
          dangerouslySetInnerHTML={{ __html: entry.b }}
        />
      </span>
    );
  }

  const letter = (label || id || '?').trim().slice(0, 1).toUpperCase();
  return (
    <span
      aria-hidden="true"
      data-testid={`provider-logo-${id || 'unknown'}`}
      style={tileStyle}
      className={`inline-flex shrink-0 items-center justify-center rounded-agent-md border border-agent-border/60 bg-agent-muted/60 text-[0.6875rem] font-semibold text-agent-muted-foreground ${className}`}
    >
      {letter}
    </span>
  );
}
