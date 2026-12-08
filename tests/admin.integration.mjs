import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { readFile } from 'node:fs/promises';
import { createApp } from '../server/app.mjs';
import { createPool } from '../server/db.mjs';

// Tudo roda dentro de uma transação revertida no final: nenhum dado fica no banco.
test('administração: cancelar e corrigir vendas, compras, lançamentos e devedores mantendo estoque e caixa', async () => {
  const pool = createPool(), client = await pool.connect(); let server;
  try {
    await client.query('BEGIN');
    for (const file of ['../server/schema.sql', '../apps/api/src/schema.sql', '../server/cashbook-schema.sql']) await client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    const admin = { id: randomUUID(), name: 'Admin teste revertido', role: 'admin' }, staff = { id: randomUUID(), name: 'Equipe teste revertido', role: 'user' };
    for (const u of [admin, staff]) await client.query(`INSERT INTO forma_auth.users(id,name,login,password_hash,role) VALUES($1,$2,$3,'test-disabled',$4)`, [u.id, u.name, 'adm-' + randomUUID().slice(0, 30), u.role]);
    let n = 0;
    const wrapper = { async query(sql, values) {
      if (sql === 'BEGIN') return client.query(`SAVEPOINT r${++n}`);
      if (sql === 'COMMIT') return client.query(`RELEASE SAVEPOINT r${n--}`);
      if (sql === 'ROLLBACK') { await client.query(`ROLLBACK TO SAVEPOINT r${n}`); return client.query(`RELEASE SAVEPOINT r${n--}`); }
      return client.query(sql, values);
    }, release() {} };
    const db = { connect: async () => wrapper, async query(...args) { await client.query('SAVEPOINT q'); try { const r = await client.query(...args); await client.query('RELEASE SAVEPOINT q'); return r; } catch (e) { await client.query('ROLLBACK TO SAVEPOINT q'); throw e; } } };
    const app = express(); app.use((req, _res, next) => { req.actor = req.headers['x-test-staff'] ? staff : admin; next(); }); app.use(createApp(db, { static: false, externalAuth: true }));
    server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const request = async (path, method = 'GET', body, headers = {}) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/` + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, data: await r.json() };
    };
    const ok = async (...args) => { const r = await request(...args); assert.ok(r.status < 300, `${args[1] ?? 'GET'} ${args[0]}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
    const product = async id => (await ok('products')).products.find(p => p.id === id);
    const range = 'finance/statement?from=2090-01-01&to=2090-01-31';
    const before = (await ok(range)).totals;
    const cash = async () => { const t = (await ok(range)).totals; return { in: t.income - before.income, out: t.outgoing - before.outgoing }; };

    const mug = (await ok('products', 'POST', { name: 'ADMIN TEST ' + randomUUID(), type: 'resale', category: 'mug', unit: 'un', salePriceCents: 2500 })).product;
    const shirt = (await ok('products', 'POST', { name: 'ADMIN SHIRT ' + randomUUID(), type: 'resale', category: 'tshirt', unit: 'un', sizes: ['P', 'M'] })).product;
    const mugEntry = (await ok('entries', 'POST', { requestId: randomUUID(), productId: mug.id, purchasedAt: '2090-01-02', packaging: 'unit', packageCount: 10, unitsPerPackage: 1, totalCents: 4000 })).entry;
    const shirtEntry = (await ok('entries', 'POST', { requestId: randomUUID(), productId: shirt.id, size: 'M', purchasedAt: '2090-01-02', packaging: 'unit', packageCount: 2, unitsPerPackage: 1, totalCents: 3000 })).entry;
    const { order } = await ok('orders', 'POST', { requestId: randomUUID(), soldAt: '2090-01-03', customer: 'Cliente A', paymentMethod: 'pix', items: [{ productId: mug.id, quantity: 2, unitPriceCents: 2500 }] });
    assert.equal((await product(mug.id)).stock, 8);
    assert.deepEqual(await cash(), { in: 5000, out: 7000 });

    // Só administradores.
    assert.equal((await request(`admin/orders/${order.id}/cancel`, 'POST', {}, { 'x-test-staff': '1' })).status, 403);

    // Alterar itens, produto, tamanho, quantidade e valor.
    const edit = { soldAt: '2090-01-04', customer: 'Cliente B', paymentMethod: 'card', items: [{ productId: mug.id, quantity: 3, unitPriceCents: 2000 }, { productId: shirt.id, size: 'M', quantity: 1, unitPriceCents: 3000 }] };
    let edited = (await ok(`admin/orders/${order.id}`, 'PUT', edit)).order;
    assert.equal(edited.totalCents, 9000); assert.equal(edited.customer, 'Cliente B'); assert.equal(edited.items.length, 2); assert.ok(edited.updatedAt);
    assert.equal((await product(mug.id)).stock, 7);
    assert.equal((await product(shirt.id)).sizeStock.M, 1);
    assert.deepEqual(await cash(), { in: 9000, out: 7000 });
    assert.equal(edited.items.find(i => i.productId === mug.id).listPriceCents, 2500, 'preço de tabela da época é mantido');

    // Sem estoque suficiente: nada muda.
    const tooMuch = await request(`admin/orders/${order.id}`, 'PUT', { ...edit, items: [{ productId: shirt.id, size: 'M', quantity: 3, unitPriceCents: 3000 }] });
    assert.equal(tooMuch.status, 409);
    assert.equal((await product(mug.id)).stock, 7);
    assert.equal((await product(shirt.id)).sizeStock.M, 1);

    // Virar venda para devedor, receber, desfazer o recebimento e voltar a ser à vista.
    edited = (await ok(`admin/orders/${order.id}`, 'PUT', { ...edit, onCredit: true })).order;
    assert.equal(edited.onCredit, true); assert.equal(edited.debtorStatus, 'open');
    assert.deepEqual(await cash(), { in: 0, out: 7000 });
    const debtor = (await ok('finance/debtors')).debtors.find(d => d.name === 'Cliente B' && d.fromSale);
    await ok(`finance/debtors/${debtor.id}/pay`, 'POST', { paidAt: '2090-01-05' });
    assert.deepEqual(await cash(), { in: 9000, out: 7000 });
    await ok(`admin/debtors/${debtor.id}/unpay`, 'POST', {});
    assert.deepEqual(await cash(), { in: 0, out: 7000 });
    assert.equal((await request(`admin/debtors/${debtor.id}`, 'PUT', { name: 'X', totalCents: 100 })).status, 409, 'devedor de venda é alterado pela venda');
    edited = (await ok(`admin/orders/${order.id}`, 'PUT', edit)).order;
    assert.equal(edited.debtorStatus, 'cancelled');
    assert.deepEqual(await cash(), { in: 9000, out: 7000 });

    // Cancelar a venda devolve o estoque e tira do caixa e dos relatórios.
    const cancelled = (await ok(`admin/orders/${order.id}/cancel`, 'POST', { reason: 'Cliente desistiu' })).order;
    assert.ok(cancelled.cancelledAt); assert.equal(cancelled.cancelReason, 'Cliente desistiu'); assert.equal(cancelled.cancelledBy, admin.name);
    assert.equal((await product(mug.id)).stock, 10);
    assert.equal((await product(shirt.id)).sizeStock.M, 2);
    assert.deepEqual(await cash(), { in: 0, out: 7000 });
    assert.ok(!(await ok('orders?from=2090-01-01&to=2090-01-31')).orders.some(o => o.id === order.id), 'lista comum esconde canceladas');
    const all = await ok('orders?from=2090-01-01&to=2090-01-31&status=all');
    assert.ok(all.orders.some(o => o.id === order.id && o.cancelledAt)); assert.equal(all.totalCents, 0);
    assert.equal((await ok('finance/report?from=2090-01-01&to=2090-01-31')).sales.count, 0);
    assert.equal((await request(`admin/orders/${order.id}`, 'PUT', edit)).status, 409);
    assert.equal((await ok(`admin/orders/${order.id}/cancel`, 'POST', {})).order.cancelReason, 'Cliente desistiu', 'cancelar de novo não muda nada');

    // Compra: não cancela se o estoque já foi vendido.
    const big = (await ok('orders', 'POST', { requestId: randomUUID(), soldAt: '2090-01-06', customer: 'Cliente C', items: [{ productId: mug.id, quantity: 9, unitPriceCents: 1000 }] })).order;
    assert.equal((await request(`admin/entries/${mugEntry.id}/cancel`, 'POST', {})).status, 409);
    assert.equal((await product(mug.id)).stock, 1);
    await ok(`admin/orders/${big.id}/cancel`, 'POST', {});
    const cancelledEntry = (await ok(`admin/entries/${mugEntry.id}/cancel`, 'POST', { reason: 'Lançada em dobro' })).entry;
    assert.ok(cancelledEntry.cancelledAt);
    assert.equal((await product(mug.id)).stock, 0);
    assert.equal((await product(mug.id)).averageCost, null);
    assert.deepEqual(await cash(), { in: 0, out: 3000 });
    assert.ok(!(await ok(`entries?productId=${mug.id}`)).entries.length);
    assert.equal((await ok(`entries?productId=${mug.id}&status=all`)).entries.length, 1);
    assert.equal((await request(`entries?productId=${mug.id}&status=all`, 'GET', undefined, { 'x-test-staff': '1' })).data.entries.length, 0);

    // Compra: alterar quantidade, valor e produto (o estoque e o custo acompanham).
    let entry = (await ok(`admin/entries/${shirtEntry.id}`, 'PUT', { productId: shirt.id, size: 'P', purchasedAt: '2090-01-07', packaging: 'unit', packageCount: 5, unitsPerPackage: 1, totalCents: 5000 })).entry;
    assert.equal(entry.quantity, 5); assert.equal(entry.size, 'P');
    let s = await product(shirt.id);
    assert.equal(s.sizeStock.P, 5); assert.equal(s.sizeStock.M ?? 0, 0); assert.equal(s.costPrice, 10);
    assert.deepEqual(await cash(), { in: 0, out: 5000 });
    entry = (await ok(`admin/entries/${shirtEntry.id}`, 'PUT', { productId: mug.id, purchasedAt: '2090-01-07', packaging: 'box', packageCount: 2, unitsPerPackage: 6, totalCents: 6000 })).entry;
    assert.equal(entry.productName, mug.name); assert.equal(entry.quantity, 12);
    assert.equal((await product(mug.id)).stock, 12); assert.equal((await product(mug.id)).costPrice, 5);
    assert.equal((await product(shirt.id)).stock, 0);

    // Lançamentos: alterar e cancelar.
    const expense = (await ok('finance/transactions', 'POST', { requestId: randomUUID(), kind: 'expense', occurredAt: '2090-01-08', amountCents: -1500, description: 'Frete teste', category: 'Frete' })).id;
    assert.deepEqual(await cash(), { in: 0, out: 7500 });
    const t = (await ok(`admin/transactions/${expense}`, 'PUT', { occurredAt: '2090-01-09', amountCents: -2000, description: 'Frete corrigido', category: 'Frete' })).transaction;
    assert.equal(t.amountCents, -2000); assert.equal(t.kind, 'expense');
    assert.deepEqual(await cash(), { in: 0, out: 8000 });
    assert.equal((await request(`admin/transactions/${expense}`, 'PUT', { occurredAt: '2090-01-09', amountCents: 2000, description: 'x' })).status, 400, 'despesa não vira entrada');
    await ok(`admin/transactions/${expense}/cancel`, 'POST', { reason: 'Erro' });
    assert.deepEqual(await cash(), { in: 0, out: 6000 });
    assert.ok((await ok('admin/transactions?from=2090-01-01&to=2090-01-31')).transactions.find(x => x.id === expense).cancelledAt);

    // Venda antiga (um produto por registro) também pode ser cancelada.
    const legacy = (await ok('sales', 'POST', { requestId: randomUUID(), productId: mug.id, soldAt: '2090-01-10', quantity: 2, totalCents: 3000 })).sale;
    assert.equal((await product(mug.id)).stock, 10);
    await ok(`admin/orders/${legacy.id}/cancel`, 'POST', {});
    assert.equal((await product(mug.id)).stock, 12);
    assert.deepEqual(await cash(), { in: 0, out: 6000 });

    // Devedor manual: alterar e remover mesmo depois de pago.
    const manual = (await ok('finance/debtors', 'POST', { requestId: randomUUID(), name: 'Devedor teste', totalCents: 1000, owedAt: '2090-01-11' })).debtor;
    await ok(`admin/debtors/${manual.id}`, 'PUT', { name: 'Devedor corrigido', totalCents: 1200, owedAt: '2090-01-11' });
    await ok(`finance/debtors/${manual.id}/pay`, 'POST', { paidAt: '2090-01-12' });
    assert.deepEqual(await cash(), { in: 1200, out: 6000 });
    await ok(`admin/debtors/${manual.id}/cancel`, 'POST', {});
    assert.deepEqual(await cash(), { in: 0, out: 6000 });

    // Produto: exclui só o que não tem compras nem vendas.
    assert.equal((await request(`admin/products/${mug.id}/delete`, 'POST', {})).status, 409);
    const spare = (await ok('products', 'POST', { name: 'ADMIN SPARE ' + randomUUID(), type: 'resale', category: 'mug', unit: 'un', initialStock: 3, salePriceCents: 100 })).product;
    await ok(`admin/products/${spare.id}/delete`, 'POST', {});
    assert.equal(await product(spare.id), undefined);

    // O log mostra o que o administrador fez.
    const titles = (await ok('finance/log?days=1')).events.filter(e => e.actor === admin.name).map(e => e.title);
    for (const title of ['Venda alterada', 'Venda cancelada', 'Compra cancelada', 'Compra alterada', 'Lançamento alterado', 'Lançamento cancelado', 'Recebimento desfeito', 'Devedor alterado', 'Produto excluído']) assert.ok(titles.includes(title), 'log sem: ' + title);
  } finally {
    await new Promise(r => server ? server.close(r) : r());
    await client.query('ROLLBACK').catch(() => {}); client.release(); await pool.end();
  }
});
