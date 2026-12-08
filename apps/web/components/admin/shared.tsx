'use client';
import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../icons';
import { api, json, qty, stamp, units, variant, type Product } from '../store/lib';
import { ErrorText, Sheet, Thumb } from '../store/ui';

export type Cancelled = { cancelledAt?: string | null; cancelledBy?: string | null; cancelReason?: string };

/** Carrega uma lista paginada; "Ver mais" acrescenta a próxima página. */
export function usePaged<T, R extends { pages: number }>(path: string | null, pick: (r: R) => T[], deps: unknown[]) {
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<T[] | null>(null);
  const [last, setLast] = useState<R | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  useEffect(() => { setPage(1); setItems(null); }, [path, reload, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setLoading(true); setError('');
    api<R>(`${path}${path.includes('?') ? '&' : '?'}page=${page}`, { signal: controller.signal })
      .then(r => { setLast(r); setItems(prev => page > 1 && prev ? [...prev, ...pick(r)] : pick(r)); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, page, reload]); // eslint-disable-line react-hooks/exhaustive-deps
  return { items, last, error, loading, more: last !== null && page < last.pages && !loading ? () => setPage(page + 1) : null, refresh: () => setReload(v => v + 1) };
}

export function CancelledNote({ item }: { item: Cancelled }) {
  if (!item.cancelledAt) return null;
  return <div className="ctl-cancelled">
    <Icon name="close" size={16} />
    <span>Cancelado em {stamp(item.cancelledAt)}{item.cancelledBy ? ` por ${item.cancelledBy}` : ''}{item.cancelReason ? <><br /><em>{item.cancelReason}</em></> : null}</span>
  </div>;
}

/** Confirmação de cancelamento com motivo opcional (fica no log). */
export function CancelSheet({ title, effects, action, path, onClose, onDone }: { title: string; effects: string[]; action: string; path: string; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function confirm() {
    setPending(true); setError('');
    try { await api(path, json('POST', { reason: reason.trim() })); onDone(); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível cancelar.'); }
    finally { setPending(false); }
  }
  return <Sheet title={title} onClose={onClose} busy={pending}>
    <ul className="ctl-effects">{effects.map(e => <li key={e}><Icon name="check" size={15} />{e}</li>)}</ul>
    <label className="st-field"><span>Motivo <small className="st-optional">opcional</small></span><input value={reason} maxLength={300} onChange={e => setReason(e.target.value)} placeholder="Ex.: Cliente desistiu" /></label>
    <ErrorText>{error}</ErrorText>
    <div className="st-two"><button className="quiet" onClick={onClose} disabled={pending}>Voltar</button><button className="primary fi-danger" onClick={() => void confirm()} disabled={pending}>{pending ? 'Cancelando…' : action}</button></div>
  </Sheet>;
}

/** Lista de produtos com busca, para trocar o produto de uma venda ou compra. */
export function ProductPicker({ products, onPick, resaleOnly }: { products: Product[]; onPick: (p: Product) => void; resaleOnly?: boolean }) {
  const [search, setSearch] = useState('');
  const list = useMemo(() => {
    const term = search.trim().toLocaleLowerCase('pt-BR');
    return products.filter(p => (!resaleOnly || p.type === 'resale') && (!term || `${p.name} ${variant(p)}`.toLocaleLowerCase('pt-BR').includes(term)));
  }, [products, search, resaleOnly]);
  return <>
    <label className="st-search"><Icon name="search" size={18} /><input type="search" autoFocus placeholder="Buscar produto" value={search} onChange={e => setSearch(e.target.value)} aria-label="Buscar produto" /></label>
    <div className="st-list st-pick-list">
      {list.slice(0, 60).map(p => <button key={p.id} type="button" className="st-row" onClick={() => onPick(p)}>
        <Thumb product={p} size={40} />
        <span className="st-row-info"><strong>{p.name}</strong><small>{[variant(p), `${qty(p.stock)} ${units[p.unit]} em estoque`].filter(Boolean).join(' · ')}</small></span>
        <Icon name="arrow" size={16} />
      </button>)}
      {!list.length && <p className="st-muted">Nenhum produto encontrado.</p>}
    </div>
  </>;
}

export function Detail({ rows }: { rows: [string, React.ReactNode][] }) {
  return <div className="ctl-detail">{rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => <div key={k}><span>{k}</span><span>{v}</span></div>)}</div>;
}
