import { useState } from 'react';
import { t } from '@/i18n';
import type { VendorOption } from './llm-vendors';

export function LlmProviderDirectory({ vendors, onSelect }: {
  vendors: VendorOption[];
  onSelect: (vendor: VendorOption) => void;
}) {
  const [query, setQuery] = useState('');
  const matching = vendors.filter(v => v.id !== 'custom' &&
    v.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const custom = vendors.find(v => v.id === 'custom');
  const buttonClass = 'rounded-agent-md border border-agent-border p-2 text-left text-xs hover:bg-agent-muted';
  return <section className="space-y-4">
    <h3 className="text-sm font-semibold">{t('Add provider')}</h3>
    <div className="flex flex-wrap gap-2">
      <input type="search" aria-label={t('Search providers')} placeholder={t('Search providers')}
        className="min-w-0 flex-1 rounded-agent-md border border-agent-border bg-agent-canvas px-2 text-xs"
        value={query} onChange={e => setQuery(e.target.value)} />
      {custom && <button type="button" className={buttonClass} onClick={() => onSelect(custom)}>{custom.label}</button>}
    </div>
    {[true, false].map(featured => {
      const group = matching.filter(v => v.featured === featured);
      return group.length > 0 && <section key={String(featured)} className="space-y-2">
        <h4 className="text-xs font-medium">{featured ? t('Common') : t('All')}</h4>
        <div className="grid gap-2" style={{gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))'}}>
          {group.map(v => <button key={v.id} type="button" className={buttonClass}
            onClick={() => onSelect(v)}>{v.label}</button>)}
        </div>
      </section>;
    })}
    {!matching.length && <p className="text-xs">{t('No provider matches.')}</p>}
  </section>;
}
