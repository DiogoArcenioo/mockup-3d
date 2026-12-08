import { redirect } from 'next/navigation';
import { requireUser } from '../../../lib/session';
import { AdminApp, type AdminTab } from '../../../components/admin/admin-app';

const tabs: AdminTab[] = ['vendas', 'compras', 'lancamentos', 'devedores', 'produtos'];
export default async function Admin({ searchParams }: { searchParams: Promise<{ aba?: string }> }) {
  const user = await requireUser();
  if (user.role !== 'admin') redirect('/inicio');
  const { aba } = await searchParams;
  return <AdminApp initialTab={tabs.includes(aba as AdminTab) ? aba as AdminTab : 'vendas'} />;
}
