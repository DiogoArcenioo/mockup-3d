'use client';
import { useMemo, useState } from 'react';
import { Icon } from '../icons';
import { api, json, money, qty, shortDate, stamp, units, unitNames, variant, type Product } from '../store/lib';
import { Chips, ErrorText, MoneyInput, Sheet, Stepper, Thumb } from '../store/ui';
import { periodOptions, periodRange, type Period } from '../finance/periods';
import { CancelSheet, CancelledNote, Detail, ProductPicker, usePaged, type Cancelled } from './shared';

export type Entry = Cancelled & {
  id: string; productId: string; productName: string; productColor: string; productBrand: string; unit: keyof typeof units; size: string | null;
  purchasedAt: string; packaging: 'unit' | 'box' | 'package'; packageCount: number; unitsPerPackage: number; quantity: number; totalCents: number; unitCost: number;
  supplier: string; notes: string; createdAt: string; updatedAt: string | null;
};
type EntriesPage = { entries: Entry[]; count: number; totalCents: number; page: number; pages: number };

export function AdminEntries({ products, onChanged }: { products: Product[]; onChanged: () => void }) {
  const [period, setPeriod] = useState<Period>('month');
  const [open, setOpen] = useState<Entry | null>(null);
  const [editing, setEditing] = useState<Entry | null>(null);
  const [cancelling, setCancelling] = useState<Entry | null>(null);
  const { from, to } = periodRange(period);
  const list = usePaged<Entry, EntriesPage>(`entries?status=all&from=${from}&to=${to}`, r => r.entries, []);
  const changed = () => { list.refresh(); onChanged(); };

  return <>
    <Chips label="Período" value={period} onChange={setPeriod} options={periodOptions} />
    {list.last && <div className="fi-period"><div><span>Comprado (sem canceladas)</span><strong className="fi-out">{money(list.last.totalCents)}</strong></div><div><span>Registros</span><strong>{list.last.count}</strong></div><div /></div>}
    <ErrorText>{list.error}</ErrorText>
    {list.items && (list.items.length ? <div className="st-list">
      {list.items.map(e => <button key={e.id} className={`st-row${e.cancelledAt ? ' ctl-row-cancelled' : ''}`} onClick={() => setOpen(e)}>
        <span className="st-order-icon"><Icon name="box" size={18} /></span>
        <span className="st-row-info">
          <strong>{e.productName}{e.size ? ` ${e.size}` : ''}{e.cancelledAt ? <span className="st-badge ctl-badge-cancel">Cancelada</span> : e.updatedAt && <span className="st-badge">Alterada</span>}</strong>
          <small>+{qty(e.quantity)} {units[e.unit]}{e.supplier ? ' · ' + e.supplier : ''}</small>
        </span>
        <span className="st-row-stock"><strong className="fi-out">−{money(e.totalCents)}</strong><small>{shortDate(e.purchasedAt)}</small></span>
      </button>)}
    </div> : <div className="st-empty"><Icon name="box" size={30} /><p>Nenhuma compra no período.</p></div>)}
    {list.loading && <p className="st-muted">Carregando…</p>}
    {list.more && <button className="quiet st-block" onClick={list.more}>Ver mais</button>}

    {open && <Sheet title="Compra" onClose={() => setOpen(null)}>
      <CancelledNote item={open} />
      <Detail rows={[
        ['Produto', `${open.productName}${open.size ? ' ' + open.size : ''}${open.productColor ? ' · ' + open.productColor : ''}`],
        ['Quantidade', `${qty(open.quantity)} ${units[open.unit]}${open.packaging !== 'unit' ? ` (${open.packageCount} × ${qty(open.unitsPerPackage)})` : ''}`],
        ['Total', <strong key="t">{money(open.totalCents)}</strong>],
        ['Custo por unidade', money(Math.round(open.unitCost * 100))],
        ['Data da compra', shortDate(open.purchasedAt) + '/' + open.purchasedAt.slice(0, 4)],
        ['Fornecedor', open.supplier],
        ['Registrada em', stamp(open.createdAt)],
        ['Alterada em', open.updatedAt ? stamp(open.updatedAt) : null],
        ['Obs.', open.notes],
      ]} />
      {!open.cancelledAt && <div className="st-two ctl-actions"><button className="quiet ctl-danger-text" onClick={() => { setCancelling(open); setOpen(null); }}><Icon name="close" size={16} /> Cancelar compra</button><button className="primary" onClick={() => { setEditing(open); setOpen(null); }}><Icon name="edit" size={16} /> Editar</button></div>}
    </Sheet>}
    {editing && <EntryEditor entry={editing} products={products} onClose={() => setEditing(null)} onSaved={changed} />}
    {cancelling && <CancelSheet title="Cancelar compra" action="Cancelar compra" path={`admin/entries/${cancelling.id}/cancel`} onClose={() => setCancelling(null)} onDone={changed}
      effects={[`${qty(cancelling.quantity)} ${units[cancelling.unit]} saem do estoque de ${cancelling.productName}${cancelling.size ? ' ' + cancelling.size : ''}`, `${money(cancelling.totalCents)} voltam para o caixa`, 'O custo médio e o custo atual do produto são recalculados']} />}
  </>;
}

function EntryEditor({ entry, products, onClose, onSaved }: { entry: Entry; products: Product[]; onClose: () => void; onSaved: () => void }) {
  const byId = useMemo(() => new Map(products.map(p => [p.id, p])), [products]);
  const [productId, setProductId] = useState(entry.productId);
  const [size, setSize] = useState(entry.size ?? '');
  const [amount, setAmount] = useState(entry.quantity);
  const [total, setTotal] = useState<number | null>(entry.totalCents);
  const [date, setDate] = useState(entry.purchasedAt);
  const [supplier, setSupplier] = useState(entry.supplier);
  const [notes, setNotes] = useState(entry.notes);
  const [picking, setPicking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const p = byId.get(productId);

  async function save() {
    setError('');
    if (!p) return setError('Escolha o produto.');
    if (p.sizes.length && !size) return setError('Escolha o tamanho.');
    if (amount <= 0) return setError('Informe a quantidade.');
    if (!total) return setError('Informe o valor total da compra.');
    // Mantém caixa/pacote quando a quantidade não muda; senão grava como unidades avulsas.
    const pack = amount === entry.quantity ? { packaging: entry.packaging, packageCount: entry.packageCount, unitsPerPackage: entry.unitsPerPackage }
      : Number.isInteger(amount) ? { packaging: 'unit', packageCount: amount, unitsPerPackage: 1 } : { packaging: 'package', packageCount: 1, unitsPerPackage: amount };
    setPending(true);
    try {
      await api(`admin/entries/${entry.id}`, json('PUT', { productId, size: p.sizes.length ? size : null, purchasedAt: date, totalCents: total, supplier: supplier.trim(), notes: notes.trim(), ...pack }));
      onSaved(); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível salvar.'); }
    finally { setPending(false); }
  }

  if (picking) return <Sheet title="Trocar produto" onClose={onClose} back={() => setPicking(false)} wide>
    <ProductPicker products={products} onPick={next => { setProductId(next.id); setSize(next.sizes[0] ?? ''); setPicking(false); }} />
  </Sheet>;

  return <Sheet title="Editar compra" onClose={onClose} busy={pending}>
    <div className="st-picked">
      {p && <Thumb product={p} size={44} />}
      <div><strong>{p?.name ?? entry.productName}</strong><small>{p ? variant(p) : ''}</small></div>
      <button type="button" className="st-link" onClick={() => setPicking(true)}>Trocar</button>
    </div>
    {p && p.sizes.length > 0 && <div className="st-field"><span>Tamanho</span><Chips label="Tamanho" value={size} onChange={setSize} options={p.sizes.map(s => [s, s] as [string, string])} /></div>}
    <div className="st-field"><span>Quantidade{p ? ` (${units[p.unit]})` : ''}</span><Stepper label="Quantidade" value={amount} min={0} onChange={setAmount} decimals={p ? p.unit !== 'un' : false} /></div>
    <div className="st-field"><span>Valor total da compra</span><MoneyInput label="Valor total" value={total} onChange={setTotal} large /></div>
    {p && total && amount > 0 ? <p className="st-hint">Custo por {unitNames[p.unit]}: {money(Math.round(total / amount))}</p> : null}
    <label className="st-field"><span>Data da compra</span><input type="date" value={date} min="2000-01-01" max="2100-12-31" onChange={e => e.target.value && setDate(e.target.value)} /></label>
    <label className="st-field"><span>Fornecedor</span><input value={supplier} maxLength={160} onChange={e => setSupplier(e.target.value)} placeholder="Opcional" /></label>
    <label className="st-field"><span>Observação</span><input value={notes} maxLength={1000} onChange={e => setNotes(e.target.value)} placeholder="Opcional" /></label>
    <p className="st-hint">Ao salvar, o estoque, o custo do produto e o caixa são recalculados. Se parte da compra já foi vendida, não dá para reduzir abaixo do que saiu.</p>
    <ErrorText>{error}</ErrorText>
    <button className="primary st-block" onClick={() => void save()} disabled={pending}>{pending ? 'Salvando…' : <><Icon name="check" size={18} /> Salvar alterações</>}</button>
  </Sheet>;
}
