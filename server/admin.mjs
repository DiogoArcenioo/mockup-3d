import { randomUUID } from 'node:crypto';
import { ValidationError, uuid, textField, dateInput, orderInput, entryInput, debtorInput } from './finance.mjs';
import { cashInput } from './cashbook.mjs';
import { actors } from './actor-pool.mjs';
import { mapEntry, entrySelect, loadOrder } from './app.mjs';

// Administração: cancelar e corrigir vendas, compras, lançamentos e devedores.
// Cada operação roda numa única transação, então estoque, caixa e relatórios mudam juntos.
// Nada é apagado de verdade: cancelados ficam marcados e o log guarda o antes e o depois.

const qtyText = v => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const actorName = () => actors.getStore()?.name ?? '';
const reasonOf = body => textField(body?.reason, 'Motivo', 300);

async function tx(pool, work) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

/** Trava os produtos sempre na mesma ordem (por id) para que operações simultâneas não se travem. */
async function lockProducts(client, ids) {
  const sorted = [...new Set(ids)].sort();
  const { rows } = await client.query(`SELECT p.*,color.name color_name,brand.name brand_name FROM forma_finance.products p
    LEFT JOIN forma_finance.product_colors color ON color.id=p.color_id LEFT JOIN forma_finance.product_brands brand ON brand.id=p.brand_id
    WHERE p.id=ANY($1::uuid[]) ORDER BY p.id FOR UPDATE OF p`, [sorted]);
  return new Map(rows.map(p => [p.id, p]));
}

/** Impede que uma correção deixe o estoque negativo (no tamanho, quando o produto usa tamanhos). */
async function assertStock(client, product, size) {
  const { rows: [b] } = await client.query(`SELECT COALESCE(sum(quantity),0) stock FROM forma_finance.stock_movements
    WHERE product_id=$1 AND (cardinality($3::varchar[])=0 OR size IS NOT DISTINCT FROM $2)`, [product.id, size ?? null, product.sizes]);
  const stock = Number(b.stock);
  if (stock < 0) throw new ValidationError(`${product.name}${size ? ' ' + size : ''} ficaria com estoque negativo (${qtyText(stock)}). Parte dessa compra já foi vendida: cancele ou corrija essas vendas, ou faça a contagem do estoque antes.`, 409);
}

/** O custo atual do produto volta a ser o do registro de custo mais recente que restou. */
async function refreshCost(client, ids) {
  const latest = '(SELECT unit_cost FROM forma_finance.product_cost_history WHERE product_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1)';
  for (const id of new Set(ids)) await client.query(`UPDATE forma_finance.products SET cost_price=${latest} WHERE id=$1 AND cost_price IS DISTINCT FROM ${latest}`, [id]);
}

/** Vendas antigas (um produto por registro) viram um pedido de um item, para serem editadas como as demais. */
async function ensureOrder(client, id) {
  const lock = () => client.query('SELECT * FROM forma_finance.sale_orders WHERE id=$1 FOR UPDATE', [id]);
  const existing = (await lock()).rows[0];
  if (existing) return existing;
  const sale = (await client.query('SELECT * FROM forma_finance.sales WHERE id=$1 AND order_id IS NULL FOR UPDATE', [id])).rows[0];
  if (!sale) throw new ValidationError('Venda não encontrada.', 404);
  const seller = (await client.query("SELECT actor_name FROM forma_finance.activity_log WHERE entity='sales' AND entity_id=$1 AND operation='INSERT' ORDER BY id LIMIT 1", [id])).rows[0];
  await client.query(`INSERT INTO forma_finance.sale_orders(id,request_id,sold_at,customer,payment_method,notes,summary,item_count,list_total_cents,total_cents,seller_name,on_credit,created_at)
    VALUES($1,$2,$3,$4,'',$5,$6,1,$7,$7,$8,false,$9)`,
    [id, randomUUID(), sale.sold_at, sale.customer, sale.notes, sale.product_name.slice(0, 200), sale.total_cents, (seller?.actor_name ?? '').slice(0, 100), sale.created_at]);
  await client.query("UPDATE forma_finance.sales SET order_id=$1,notes='' WHERE id=$1", [id]);
  return (await lock()).rows[0];
}

const debtorItems = (items, products) => items.map(i => {
  const p = products.get(i.productId);
  return `${qtyText(i.quantity)}× ${p.name}${i.size ? ' ' + i.size : ''}${p.color_name ? ' · ' + p.color_name : ''}`;
}).join('\n').slice(0, 2000);

export function registerAdmin(app, pool) {
  app.use('/api/admin', (_req, res, next) => {
    if (actors.getStore()?.role !== 'admin') return res.status(403).json({ error: 'Apenas administradores podem fazer isso.' });
    next();
  });

  // ---------- Vendas ----------
  app.post('/api/admin/orders/:id/cancel', async (req, res) => {
    const id = uuid(req.params.id), reason = reasonOf(req.body);
    const order = await tx(pool, async client => {
      const current = await ensureOrder(client, id);
      if (!current.cancelled_at) {
        const { rows: lines } = await client.query('SELECT id,product_id FROM forma_finance.sales WHERE order_id=$1', [id]);
        await lockProducts(client, lines.map(l => l.product_id));
        // Os produtos voltam ao estoque e a venda sai do caixa e dos relatórios.
        await client.query('DELETE FROM forma_finance.stock_movements WHERE sale_id=ANY($1::uuid[])', [lines.map(l => l.id)]);
        await client.query('UPDATE forma_finance.sales SET cancelled_at=now() WHERE order_id=$1', [id]);
        await client.query('UPDATE forma_finance.sale_orders SET cancelled_at=now(),cancelled_by_name=$2,cancel_reason=$3 WHERE id=$1', [id, actorName(), reason]);
        // Venda para devedor: a dívida (e o recebimento, se já pago) deixa de valer.
        await client.query("UPDATE forma_finance.debtors SET status='cancelled',paid_at=NULL,paid_by_name=NULL,paid_registered_at=NULL,updated_at=now() WHERE order_id=$1 AND status<>'cancelled'", [id]);
      }
      return loadOrder(client, id);
    });
    res.json({ order });
  });

  app.put('/api/admin/orders/:id', async (req, res) => {
    const id = uuid(req.params.id);
    const o = orderInput({ ...(req.body && typeof req.body === 'object' ? req.body : {}), requestId: randomUUID() });
    const order = await tx(pool, async client => {
      const current = await ensureOrder(client, id);
      if (current.cancelled_at) throw new ValidationError('Esta venda está cancelada e não pode ser alterada.', 409);
      const { rows: old } = await client.query('SELECT id,product_id,size,unit_cost,list_price_cents FROM forma_finance.sales WHERE order_id=$1', [id]);
      const products = await lockProducts(client, [...old.map(l => l.product_id), ...o.items.map(i => i.productId)]);
      if (o.items.some(i => !products.has(i.productId))) throw new ValidationError('Um dos produtos não foi encontrado. Atualize a tela e tente novamente.', 404);
      // Devolve ao estoque o que a venda tinha baixado; os itens são gravados de novo logo abaixo.
      await client.query('DELETE FROM forma_finance.stock_movements WHERE sale_id=ANY($1::uuid[])', [old.map(l => l.id)]);
      await client.query('DELETE FROM forma_finance.sales WHERE order_id=$1', [id]);
      const ids = [...products.keys()];
      const { rows: balances } = await client.query('SELECT product_id,size,COALESCE(sum(quantity),0) stock FROM forma_finance.stock_movements WHERE product_id=ANY($1::uuid[]) GROUP BY product_id,size', [ids]);
      const keyOf = (p, size) => p.sizes.length ? `${p.id}|${size ?? ''}` : p.id;
      const stock = new Map(), needed = new Map();
      for (const b of balances) { const k = keyOf(products.get(b.product_id), b.size); stock.set(k, (stock.get(k) || 0) + Number(b.stock)); }
      for (const item of o.items) {
        const p = products.get(item.productId);
        if (p.type !== 'resale') throw new ValidationError(`${p.name}: produto de uso e consumo não pode ser vendido.`);
        if (p.unit === 'un' && !Number.isInteger(item.quantity)) throw new ValidationError(`${p.name}: informe uma quantidade inteira.`);
        if (!p.sizes.length) item.size = null;
        else if (item.size && !p.sizes.includes(item.size)) throw new ValidationError(`${p.name}: tamanho inválido.`);
        else if (!item.size && !(stock.get(keyOf(p, null)) > 0)) throw new ValidationError(`${p.name}: escolha o tamanho.`);
        const k = keyOf(p, item.size);
        needed.set(k, Math.round(((needed.get(k) || 0) + item.quantity) * 1000) / 1000);
      }
      for (const [k, amount] of needed) {
        const available = stock.get(k) || 0;
        if (available < amount) { const [pid, size] = k.split('|'); throw new ValidationError(`Estoque insuficiente de ${products.get(pid).name}${size ? ' ' + size : ''}: há ${qtyText(available)} disponível(is), contando o que esta venda já tinha.`, 409); }
      }
      // Mantém o custo e o preço de tabela da época para os itens que continuam na venda.
      const kept = new Map();
      for (const l of old) { kept.set(`${l.product_id}|${l.size ?? ''}`, l); if (!kept.has(l.product_id)) kept.set(l.product_id, l); }
      let listTotal = 0;
      for (const item of o.items) {
        const p = products.get(item.productId), prev = kept.get(`${p.id}|${item.size ?? ''}`) ?? kept.get(p.id);
        const listPrice = prev ? prev.list_price_cents : p.sale_price_cents, cost = prev ? prev.unit_cost : p.cost_price, saleId = randomUUID();
        listTotal += Math.round((listPrice === null ? item.unitPriceCents : Number(listPrice)) * item.quantity);
        await client.query(`INSERT INTO forma_finance.sales(id,request_id,order_id,product_id,product_name,product_type,product_category,product_color,product_brand,unit,sold_at,quantity,total_cents,customer,notes,list_price_cents,unit_cost,size)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'',$15,$16,$17)`,
          [saleId, randomUUID(), id, p.id, p.name, p.type, p.category, p.color_name || '', p.brand_name || '', p.unit, o.soldAt, item.quantity, item.totalCents, o.customer, listPrice, cost, item.size]);
        await client.query(`INSERT INTO forma_finance.stock_movements(id,product_id,sale_id,kind,quantity,occurred_at,size) VALUES($1,$2,$3,'sale',$4,$5,$6)`, [randomUUID(), p.id, saleId, -item.quantity, o.soldAt, item.size]);
      }
      const first = products.get(o.items[0].productId);
      const summary = (first.name + (o.items.length > 1 ? ` +${o.items.length - 1}` : '')).slice(0, 200);
      await client.query(`UPDATE forma_finance.sale_orders SET sold_at=$2,customer=$3,payment_method=$4,notes=$5,summary=$6,item_count=$7,list_total_cents=$8,total_cents=$9,on_credit=$10,updated_at=now(),updated_by_name=$11 WHERE id=$1`,
        [id, o.soldAt, o.customer, o.paymentMethod, o.notes, summary, o.items.length, listTotal, o.totalCents, o.onCredit, actorName()]);
      // Devedor acompanha a venda: cria, atualiza ou cancela conforme a nova forma de pagamento.
      const debtor = (await client.query('SELECT id,status FROM forma_finance.debtors WHERE order_id=$1 FOR UPDATE', [id])).rows[0];
      if (o.onCredit) {
        const items = debtorItems(o.items, products);
        if (debtor) await client.query(`UPDATE forma_finance.debtors SET name=$2,items=$3,total_cents=$4,owed_at=$5,updated_at=now(),
          status=CASE WHEN status='cancelled' THEN 'open' ELSE status END WHERE id=$1`, [debtor.id, o.customer, items, o.totalCents, o.soldAt]);
        else await client.query('INSERT INTO forma_finance.debtors(id,request_id,name,items,total_cents,owed_at,order_id) VALUES($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), randomUUID(), o.customer, items, o.totalCents, o.soldAt, id]);
      } else if (debtor && debtor.status !== 'cancelled') {
        await client.query("UPDATE forma_finance.debtors SET status='cancelled',paid_at=NULL,paid_by_name=NULL,paid_registered_at=NULL,updated_at=now() WHERE id=$1", [debtor.id]);
      }
      return loadOrder(client, id);
    });
    res.json({ order });
  });

  // ---------- Compras (entradas de estoque) ----------
  app.post('/api/admin/entries/:id/cancel', async (req, res) => {
    const id = uuid(req.params.id), reason = reasonOf(req.body);
    const entry = await tx(pool, async client => {
      const current = (await client.query('SELECT * FROM forma_finance.entries WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current) throw new ValidationError('Compra não encontrada.', 404);
      if (!current.cancelled_at) {
        const product = (await lockProducts(client, [current.product_id])).get(current.product_id);
        await client.query('DELETE FROM forma_finance.stock_movements WHERE entry_id=$1', [id]);
        await assertStock(client, product, current.size);
        await client.query('DELETE FROM forma_finance.product_cost_history WHERE entry_id=$1', [id]);
        await client.query('UPDATE forma_finance.entries SET cancelled_at=now(),cancelled_by_name=$2,cancel_reason=$3 WHERE id=$1', [id, actorName(), reason]);
        await refreshCost(client, [current.product_id]);
      }
      return (await client.query(entrySelect + ' WHERE id=$1', [id])).rows[0];
    });
    res.json({ entry: mapEntry(entry) });
  });

  app.put('/api/admin/entries/:id', async (req, res) => {
    const id = uuid(req.params.id);
    const e = entryInput({ ...(req.body && typeof req.body === 'object' ? req.body : {}), requestId: randomUUID() });
    const entry = await tx(pool, async client => {
      const current = (await client.query('SELECT * FROM forma_finance.entries WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current) throw new ValidationError('Compra não encontrada.', 404);
      if (current.cancelled_at) throw new ValidationError('Esta compra está cancelada e não pode ser alterada.', 409);
      const products = await lockProducts(client, [current.product_id, e.productId]);
      const p = products.get(e.productId);
      if (!p) throw new ValidationError('Produto não encontrado.', 404);
      if (p.sizes.length && !e.size) throw new ValidationError('Escolha o tamanho.');
      if (e.size && !p.sizes.includes(e.size)) throw new ValidationError('Tamanho inválido para este produto.');
      // Trocar o produto atualiza a cópia dos dados do produto guardada na compra.
      const snapshot = current.product_id === e.productId
        ? [current.product_name, current.product_type, current.unit, current.product_category, current.product_color, current.product_brand]
        : [p.name, p.type, p.unit, p.category, p.color_name || '', p.brand_name || ''];
      const { rows: [saved] } = await client.query(`UPDATE forma_finance.entries SET product_id=$2,purchased_at=$3,packaging=$4,package_count=$5,units_per_package=$6,total_cents=$7,supplier=$8,notes=$9,size=$10,
        product_name=$11,product_type=$12,unit=$13,product_category=$14,product_color=$15,product_brand=$16,updated_at=now() WHERE id=$1 RETURNING quantity,unit_cost`,
        [id, e.productId, e.purchasedAt, e.packaging, e.packageCount, e.unitsPerPackage, e.totalCents, e.supplier, e.notes, e.size, ...snapshot]);
      await client.query('UPDATE forma_finance.stock_movements SET product_id=$2,quantity=$3,occurred_at=$4,size=$5 WHERE entry_id=$1', [id, e.productId, saved.quantity, e.purchasedAt, e.size]);
      await client.query('UPDATE forma_finance.product_cost_history SET product_id=$2,unit_cost=$3 WHERE entry_id=$1', [id, e.productId, saved.unit_cost]);
      await assertStock(client, products.get(current.product_id), current.size);
      await assertStock(client, p, e.size);
      await refreshCost(client, [current.product_id, e.productId]);
      return (await client.query(entrySelect + ' WHERE id=$1', [id])).rows[0];
    });
    res.json({ entry: mapEntry(entry) });
  });

  // ---------- Lançamentos do caixa (despesas, sócios, entradas e ajustes) ----------
  const mapTransaction = t => ({ id: t.id, kind: t.kind, occurredAt: t.occurred_at_text, amountCents: Number(t.amount_cents), description: t.description, notes: t.notes, category: t.category,
    recipientId: t.recipient_id, recipientName: t.recipient_name, createdAt: t.created_at, actorName: t.actor_name ?? '', updatedAt: t.updated_at, cancelledAt: t.cancelled_at, cancelledBy: t.cancelled_by_name, cancelReason: t.cancel_reason });
  const transactionSelect = `SELECT t.*,t.occurred_at::text occurred_at_text,a.actor_name FROM forma_finance.cash_transactions t
    LEFT JOIN LATERAL (SELECT actor_name FROM forma_finance.activity_log WHERE entity='cash_transactions' AND entity_id=t.id AND operation='INSERT' ORDER BY id LIMIT 1) a ON true`;

  app.get('/api/admin/transactions', async (req, res) => {
    const from = dateInput(req.query.from ?? '2000-01-01'), to = dateInput(req.query.to ?? '2100-12-31');
    if (from > to) throw new ValidationError('A data inicial deve ser anterior à final.');
    const page = Number(req.query.page ?? 1);
    if (!Number.isInteger(page) || page < 1 || page > 100000) throw new ValidationError('Página inválida.');
    const { rows: [count] } = await pool.query('SELECT count(*) n FROM forma_finance.cash_transactions WHERE occurred_at BETWEEN $1::date AND $2::date', [from, to]);
    const { rows } = await pool.query(transactionSelect + ' WHERE t.occurred_at BETWEEN $1::date AND $2::date ORDER BY t.occurred_at DESC,t.created_at DESC,t.id DESC LIMIT 20 OFFSET $3', [from, to, (page - 1) * 20]);
    res.json({ transactions: rows.map(mapTransaction), count: Number(count.n), page, pages: Math.ceil(Number(count.n) / 20) });
  });

  app.put('/api/admin/transactions/:id', async (req, res) => {
    const id = uuid(req.params.id);
    const saved = await tx(pool, async client => {
      const current = (await client.query('SELECT * FROM forma_finance.cash_transactions WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current) throw new ValidationError('Lançamento não encontrado.', 404);
      if (current.cancelled_at) throw new ValidationError('Este lançamento está cancelado e não pode ser alterado.', 409);
      // O tipo não muda: para trocar o tipo, cancele e registre de novo.
      const input = cashInput({ ...(req.body && typeof req.body === 'object' ? req.body : {}), kind: current.kind, requestId: randomUUID() });
      let name = null;
      if (input.recipientId) {
        const user = (await client.query('SELECT name FROM forma_auth.users WHERE id=$1 FOR SHARE', [input.recipientId])).rows[0];
        if (!user) throw new ValidationError('Selecione um usuário válido.');
        name = user.name;
      }
      await client.query('UPDATE forma_finance.cash_transactions SET occurred_at=$2,amount_cents=$3,description=$4,notes=$5,recipient_id=$6,recipient_name=$7,category=$8,updated_at=now() WHERE id=$1',
        [id, input.occurredAt, input.amountCents, input.description, input.notes, input.recipientId, name, input.category]);
      return (await client.query(transactionSelect + ' WHERE t.id=$1', [id])).rows[0];
    });
    res.json({ transaction: mapTransaction(saved) });
  });

  app.post('/api/admin/transactions/:id/cancel', async (req, res) => {
    const id = uuid(req.params.id), reason = reasonOf(req.body);
    const saved = await tx(pool, async client => {
      const current = (await client.query('SELECT cancelled_at FROM forma_finance.cash_transactions WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current) throw new ValidationError('Lançamento não encontrado.', 404);
      if (!current.cancelled_at) await client.query('UPDATE forma_finance.cash_transactions SET cancelled_at=now(),cancelled_by_name=$2,cancel_reason=$3 WHERE id=$1', [id, actorName(), reason]);
      return (await client.query(transactionSelect + ' WHERE t.id=$1', [id])).rows[0];
    });
    res.json({ transaction: mapTransaction(saved) });
  });

  // ---------- Devedores ----------
  const lockDebtor = async (client, id) => {
    const d = (await client.query('SELECT * FROM forma_finance.debtors WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!d) throw new ValidationError('Devedor não encontrado.', 404);
    return d;
  };
  app.put('/api/admin/debtors/:id', async (req, res) => {
    const id = uuid(req.params.id);
    const d = debtorInput({ ...(req.body && typeof req.body === 'object' ? req.body : {}), requestId: randomUUID() });
    await tx(pool, async client => {
      const current = await lockDebtor(client, id);
      if (current.order_id) throw new ValidationError('Este devedor veio de uma venda: altere a venda na aba Vendas.', 409);
      if (current.status === 'cancelled') throw new ValidationError('Este devedor foi removido.', 409);
      await client.query('UPDATE forma_finance.debtors SET name=$2,items=$3,total_cents=$4,owed_at=$5,notes=$6,updated_at=now() WHERE id=$1', [id, d.name, d.items, d.totalCents, d.owedAt, d.notes]);
    });
    res.json({ ok: true });
  });
  // Desfaz um recebimento registrado por engano: o valor sai do caixa e a dívida volta a ficar em aberto.
  app.post('/api/admin/debtors/:id/unpay', async (req, res) => {
    const id = uuid(req.params.id);
    await tx(pool, async client => {
      const current = await lockDebtor(client, id);
      if (current.status === 'cancelled') throw new ValidationError('Este devedor foi removido.', 409);
      if (current.status === 'paid') await client.query("UPDATE forma_finance.debtors SET status='open',paid_at=NULL,paid_by_name=NULL,paid_registered_at=NULL,updated_at=now() WHERE id=$1", [id]);
    });
    res.json({ ok: true });
  });
  app.post('/api/admin/debtors/:id/cancel', async (req, res) => {
    const id = uuid(req.params.id);
    await tx(pool, async client => {
      const current = await lockDebtor(client, id);
      if (current.order_id) throw new ValidationError('Este devedor veio de uma venda: cancele a venda na aba Vendas.', 409);
      if (current.status !== 'cancelled') await client.query("UPDATE forma_finance.debtors SET status='cancelled',paid_at=NULL,paid_by_name=NULL,paid_registered_at=NULL,updated_at=now() WHERE id=$1", [id]);
    });
    res.json({ ok: true });
  });

  // ---------- Produtos ----------
  // Só exclui produto cadastrado por engano: sem compras nem vendas (o estoque inicial é descartado).
  app.post('/api/admin/products/:id/delete', async (req, res) => {
    const id = uuid(req.params.id);
    await tx(pool, async client => {
      const product = (await lockProducts(client, [id])).get(id);
      if (!product) throw new ValidationError('Produto não encontrado.', 404);
      const used = await client.query(`SELECT (SELECT count(*) FROM forma_finance.entries WHERE product_id=$1) entries,(SELECT count(*) FROM forma_finance.sales WHERE product_id=$1) sales`, [id]);
      if (Number(used.rows[0].entries) || Number(used.rows[0].sales)) throw new ValidationError('Este produto já tem compras ou vendas (inclusive canceladas) e não pode ser excluído. Para tirar do estoque, faça a contagem zerando.', 409);
      for (const table of ['stock_movements', 'product_cost_history', 'product_sale_prices', 'product_photos']) await client.query(`DELETE FROM forma_finance.${table} WHERE product_id=$1`, [id]);
      await client.query('DELETE FROM forma_finance.products WHERE id=$1', [id]);
    });
    res.json({ ok: true });
  });
}
