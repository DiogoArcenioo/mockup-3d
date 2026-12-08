'use client';
import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../icons';
import { api, json, money, qty, shortDate, stamp, units, variant, type Product } from '../store/lib';
import { Chips, ErrorText, MoneyInput, Sheet, Thumb } from '../store/ui';
import { periodOptions, periodRange, type Period } from '../finance/periods';
import { EXPENSE_CATEGORIES } from '../finance/forms';
import { CancelSheet, CancelledNote, Detail, usePaged, type Cancelled } from './shared';

// ---------- Lançamentos do caixa ----------
type Kind = 'expense' | 'partner_payment' | 'income' | 'adjustment';
type Transaction = Cancelled & { id: string; kind: Kind; occurredAt: string; amountCents: number; description: string; notes: string; category: string; recipientId: string | null; recipientName: string | null; createdAt: string; actorName: string; updatedAt: string | null };
type TransactionsPage = { transactions: Transaction[]; count: number; page: number; pages: number };
const kindLabel: Record<Kind, string> = { expense: 'Despesa', partner_payment: 'Pagamento de sócio', income: 'Entrada', adjustment: 'Ajuste de saldo' };

export function AdminTransactions({ onChanged }: { onChanged: () => void }) {
  const [period, setPeriod] = useState<Period>('month');
  const [open, setOpen] = useState<Transaction | null>(null);
  const [editing, setEditing] = useState<Transaction | null>(null);
  const [cancelling, setCancelling] = useState<Transaction | null>(null);
  const { from, to } = periodRange(period);
  const list = usePaged<Transaction, TransactionsPage>(`admin/transactions?from=${from}&to=${to}`, r => r.transactions, []);
  const changed = () => { list.refresh(); onChanged(); };

  return <>
    <p className="st-hint">Despesas, pagamentos de sócios, entradas e ajustes. Compras ficam na aba Compras e vendas na aba Vendas.</p>
    <Chips label="Período" value={period} onChange={setPeriod} options={periodOptions} />
    <ErrorText>{list.error}</ErrorText>
    {list.items && (list.items.length ? <div className="st-list">
      {list.items.map(t => <button key={t.id} className={`st-row${t.cancelledAt ? ' ctl-row-cancelled' : ''}`} onClick={() => setOpen(t)}>
        <span className={`st-order-icon ${t.amountCents < 0 ? 'fi-icon-out' : 'fi-icon-in'}`}><Icon name={t.kind === 'partner_payment' ? 'users' : t.kind === 'adjustment' ? 'tag' : t.kind === 'income' ? 'plus' : 'wallet'} size={17} /></span>
        <span className="st-row-info">
          <strong>{t.kind === 'partner_payment' ? t.recipientName : t.description}{t.cancelledAt ? <span className="st-badge ctl-badge-cancel">Cancelado</span> : t.updatedAt && <span className="st-badge">Alterado</span>}</strong>
          <small>{kindLabel[t.kind]}{t.category ? ' · ' + t.category : ''}{t.actorName ? ' · ' + t.actorName.split(' ')[0] : ''}</small>
        </span>
        <span className="st-row-stock"><strong className={t.amountCents < 0 ? 'fi-out' : 'fi-in'}>{t.amountCents < 0 ? '−' : '+'}{money(Math.abs(t.amountCents))}</strong><small>{shortDate(t.occurredAt)}</small></span>
      </button>)}
    </div> : <div className="st-empty"><Icon name="wallet" size={30} /><p>Nenhum lançamento no período.</p></div>)}
    {list.loading && <p className="st-muted">Carregando…</p>}
    {list.more && <button className="quiet st-block" onClick={list.more}>Ver mais</button>}

    {open && <Sheet title={kindLabel[open.kind]} onClose={() => setOpen(null)}>
      <CancelledNote item={open} />
      <Detail rows={[
        ['Valor', <strong key="v" className={open.amountCents < 0 ? 'fi-out' : 'fi-in'}>{open.amountCents < 0 ? '−' : '+'}{money(Math.abs(open.amountCents))}</strong>],
        ['Descrição', open.kind === 'partner_payment' ? null : open.description],
        ['Sócio', open.recipientName],
        ['Categoria', open.category],
        ['Data', shortDate(open.occurredAt) + '/' + open.occurredAt.slice(0, 4)],
        ['Registrado por', open.actorName],
        ['Registrado em', stamp(open.createdAt)],
        ['Alterado em', open.updatedAt ? stamp(open.updatedAt) : null],
        ['Obs.', open.notes],
      ]} />
      {!open.cancelledAt && <div className="st-two ctl-actions"><button className="quiet ctl-danger-text" onClick={() => { setCancelling(open); setOpen(null); }}><Icon name="close" size={16} /> Cancelar</button><button className="primary" onClick={() => { setEditing(open); setOpen(null); }}><Icon name="edit" size={16} /> Editar</button></div>}
    </Sheet>}
    {editing && <TransactionEditor item={editing} onClose={() => setEditing(null)} onSaved={changed} />}
    {cancelling && <CancelSheet title="Cancelar lançamento" action="Cancelar lançamento" path={`admin/transactions/${cancelling.id}/cancel`} onClose={() => setCancelling(null)} onDone={changed}
      effects={[`${cancelling.amountCents < 0 ? 'Os ' + money(-cancelling.amountCents) + ' voltam para o caixa' : 'Os ' + money(cancelling.amountCents) + ' saem do caixa'}`, 'Sai do extrato e dos relatórios, mas continua visível aqui como cancelado']} />}
  </>;
}

function TransactionEditor({ item, onClose, onSaved }: { item: Transaction; onClose: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState<number | null>(Math.abs(item.amountCents));
  const [direction, setDirection] = useState<'in' | 'out'>(item.amountCents < 0 ? 'out' : 'in');
  const [description, setDescription] = useState(item.description);
  const [category, setCategory] = useState(item.category);
  const [recipient, setRecipient] = useState(item.recipientId ?? '');
  const [members, setMembers] = useState<{ id: string; name: string }[] | null>(null);
  const [date, setDate] = useState(item.occurredAt);
  const [notes, setNotes] = useState(item.notes);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (item.kind === 'partner_payment') api<{ users: { id: string; name: string }[] }>('finance/users').then(d => setMembers(d.users)).catch(e => setError(e.message)); }, [item.kind]);
  // Sócio que foi desativado continua aparecendo para não perder o vínculo.
  const memberOptions = useMemo(() => {
    const list = members ?? [];
    return item.recipientId && !list.some(m => m.id === item.recipientId) ? [...list, { id: item.recipientId, name: item.recipientName ?? 'Sócio' }] : list;
  }, [members, item]);

  async function save() {
    setError('');
    if (!amount) return setError('Informe o valor.');
    if (item.kind !== 'partner_payment' && !description.trim()) return setError('Informe a descrição.');
    if (item.kind === 'partner_payment' && !recipient) return setError('Escolha o sócio.');
    const sign = item.kind === 'income' ? 1 : item.kind === 'adjustment' ? (direction === 'in' ? 1 : -1) : -1;
    setPending(true);
    try {
      await api(`admin/transactions/${item.id}`, json('PUT', { amountCents: sign * amount, description: description.trim(), category: item.kind === 'expense' ? category : '', recipientId: item.kind === 'partner_payment' ? recipient : undefined, occurredAt: date, notes: notes.trim() }));
      onSaved(); onClose();
    } catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível salvar.'); }
    finally { setPending(false); }
  }

  return <Sheet title={`Editar ${kindLabel[item.kind].toLowerCase()}`} onClose={onClose} busy={pending}>
    {item.kind === 'adjustment' && <div className="st-segment" role="group" aria-label="Tipo de ajuste">
      <button type="button" aria-pressed={direction === 'in'} onClick={() => setDirection('in')}><Icon name="plus" size={18} /> Adicionar</button>
      <button type="button" aria-pressed={direction === 'out'} onClick={() => setDirection('out')}><Icon name="minus" size={18} /> Remover</button>
    </div>}
    {item.kind === 'partner_payment' && <div className="st-field"><span>Sócio</span>{members ? <Chips label="Sócio" value={recipient} onChange={setRecipient} options={memberOptions.map(m => [m.id, m.name] as [string, string])} /> : <p className="st-muted">Carregando…</p>}</div>}
    <div className="st-field"><span>Valor</span><MoneyInput label="Valor" value={amount} onChange={setAmount} large /></div>
    {item.kind !== 'partner_payment' && <label className="st-field"><span>Descrição</span><input value={description} maxLength={160} onChange={e => setDescription(e.target.value)} /></label>}
    {item.kind === 'expense' && <div className="st-field"><span>Categoria</span><Chips label="Categoria" value={category} onChange={v => setCategory(v === category ? '' : v)} options={EXPENSE_CATEGORIES.map(c => [c, c] as [string, string])} /></div>}
    <label className="st-field"><span>Data</span><input type="date" value={date} min="2000-01-01" max="2100-12-31" onChange={e => e.target.value && setDate(e.target.value)} /></label>
    <label className="st-field"><span>Observação</span><input value={notes} maxLength={1000} onChange={e => setNotes(e.target.value)} placeholder="Opcional" /></label>
    <p className="st-hint">Para trocar o tipo do lançamento, cancele este e registre outro no Financeiro.</p>
    <ErrorText>{error}</ErrorText>
    <button className="primary st-block" onClick={() => void save()} disabled={pending}>{pending ? 'Salvando…' : <><Icon name="check" size={18} /> Salvar alterações</>}</button>
  </Sheet>;
}

// ---------- Devedores ----------
type Debtor = { id: string; name: string; items: string; totalCents: number; owedAt: string; fromSale: boolean; notes: string; createdBy: string; status: 'open' | 'paid'; paidAt: string | null; paidBy: string | null };

export function AdminDebtors({ onChanged }: { onChanged: () => void }) {
  const [status, setStatus] = useState<'open' | 'paid'>('open');
  const [data, setData] = useState<{ debtors: Debtor[]; openCents: number } | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [editing, setEditing] = useState<Debtor | null>(null);
  const [confirm, setConfirm] = useState<{ debtor: Debtor; action: 'unpay' | 'cancel' } | null>(null);
  useEffect(() => { setData(null); setError(''); api<{ debtors: Debtor[]; openCents: number }>(`finance/debtors?status=${status}`).then(setData).catch(e => setError(e.message)); }, [status, reload]);
  const changed = () => { setReload(v => v + 1); onChanged(); };

  return <>
    <Chips label="Situação" value={status} onChange={setStatus} options={[['open', 'Em aberto'], ['paid', 'Pagos']]} />
    <ErrorText>{error}</ErrorText>
    {!data && !error && <p className="st-muted">Carregando…</p>}
    {data && (data.debtors.length ? <div className="fi-debtors">
      {data.debtors.map(d => <article key={d.id} className="fi-debtor">
        <div className="fi-debtor-top"><div><strong>{d.name}</strong><small>{status === 'paid' ? `Pago em ${shortDate(d.paidAt!)}${d.paidBy ? ' · ' + d.paidBy : ''}` : `Desde ${shortDate(d.owedAt)}`}{d.fromSale && <span className="st-badge">Venda</span>}</small></div><b>{money(d.totalCents)}</b></div>
        {d.items && <div className="fi-debtor-items">{d.items.split('\n').filter(Boolean).slice(0, 4).map((l, i) => <span key={i}>{l}</span>)}</div>}
        <div className="fi-debtor-actions">
          {status === 'paid' && <button className="quiet" onClick={() => setConfirm({ debtor: d, action: 'unpay' })}>Desfazer recebimento</button>}
          {!d.fromSale && <button className="quiet ctl-danger-text" onClick={() => setConfirm({ debtor: d, action: 'cancel' })}>Remover</button>}
          {!d.fromSale && status === 'open' && <button className="primary" onClick={() => setEditing(d)}><Icon name="edit" size={16} /> Editar</button>}
          {d.fromSale && status === 'open' && <small className="st-muted">Altere ou cancele pela aba Vendas</small>}
        </div>
      </article>)}
    </div> : <div className="st-empty"><Icon name="user" size={30} /><p>{status === 'open' ? 'Ninguém devendo.' : 'Nenhum pagamento ainda.'}</p></div>)}
    {editing && <DebtorEditor debtor={editing} onClose={() => setEditing(null)} onSaved={changed} />}
    {confirm && <ConfirmDebtor {...confirm} onClose={() => setConfirm(null)} onDone={changed} />}
  </>;
}

function ConfirmDebtor({ debtor, action, onClose, onDone }: { debtor: Debtor; action: 'unpay' | 'cancel'; onClose: () => void; onDone: () => void }) {
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const unpay = action === 'unpay';
  return <Sheet title={unpay ? 'Desfazer recebimento' : 'Remover devedor'} onClose={onClose} busy={pending}>
    <p className="st-hint">{unpay
      ? <>O recebimento de <strong>{debtor.name}</strong> ({money(debtor.totalCents)}) sai do caixa e a dívida volta a ficar em aberto.</>
      : <>Remover <strong>{debtor.name}</strong> ({money(debtor.totalCents)})?{debtor.status === 'paid' ? ' O recebimento também sai do caixa.' : ''} Use só se foi cadastrado por engano.</>}</p>
    <ErrorText>{error}</ErrorText>
    <div className="st-two"><button className="quiet" onClick={onClose} disabled={pending}>Voltar</button><button className="primary fi-danger" disabled={pending} onClick={async () => {
      setPending(true); setError('');
      try { await api(`admin/debtors/${debtor.id}/${action}`, json('POST', {})); onDone(); onClose(); } catch (e) { setError(e instanceof Error ? e.message : 'Erro'); } finally { setPending(false); }
    }}>{pending ? 'Salvando…' : unpay ? 'Desfazer' : 'Remover'}</button></div>
  </Sheet>;
}

function DebtorEditor({ debtor, onClose, onSaved }: { debtor: Debtor; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(debtor.name);
  const [items, setItems] = useState(debtor.items);
  const [amount, setAmount] = useState<number | null>(debtor.totalCents);
  const [date, setDate] = useState(debtor.owedAt);
  const [notes, setNotes] = useState(debtor.notes);
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  return <Sheet title="Editar devedor" onClose={onClose} busy={pending}>
    <label className="st-field"><span>Nome</span><input value={name} onChange={e => setName(e.target.value)} maxLength={160} /></label>
    <label className="st-field"><span>Produtos</span><textarea rows={3} value={items} onChange={e => setItems(e.target.value)} maxLength={2000} /></label>
    <div className="st-field"><span>Valor total</span><MoneyInput label="Valor total" value={amount} onChange={setAmount} large /></div>
    <label className="st-field"><span>Desde</span><input type="date" value={date} min="2000-01-01" max="2100-12-31" onChange={e => e.target.value && setDate(e.target.value)} /></label>
    <label className="st-field"><span>Observação</span><input value={notes} maxLength={1000} onChange={e => setNotes(e.target.value)} placeholder="Opcional" /></label>
    <ErrorText>{error}</ErrorText>
    <button className="primary st-block" disabled={pending} onClick={async () => {
      if (!name.trim()) return setError('Informe o nome.');
      if (!amount) return setError('Informe o valor total.');
      setPending(true); setError('');
      try { await api(`admin/debtors/${debtor.id}`, json('PUT', { name: name.trim(), items: items.trim(), totalCents: amount, owedAt: date, notes: notes.trim() })); onSaved(); onClose(); }
      catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível salvar.'); } finally { setPending(false); }
    }}>{pending ? 'Salvando…' : <><Icon name="check" size={18} /> Salvar alterações</>}</button>
  </Sheet>;
}

// ---------- Produtos ----------
export function AdminProducts({ products, onChanged }: { products: Product[]; onChanged: () => void }) {
  const [search, setSearch] = useState('');
  const [removing, setRemoving] = useState<Product | null>(null);
  const list = useMemo(() => {
    const term = search.trim().toLocaleLowerCase('pt-BR');
    return products.filter(p => !term || `${p.name} ${variant(p)}`.toLocaleLowerCase('pt-BR').includes(term));
  }, [products, search]);
  return <>
    <p className="st-hint">Nome, preço, foto, tamanhos e contagem de estoque são alterados no <a className="st-link" href="/estoque?aba=produtos">Estoque</a>. Aqui você exclui produtos cadastrados por engano (sem compras nem vendas).</p>
    <label className="st-search"><Icon name="search" size={18} /><input type="search" placeholder="Buscar produto" value={search} onChange={e => setSearch(e.target.value)} aria-label="Buscar produto" /></label>
    <div className="st-list">
      {list.map(p => <div key={p.id} className="st-row st-row-static">
        <Thumb product={p} size={40} />
        <span className="st-row-info"><strong>{p.name}</strong><small>{[variant(p), `${qty(p.stock)} ${units[p.unit]}`].filter(Boolean).join(' · ')}</small></span>
        <button className="st-icon-btn ctl-danger-text" onClick={() => setRemoving(p)} aria-label={`Excluir ${p.name}`}><Icon name="close" size={18} /></button>
      </div>)}
      {!list.length && <p className="st-muted">Nenhum produto encontrado.</p>}
    </div>
    {removing && <RemoveProduct product={removing} onClose={() => setRemoving(null)} onDone={onChanged} />}
  </>;
}

function RemoveProduct({ product, onClose, onDone }: { product: Product; onClose: () => void; onDone: () => void }) {
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  return <Sheet title="Excluir produto" onClose={onClose} busy={pending}>
    <div className="st-picked"><Thumb product={product} size={44} /><div><strong>{product.name}</strong><small>{variant(product)}</small></div></div>
    <p className="st-hint">Só é possível excluir produtos sem compras nem vendas. O estoque inicial{product.stock ? ` (${qty(product.stock)} ${units[product.unit]})` : ''}, a foto e o histórico de preço são descartados. Isto não pode ser desfeito.</p>
    <ErrorText>{error}</ErrorText>
    <div className="st-two"><button className="quiet" onClick={onClose} disabled={pending}>Voltar</button><button className="primary fi-danger" disabled={pending} onClick={async () => {
      setPending(true); setError('');
      try { await api(`admin/products/${product.id}/delete`, json('POST', {})); onDone(); onClose(); } catch (e) { setError(e instanceof Error ? e.message : 'Erro'); } finally { setPending(false); }
    }}>{pending ? 'Excluindo…' : 'Excluir produto'}</button></div>
  </Sheet>;
}
