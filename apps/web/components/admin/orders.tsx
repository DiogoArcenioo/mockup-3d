'use client';
import { useMemo, useState } from 'react';
import { Icon } from '../icons';
import { api, json, money, qty, shortDate, stamp, payments, available, sizeLabel, variant, type Order, type OrdersPage, type Product } from '../store/lib';
import { Chips, ErrorText, MoneyInput, Sheet, Stepper, Thumb } from '../store/ui';
import { periodOptions, periodRange, type Period } from '../finance/periods';
import { CancelSheet, CancelledNote, Detail, ProductPicker, usePaged } from './shared';

export function AdminOrders({ products, onChanged }: { products: Product[]; onChanged: () => void }) {
  const [period, setPeriod] = useState<Period>('month');
  const [search, setSearch] = useState('');
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState<Order | null>(null);
  const [editing, setEditing] = useState<Order | null>(null);
  const [cancelling, setCancelling] = useState<Order | null>(null);
  const { from, to } = periodRange(period);
  const list = usePaged<Order, OrdersPage>(`orders?status=all&from=${from}&to=${to}${term ? '&q=' + encodeURIComponent(term) : ''}`, r => r.orders, []);
  const changed = () => { list.refresh(); onChanged(); };

  return <>
    <form className="st-toolbar" onSubmit={e => { e.preventDefault(); setTerm(search.trim()); }}>
      <label className="st-search"><Icon name="search" size={18} /><input type="search" placeholder="Cliente ou produto" value={search} onChange={e => { setSearch(e.target.value); if (!e.target.value) setTerm(''); }} aria-label="Buscar venda" /></label>
    </form>
    <Chips label="Período" value={period} onChange={setPeriod} options={periodOptions} />
    {list.last && <div className="fi-period"><div><span>Vendido (sem canceladas)</span><strong>{money(list.last.totalCents)}</strong></div><div><span>Lucro estimado</span><strong>{money(list.last.profitCents)}</strong></div><div><span>Registros</span><strong>{list.last.count}</strong></div></div>}
    <ErrorText>{list.error}</ErrorText>
    {list.items && (list.items.length ? <div className="st-list">
      {list.items.map(o => <button key={o.id} className={`st-row${o.cancelledAt ? ' ctl-row-cancelled' : ''}`} onClick={() => setOpen(o)}>
        <span className="st-order-icon"><Icon name="cart" size={18} /></span>
        <span className="st-row-info">
          <strong>{o.customer || 'Cliente não informado'}{o.cancelledAt ? <span className="st-badge ctl-badge-cancel">Cancelada</span> : o.onCredit && <span className={`st-badge ${o.debtorStatus === 'paid' ? 'st-badge-ok' : 'st-badge-warn'}`}>{o.debtorStatus === 'paid' ? 'Pago' : 'Devedor'}</span>}{o.updatedAt && !o.cancelledAt && <span className="st-badge">Alterada</span>}</strong>
          <small>{o.items.map(i => `${qty(i.quantity)}× ${i.name}${i.size ? ' ' + i.size : ''}`).join(', ')}</small>
        </span>
        <span className="st-row-stock"><strong>{money(o.totalCents)}</strong><small>{shortDate(o.soldAt)}</small></span>
      </button>)}
    </div> : <div className="st-empty"><Icon name="cart" size={30} /><p>Nenhuma venda no período.</p></div>)}
    {list.loading && <p className="st-muted">Carregando…</p>}
    {list.more && <button className="quiet st-block" onClick={list.more}>Ver mais</button>}

    {open && <OrderDetail order={open} onClose={() => setOpen(null)} onEdit={() => { setEditing(open); setOpen(null); }} onCancel={() => { setCancelling(open); setOpen(null); }} />}
    {editing && <OrderEditor order={editing} products={products} onClose={() => setEditing(null)} onSaved={changed} />}
    {cancelling && <CancelSheet title="Cancelar venda" action="Cancelar venda" path={`admin/orders/${cancelling.id}/cancel`} onClose={() => setCancelling(null)} onDone={changed}
      effects={[
        `${cancelling.items.reduce((s, i) => s + i.quantity, 0).toLocaleString('pt-BR')} item(ns) voltam para o estoque`,
        cancelling.onCredit ? 'A dívida do cliente é removida (e o recebimento, se já foi pago)' : `${money(cancelling.totalCents)} saem do caixa`,
        'Sai dos relatórios e do lucro, mas continua visível aqui como cancelada',
      ]} />}
  </>;
}

function OrderDetail({ order: o, onClose, onEdit, onCancel }: { order: Order; onClose: () => void; onEdit: () => void; onCancel: () => void }) {
  const discount = o.listTotalCents - o.totalCents;
  return <Sheet title={o.customer || 'Venda'} onClose={onClose}>
    <CancelledNote item={o} />
    <div className="st-lines">
      {o.items.map((i, n) => <div key={n} className="ctl-item"><span>{qty(i.quantity)}× {i.name}{i.size ? ` ${i.size}` : ''}{i.color ? ` · ${i.color}` : ''}</span><strong>{money(i.totalCents)}</strong></div>)}
    </div>
    <Detail rows={[
      ['Total', <strong key="t">{money(o.totalCents)}</strong>],
      ['Desconto', discount > 0 ? `−${money(discount)}` : null],
      ['Data da venda', shortDate(o.soldAt) + '/' + o.soldAt.slice(0, 4)],
      ['Pagamento', o.onCredit ? `Devedor (${o.debtorStatus === 'paid' ? 'pago' : o.debtorStatus === 'cancelled' ? 'removido' : 'em aberto'})` : o.paymentMethod ? payments[o.paymentMethod] : 'Não informado'],
      ['Vendido por', o.sellerName],
      ['Registrada em', stamp(o.createdAt)],
      ['Alterada', o.updatedAt ? `${stamp(o.updatedAt)}${o.updatedBy ? ' por ' + o.updatedBy : ''}` : null],
      ['Obs.', o.notes],
    ]} />
    {!o.cancelledAt && <div className="st-two ctl-actions"><button className="quiet ctl-danger-text" onClick={onCancel}><Icon name="close" size={16} /> Cancelar venda</button><button className="primary" onClick={onEdit}><Icon name="edit" size={16} /> Editar</button></div>}
  </Sheet>;
}

type Line = { key: string; productId: string; size: string | null; quantity: number; priceCents: number };

function OrderEditor({ order, products, onClose, onSaved }: { order: Order; products: Product[]; onClose: () => void; onSaved: () => void }) {
  const byId = useMemo(() => new Map(products.map(p => [p.id, p])), [products]);
  // O que esta venda já tinha baixado volta a estar disponível para ela mesma.
  const original = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of order.items) m.set(`${i.productId}|${i.size ?? ''}`, (m.get(`${i.productId}|${i.size ?? ''}`) ?? 0) + i.quantity);
    return m;
  }, [order]);
  const [lines, setLines] = useState<Line[]>(() => order.items.map((i, n) => ({ key: String(n), productId: i.productId, size: i.size, quantity: i.quantity, priceCents: Math.round(i.totalCents / i.quantity) })));
  const [customer, setCustomer] = useState(order.customer);
  const [date, setDate] = useState(order.soldAt);
  const [payment, setPayment] = useState<'' | keyof typeof payments>(order.paymentMethod);
  const [onCredit, setOnCredit] = useState(order.onCredit);
  const [notes, setNotes] = useState(order.notes);
  const [picking, setPicking] = useState<string | 'new' | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const total = lines.reduce((s, l) => s + Math.round(l.priceCents * l.quantity), 0);
  const originalTotal = order.totalCents;
  const maxFor = (l: Line) => { const p = byId.get(l.productId); return p ? available(p, p.sizes.length ? l.size : null) + (original.get(`${l.productId}|${l.size ?? ''}`) ?? 0) : l.quantity; };
  const sizeOptions = (p: Product, current: string | null) => {
    const list: (string | null)[] = [...p.sizes];
    if ((p.sizeStock[''] ?? 0) > 0 || (current === null && original.has(`${p.id}|`))) list.push(null);
    return list;
  };
  const update = (key: string, patch: Partial<Line>) => { setLines(ls => ls.map(l => l.key === key ? { ...l, ...patch } : l)); setError(''); };

  function pick(p: Product) {
    const size = p.sizes.length ? p.sizes.find(s => (p.sizeStock[s] ?? 0) > 0) ?? p.sizes[0] : null;
    if (picking === 'new') setLines(ls => [...ls, { key: crypto.randomUUID(), productId: p.id, size, quantity: 1, priceCents: p.salePriceCents ?? 0 }]);
    else if (picking) update(picking, { productId: p.id, size, priceCents: p.salePriceCents ?? lines.find(l => l.key === picking)?.priceCents ?? 0 });
    setPicking(null);
  }

  async function save() {
    setError('');
    if (!customer.trim()) return setError('Informe o nome do cliente.');
    if (!lines.length) return setError('A venda precisa de pelo menos um item. Para desfazer a venda inteira, use Cancelar venda.');
    const missing = lines.find(l => !byId.has(l.productId));
    if (missing) return setError('Um dos produtos não existe mais. Troque-o por outro.');
    if (lines.some(l => l.quantity <= 0)) return setError('Informe a quantidade de todos os itens.');
    if (onCredit && total <= 0) return setError('Venda para devedor precisa ter valor maior que zero.');
    setPending(true);
    try {
      await api(`admin/orders/${order.id}`, json('PUT', { soldAt: date, customer: customer.trim(), paymentMethod: onCredit ? '' : payment, onCredit, notes: notes.trim(), items: lines.map(l => ({ productId: l.productId, size: l.size, quantity: l.quantity, unitPriceCents: l.priceCents })) }));
      onSaved(); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível salvar.'); }
    finally { setPending(false); }
  }

  if (picking) return <Sheet title={picking === 'new' ? 'Adicionar produto' : 'Trocar produto'} onClose={onClose} back={() => setPicking(null)} wide>
    <ProductPicker products={products} onPick={pick} resaleOnly />
  </Sheet>;

  return <Sheet title="Editar venda" onClose={onClose} busy={pending} wide>
    <label className="st-field"><span>Cliente</span><input value={customer} onChange={e => setCustomer(e.target.value)} maxLength={160} /></label>
    <div className="st-lines">
      {lines.map(l => {
        const p = byId.get(l.productId), max = maxFor(l);
        return <div className="st-line" key={l.key}>
          <div className="st-line-top">
            {p ? <Thumb product={p} size={40} /> : <span className="st-thumb" style={{ width: 40, height: 40 }}><Icon name="alert" size={16} /></span>}
            <div><strong>{p?.name ?? order.items.find(i => i.productId === l.productId)?.name ?? 'Produto removido'}</strong><small>{p ? variant(p) : ''}</small></div>
            <span className="st-line-total">{money(Math.round(l.priceCents * l.quantity))}</span>
          </div>
          {p && p.sizes.length > 0 && <Chips label="Tamanho" value={l.size ?? ''} onChange={v => update(l.key, { size: v || null })} options={sizeOptions(p, l.size).map(s => [s ?? '', sizeLabel(s)] as [string, string])} />}
          <div className="st-line-controls">
            <Stepper label="Quantidade" value={l.quantity} min={0} max={max} onChange={v => update(l.key, { quantity: v })} decimals={p ? p.unit !== 'un' : false} />
            <div className="st-line-price"><MoneyInput label="Preço por unidade" value={l.priceCents} onChange={v => update(l.key, { priceCents: v ?? 0 })} /><small>por unidade</small></div>
          </div>
          <div className="ctl-line-actions">
            <small>{qty(max)} disponível(is)</small>
            <button type="button" className="st-link" onClick={() => setPicking(l.key)}>Trocar produto</button>
            <button type="button" className="st-link ctl-danger-text" onClick={() => setLines(ls => ls.filter(x => x.key !== l.key))}>Remover</button>
          </div>
        </div>;
      })}
    </div>
    <button type="button" className="quiet st-block ctl-add" onClick={() => setPicking('new')}><Icon name="plus" size={16} /> Adicionar produto</button>
    <label className={`st-check${onCredit ? ' st-check-on' : ''}`}>
      <input type="checkbox" checked={onCredit} onChange={e => setOnCredit(e.target.checked)} />
      <span><strong>Devedor</strong><small>O cliente ainda não pagou</small></span>
    </label>
    {!onCredit && <div className="st-field"><span>Pagamento</span><Chips label="Forma de pagamento" value={payment} onChange={v => setPayment(v === payment ? '' : v)} options={Object.entries(payments) as [keyof typeof payments, string][]} /></div>}
    <label className="st-field"><span>Data da venda</span><input type="date" value={date} min="2000-01-01" max="2100-12-31" onChange={e => e.target.value && setDate(e.target.value)} /></label>
    <label className="st-field"><span>Observação</span><input value={notes} maxLength={1000} onChange={e => setNotes(e.target.value)} placeholder="Opcional" /></label>
    <div className="st-total-box">
      {total !== originalTotal && <div><span>Antes</span><span>{money(originalTotal)}</span></div>}
      <div className="st-total"><span>{onCredit ? 'A receber' : 'Novo total'}</span><strong>{money(total)}</strong></div>
    </div>
    <p className="st-hint">Ao salvar, o estoque e o caixa são recalculados na hora{order.onCredit !== onCredit ? (onCredit ? ' e o cliente vira devedor' : ' e a dívida do cliente é removida') : ''}.</p>
    <ErrorText>{error}</ErrorText>
    <button className="primary st-block" onClick={() => void save()} disabled={pending}>{pending ? 'Salvando…' : <><Icon name="check" size={18} /> Salvar alterações</>}</button>
  </Sheet>;
}
