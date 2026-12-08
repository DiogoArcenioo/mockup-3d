'use client';
import { useCallback, useEffect, useState } from 'react';
import { Icon } from '../icons';
import { api, type Product } from '../store/lib';
import { AdminOrders } from './orders';
import { AdminEntries } from './entries';
import { AdminDebtors, AdminProducts, AdminTransactions } from './money';
import '../store/store.css';
import '../finance/finance.css';
import './admin.css';

export type AdminTab = 'vendas' | 'compras' | 'lancamentos' | 'devedores' | 'produtos';
const tabs: [AdminTab, string, string][] = [['vendas', 'Vendas', 'cart'], ['compras', 'Compras', 'box'], ['lancamentos', 'Lançamentos', 'wallet'], ['devedores', 'Devedores', 'user'], ['produtos', 'Produtos', 'tag']];

export function AdminApp({ initialTab }: { initialTab: AdminTab }) {
  const [tab, setTab] = useState<AdminTab>(initialTab);
  const [products, setProducts] = useState<Product[] | null>(null);
  const [error, setError] = useState('');
  const loadProducts = useCallback(() => { api<{ products: Product[] }>('products').then(d => { setProducts(d.products); setError(''); }).catch(e => setError(e.message)); }, []);
  useEffect(loadProducts, [loadProducts]);
  function select(next: AdminTab) { setTab(next); try { history.replaceState(null, '', `/admin?aba=${next}`); } catch { /* ignore */ } }

  return <main className="app-content st-page ctl-page">
    <div className="eyebrow page-eyebrow">ADMINISTRAÇÃO</div>
    <h1 className="page-title">Corrigir e cancelar.</h1>
    <p className="page-description ctl-intro">Cada alteração atualiza o estoque e o financeiro na hora. Nada é apagado: o que for cancelado continua visível aqui e tudo fica registrado no Log do sistema com seu nome.</p>
    <nav className="st-tabs ctl-tabs" aria-label="Administração">
      {tabs.map(([id, label, icon]) => <button key={id} aria-pressed={tab === id} onClick={() => select(id)}><Icon name={icon} size={18} /><span>{label}</span></button>)}
    </nav>
    {error && <div className="st-error" role="alert">{error} <button className="quiet" onClick={loadProducts}>Tentar de novo</button></div>}
    {tab === 'lancamentos' && <AdminTransactions onChanged={() => {}} />}
    {tab === 'devedores' && <AdminDebtors onChanged={() => {}} />}
    {tab !== 'lancamentos' && tab !== 'devedores' && !products && !error && <p className="st-muted">Carregando…</p>}
    {products && tab === 'vendas' && <AdminOrders products={products} onChanged={loadProducts} />}
    {products && tab === 'compras' && <AdminEntries products={products} onChanged={loadProducts} />}
    {products && tab === 'produtos' && <AdminProducts products={products} onChanged={loadProducts} />}
  </main>;
}
