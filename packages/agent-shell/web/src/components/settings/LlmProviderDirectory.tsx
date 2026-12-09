import { useState } from 'react';
import { t } from '@/i18n';
import type { VendorOption } from './llm-vendors';
import { ProviderLogo } from './ProviderLogo';

export function LlmProviderDirectory({
  vendors,
  onSelect,
}: {
  vendors: VendorOption[];
  onSelect: (vendor: VendorOption) => void;
}) {
  const [query, setQuery] = useState('');
  const matching = vendors.filter(
    (v) =>
      v.id !== 'custom' &&
      (v.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) ||
        v.id.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())),
  );
  const custom = vendors.find((v) => v.id === 'custom');
  const cardClass =
    'flex items-center gap-2.5 rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 py-2 text-left text-xs text-agent-foreground transition-colors hover:bg-agent-muted/60';

  return (
    <section className="space-y-4">
      <h3 className="text-sm font-semibold">{t('Add provider')}</h3>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label={t('Search providers')}
          placeholder={t('Search providers')}
          className="h-9 min-w-0 flex-1 rounded-agent-md border border-agent-border bg-agent-canvas px-2.5 text-xs"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {custom && (
          <button type="button" className={cardClass} onClick={() => onSelect(custom)}>
            <ProviderLogo vendorId="custom" label={custom.label} size={16} />
            <span className="truncate font-medium">{custom.label}</span>
          </button>
        )}
      </div>
      {[true, false].map((featured) => {
        const group = matching.filter((v) => v.featured === featured);
        return (
          group.length > 0 && (
            <section key={String(featured)} className="space-y-2">
              <h4 className="text-xs font-medium text-agent-muted-foreground">
                {featured ? t('Common') : t('All')}
              </h4>
              <div
                className="grid gap-2"
                style={{
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12.5rem), 1fr))',
                }}
              >
                {group.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    className={cardClass}
                    onClick={() => onSelect(v)}
                  >
                    <ProviderLogo vendorId={v.id} label={v.label} size={18} />
                    <span className="min-w-0 flex-1 truncate font-medium">{v.label}</span>
                  </button>
                ))}
              </div>
            </section>
          )
        );
      })}
      {!matching.length && <p className="text-xs text-agent-muted-foreground">{t('No provider matches.')}</p>}
    </section>
  );
}
