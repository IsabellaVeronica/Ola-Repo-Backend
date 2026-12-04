const { Router } = require('express');
const { pool } = require('../db/pool');
const { requireAuth, requireRole } = require('../middlewares/requireAuth');

const router = Router();

function toInt(v, def = 0) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function normEmail(v) {
  const s = String(v || '').trim().toLowerCase();
  return s || null;
}

function normPhone(v) {
  const raw = String(v || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  return digits || null;
}

function normCedula(v) {
  const raw = String(v || '').trim();
  if (!raw) return null;
  const clean = raw.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  return clean || null;
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

async function getDefaultCuentaId(client) {
  const { rows } = await client.query(
    `SELECT id_cuenta
     FROM public.cuenta
     WHERE activo = true AND eliminado = false
     ORDER BY id_cuenta
     LIMIT 1`
  );
  return rows[0]?.id_cuenta || null;
}

async function safeRegisterVentaFinance(client, { venta, lines, pagos, actorId, tipoVenta, fecha = null }) {
  try {
    const costoTotal = round2(lines.reduce((s, l) => s + (l.costo || 0) * l.cantidad, 0));
    const utilidadBruta = round2(Number(venta.total) - costoTotal);

    await client.query(
      `INSERT INTO public.venta_finanzas
         (id_venta, ingreso_total, costo_total, utilidad_bruta, created_at, updated_at)
       VALUES ($1, $2, $3, $4, COALESCE($5::timestamp, NOW()), COALESCE($5::timestamp, NOW()))
       ON CONFLICT (id_venta)
       DO UPDATE SET
         ingreso_total = EXCLUDED.ingreso_total,
         costo_total = EXCLUDED.costo_total,
         utilidad_bruta = EXCLUDED.utilidad_bruta,
         updated_at = NOW()`,
      [venta.id_venta, Number(venta.total), costoTotal, utilidadBruta, fecha]
    );

    let listPagos = pagos;
    const actualTipo = tipoVenta || venta.tipo_venta || 'contado';
    console.log('DEBUG VENTA IN FINANCE:', { id: venta.id_venta, tipo_db: venta.tipo_venta, tipo_param: tipoVenta, actualTipo });
    const isContado = actualTipo === 'contado';

    if (!listPagos || listPagos.length === 0) {
      if (isContado) {
        const idCuenta = await getDefaultCuentaId(client);
        if (idCuenta) {
          listPagos = [{
            id_cuenta: idCuenta,
            moneda_pago: 'USD',
            tasa_cambio: 1.0000,
            monto_real: Number(venta.total),
            monto_usd: Number(venta.total)
          }];
        } else {
          return;
        }
      } else {
        listPagos = [];
      }
    }

    const totalPagadoUsd = round2(listPagos.reduce((sum, p) => sum + Number(p.monto_usd), 0));
    
    if (isContado && Math.abs(totalPagadoUsd - Number(venta.total)) > 0.01) {
      throw httpError(400, `El monto total de los pagos ($${totalPagadoUsd}) no coincide con el total de la venta ($${venta.total})`);
    }
    
    if (!isContado && totalPagadoUsd > Number(venta.total) + 0.01) {
        throw httpError(400, `El monto total de los pagos ($${totalPagadoUsd}) no puede ser mayor al total de la venta ($${venta.total})`);
    }

    for (const pago of listPagos) {
      const idCuenta = toInt(pago.id_cuenta, 0);
      const valUsd = Number(pago.monto_usd);
      const rate = Number(pago.tasa_cambio || 1.0);
      const montoReal = Number(pago.monto_real || round2(valUsd * rate));

      if (!idCuenta) throw httpError(400, 'id_cuenta es requerido en cada pago');

      const { rows: cRows } = await client.query(
        `SELECT id_cuenta, saldo::float AS saldo, nombre, moneda, activo FROM public.cuenta WHERE id_cuenta = $1 AND eliminado = false FOR UPDATE`,
        [idCuenta]
      );
      if (cRows.length === 0) {
        throw httpError(404, `La cuenta con id ${idCuenta} no existe o fue eliminada`);
      }
      const cuenta = cRows[0];
      if (!cuenta.activo) {
        throw httpError(400, `La cuenta "${cuenta.nombre}" está desactivada`);
      }

      const nuevoSaldo = +(cuenta.saldo + montoReal).toFixed(2);

      await client.query(
        `UPDATE public.cuenta SET saldo = $2, updated_at = NOW() WHERE id_cuenta = $1`,
        [idCuenta, nuevoSaldo]
      );

      const idPedido = venta.id_pedido || null;

      await client.query(
        `INSERT INTO public.transaccion_caja (id_cuenta, tipo, monto_usd, tasa_cambio, monto_real, concepto, id_pedido, id_usuario, created_at)
         VALUES ($1, 'ingreso', $2, $3, $4, $5, $6, $7, COALESCE($8::timestamp, NOW()))`,
        [
          idCuenta,
          valUsd,
          rate,
          montoReal,
          `Cobro de venta #${venta.id_venta} - Pago en ${pago.moneda_pago || cuenta.moneda}`,
          idPedido,
          actorId || null,
          fecha
        ]
      );
    }
  } catch (err) {
    if (err?.code === '42P01') {
      console.warn('Modulo dinero no inicializado. Se omite registro financiero automático.');
      return;
    }
    throw err;
  }
}

async function safeRegisterVentaAnulacionFinance(client, { venta, actorId }) {
  try {
    const { rows: txs } = await client.query(
      `SELECT id_cuenta, monto_usd::float AS monto_usd, tasa_cambio::float AS tasa_cambio, monto_real::float AS monto_real, concepto
       FROM public.transaccion_caja
       WHERE concepto ~ ('venta #' || $1 || '([^0-9]|$)')
         AND tipo = 'ingreso'
         AND COALESCE(anulado, false) = false`,
      [String(venta.id_venta)]
    );

    let listTxs = txs;
    if (listTxs.length === 0) {
      const idCuenta = await getDefaultCuentaId(client);
      if (!idCuenta) return;
      listTxs = [{
        id_cuenta: idCuenta,
        monto_usd: Number(venta.total),
        tasa_cambio: 1.0,
        monto_real: Number(venta.total),
        concepto: `Cobro automático por venta #${venta.id_venta}`
      }];
    }

    for (const tx of listTxs) {
      const idCuenta = tx.id_cuenta;
      const valUsd = tx.monto_usd;
      const rate = tx.tasa_cambio;
      const montoReal = tx.monto_real;

      const { rows: cRows } = await client.query(
        `SELECT id_cuenta, saldo::float AS saldo, nombre FROM public.cuenta WHERE id_cuenta = $1 FOR UPDATE`,
        [idCuenta]
      );
      if (cRows.length > 0) {
        const cuenta = cRows[0];
        const nuevoSaldo = +(cuenta.saldo - montoReal).toFixed(2);

        await client.query(
          `UPDATE public.cuenta SET saldo = $2, updated_at = NOW() WHERE id_cuenta = $1`,
          [idCuenta, nuevoSaldo]
        );

        const idPedido = venta.id_pedido || null;

        await client.query(
          `INSERT INTO public.transaccion_caja (id_cuenta, tipo, monto_usd, tasa_cambio, monto_real, concepto, id_pedido, id_usuario)
           VALUES ($1, 'egreso', $2, $3, $4, $5, $6, $7)`,
          [
            idCuenta,
            valUsd,
            rate,
            montoReal,
            `Salida por anulación de venta #${venta.id_venta} (Reverso de: ${tx.concepto})`,
            idPedido,
            actorId || null
          ]
        );
      }
    }
  } catch (err) {
    if (err?.code === '42P01') {
      console.warn('Modulo dinero no inicializado. Se omite reverso financiero de anulación.');
      return;
    }
    throw err;
  }
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw httpError(400, 'items es requerido y no puede estar vacío');
  }

  const byVariante = new Map();
  for (let i = 0; i < items.length; i++) {
    const raw = items[i] || {};
    const idRaw = raw.id_variante_producto ?? raw.id_variante ?? raw.id;
    const id = toInt(idRaw, 0);
    const qty = toInt(raw.cantidad, 0);

    if (!id) throw httpError(400, `Item ${i + 1}: id_variante_producto inválido`);
    if (!qty || qty <= 0) throw httpError(400, `Item ${i + 1}: cantidad inválida`);

    byVariante.set(id, (byVariante.get(id) || 0) + qty);
  }

  return [...byVariante.entries()].map(([id_variante_producto, cantidad]) => ({ id_variante_producto, cantidad }));
}

async function upsertClienteByCedula(db, { cedula, nombre, email, telefono }) {
  const cedulaNorm = normCedula(cedula);
  const nombreLimpio = String(nombre || '').trim();
  const emailNorm = normEmail(email);
  const telefonoNorm = normPhone(telefono);

  if (!cedulaNorm) throw httpError(400, 'cliente_cedula es requerido');
  if (!nombreLimpio) throw httpError(400, 'cliente_nombre es requerido');

  try {
    await db.query(
      `INSERT INTO public.cliente (cedula, nombre, telefono, email)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (cedula)
       DO UPDATE SET
         nombre = EXCLUDED.nombre,
         telefono = EXCLUDED.telefono,
         email = EXCLUDED.email,
         updated_at = NOW()`,
      [cedulaNorm, nombreLimpio, telefonoNorm, emailNorm]
    );
  } catch (e) {
    if (e?.code === '23505') {
      throw httpError(409, 'El teléfono o email ya están registrados en otro cliente');
    }
    throw e;
  }

  return {
    cedula: cedulaNorm,
    nombre: nombreLimpio,
    email: emailNorm,
    telefono: telefonoNorm
  };
}

async function loadLockedVariant(client, idVariante) {
  await client.query(
    `INSERT INTO public.inventario (id_variante_producto, stock)
     VALUES ($1, 0)
     ON CONFLICT (id_variante_producto) DO NOTHING`,
    [idVariante]
  );

  const { rows } = await client.query(
    `SELECT
       vp.id_variante_producto,
       vp.id_producto,
       vp.sku,
       vp.precio_lista::numeric AS precio_lista,
       vp.costo::numeric AS costo,
       vp.activo AS variante_activa,
       p.activo AS producto_activo,
       p.nombre AS nombre_producto,
       COALESCE(inv.stock, 0)::int AS stock,
       COALESCE(
         (
           SELECT ip.url
           FROM public.imagen_producto ip
           WHERE ip.id_producto = p.id_producto
             AND ip.id_variante_producto = vp.id_variante_producto
             AND ip.activo = true
           ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
           LIMIT 1
         ),
         (
           SELECT ip.url
           FROM public.imagen_producto ip
           WHERE ip.id_producto = p.id_producto
             AND ip.id_variante_producto IS NULL
             AND ip.activo = true
           ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
           LIMIT 1
         ),
         (
           SELECT ip.url
           FROM public.imagen_producto ip
           WHERE ip.id_producto = p.id_producto
             AND ip.activo = true
           ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
           LIMIT 1
         )
       ) AS imagen_url
     FROM public.variante_producto vp
     JOIN public.producto p ON p.id_producto = vp.id_producto
     JOIN public.inventario inv ON inv.id_variante_producto = vp.id_variante_producto
     WHERE vp.id_variante_producto = $1
     FOR UPDATE`,
    [idVariante]
  );

  return rows[0] || null;
}

async function createVentaTx(client, {
  actorId,
  idPedido = null,
  cliente,
  items,
  pagos = [],
  metodoPago = null,
  referenciaPago = null,
  observacion = null,
  tipoVenta = 'contado',
  source = 'directa',
  fecha = null
}) {
  const normalizedItems = normalizeItems(items);
  const variantes = new Map();

  for (const item of normalizedItems) {
    const row = await loadLockedVariant(client, item.id_variante_producto);
    if (!row) throw httpError(404, `Variante ${item.id_variante_producto} no existe`);
    if (row.variante_activa === false || row.producto_activo === false) {
      throw httpError(400, `Variante ${item.id_variante_producto} o su producto está inactivo`);
    }
    if (row.precio_lista == null) {
      throw httpError(400, `Variante ${item.id_variante_producto} no tiene precio_lista`);
    }
    variantes.set(item.id_variante_producto, row);
  }

  for (const item of normalizedItems) {
    const v = variantes.get(item.id_variante_producto);
    if (v.stock < item.cantidad) {
      throw httpError(409, `Stock insuficiente en variante ${item.id_variante_producto} (disp: ${v.stock})`);
    }
  }

  const c = await upsertClienteByCedula(client, cliente);

  const lines = [];
  let total = 0;
  for (const item of normalizedItems) {
    const v = variantes.get(item.id_variante_producto);
    const price = Number(v.precio_lista);
    const subtotal = round2(price * item.cantidad);
    total = round2(total + subtotal);

    lines.push({
      id_variante_producto: item.id_variante_producto,
      id_producto: v.id_producto,
      nombre_producto: v.nombre_producto,
      sku: v.sku,
      cantidad: item.cantidad,
      precio_unitario: price,
      subtotal,
      costo: v.costo == null ? null : Number(v.costo),
      imagen_url: v.imagen_url || null
    });
  }

  let met = metodoPago;
  let ref = referenciaPago;
  if (pagos && pagos.length > 0) {
    met = pagos.map(p => p.moneda_pago || 'USD').join('+');
    ref = pagos.map(p => p.referencia_pago || '').filter(Boolean).join(', ') || null;
  }

  let totalPagado = 0;
  if (!pagos || pagos.length === 0) {
      if (tipoVenta === 'contado') totalPagado = total;
  } else {
      totalPagado = round2(pagos.reduce((sum, p) => sum + Number(p.monto_usd), 0));
  }

  let estadoPago = 'pagado';
  if (tipoVenta !== 'contado') {
      estadoPago = (totalPagado >= total) ? 'pagado' : (totalPagado > 0 ? 'parcial' : 'pendiente');
  }
  let estadoEntrega = (tipoVenta === 'apartado') ? 'pendiente' : 'entregado';

  const { rows: ventaRows } = await client.query(
    `INSERT INTO public.venta
       (id_pedido, cedula_cliente, cliente_nombre, cliente_email, cliente_telefono, estado,
        metodo_pago, referencia_pago, observacion, total, id_usuario, tipo_venta, total_pagado, estado_pago, estado_entrega, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'concretada', $6, $7, $8, $9, $10, $11, $12, $13, $14, COALESCE($15::timestamp, NOW()), COALESCE($15::timestamp, NOW()))
     RETURNING id_venta, id_pedido, cedula_cliente, cliente_nombre, cliente_email, cliente_telefono,
               estado, metodo_pago, referencia_pago, observacion, total::float AS total, id_usuario,
               tipo_venta, total_pagado::float AS total_pagado, estado_pago, estado_entrega,
               created_at, updated_at`,
    [
      idPedido,
      c.cedula,
      c.nombre,
      c.email,
      c.telefono,
      met || null,
      ref || null,
      observacion || null,
      total,
      actorId || null,
      tipoVenta,
      totalPagado,
      estadoPago,
      estadoEntrega,
      fecha
    ]
  );
  const venta = ventaRows[0];

  for (const line of lines) {
    await client.query(
      `INSERT INTO public.venta_item
         (id_venta, id_variante_producto, nombre_producto, sku, cantidad, precio_unitario, subtotal)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        venta.id_venta,
        line.id_variante_producto,
        line.nombre_producto,
        line.sku,
        line.cantidad,
        line.precio_unitario,
        line.subtotal
      ]
    );

    await client.query(
      `UPDATE public.inventario
          SET stock = stock - $2,
              updated_at = NOW()
        WHERE id_variante_producto = $1`,
      [line.id_variante_producto, line.cantidad]
    );

    await client.query(
      `INSERT INTO public.movimiento_inventario
         (id_variante_producto, tipo, cantidad, motivo, ref_externa, costo_unitario, id_usuario, created_at)
       VALUES ($1, 'salida', $2, $3, $4, $5, $6, COALESCE($7::timestamp, NOW()))`,
      [
        line.id_variante_producto,
        line.cantidad,
        `Venta #${venta.id_venta}`,
        `VTA-${venta.id_venta}`,
        line.costo,
        actorId || null,
        fecha
      ]
    );
  }

  if (idPedido) {
    await client.query(
      `UPDATE public.pedido
          SET estado = 'concretado',
              updated_at = NOW()
        WHERE id_pedido = $1`,
      [idPedido]
    );
  }

  await safeRegisterVentaFinance(client, {
    venta,
    lines,
    pagos,
    actorId,
    tipoVenta,
    fecha
  });

  await client.query(
    `INSERT INTO public.auditoria (actor_id, target_pedido_id, target_tipo, action, payload, created_at)
     VALUES ($1, $2, 'venta', 'VENTA_CREAR', $3::jsonb, COALESCE($4::timestamp, NOW()))`,
    [
      actorId || null,
      idPedido,
      JSON.stringify({
        id_venta: venta.id_venta,
        source,
        total,
        items: lines.map(l => ({
          id_variante_producto: l.id_variante_producto,
          cantidad: l.cantidad,
          precio_unitario: l.precio_unitario,
          subtotal: l.subtotal
        }))
      }),
      fecha
    ]
  );

  return {
    ...venta,
    items: lines
  };
}

/**
 * POST /api/ventas
 * Crea venta directa y descuenta inventario.
 */
router.post('/ventas', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const {
      items,
      cliente_cedula,
      cedula,
      cliente_nombre,
      cliente_email,
      cliente_telefono,
      metodo_pago,
      referencia_pago,
      observacion,
      pagos,
      tipo_venta,
      fecha
    } = req.body || {};

    await client.query('BEGIN');

    const venta = await createVentaTx(client, {
      actorId: req.user.id || req.user.sub,
      cliente: {
        cedula: cliente_cedula ?? cedula,
        nombre: cliente_nombre,
        email: cliente_email,
        telefono: cliente_telefono
      },
      items,
      pagos,
      metodoPago: metodo_pago,
      referenciaPago: referencia_pago,
      observacion,
      tipoVenta: tipo_venta,
      source: 'directa',
      fecha
    });

    await client.query('COMMIT');
    res.status(201).json({ message: 'Venta creada', venta });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { }
    if (err.status) return res.status(err.status).json({ message: err.message });
    if (err.code === '23505') return res.status(409).json({ message: 'Conflicto de unicidad al crear venta' });
    next(err);
  } finally {
    client.release();
  }
});

/**
 * POST /api/ventas/from-pedido/:id
 * Convierte pedido a venta y descuenta inventario.
 */
router.post('/ventas/from-pedido/:id', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const idPedido = toInt(req.params.id, 0);
    if (!idPedido) return res.status(400).json({ message: 'id_pedido inválido' });

    await client.query('BEGIN');

    const { rows: existingVenta } = await client.query(
      `SELECT id_venta FROM public.venta WHERE id_pedido = $1 LIMIT 1`,
      [idPedido]
    );
    if (existingVenta.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        message: 'Este pedido ya fue convertido a venta',
        id_venta: existingVenta[0].id_venta
      });
    }

    const { rows: pedidos } = await client.query(
      `SELECT id_pedido, cedula_cliente, cliente_nombre, cliente_email, cliente_telefono, observacion, estado
       FROM public.pedido
       WHERE id_pedido = $1
       FOR UPDATE`,
      [idPedido]
    );
    if (!pedidos.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Pedido no encontrado' });
    }
    const pedido = pedidos[0];
    if (pedido.estado === 'cancelado') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'No se puede convertir un pedido cancelado' });
    }

    const { rows: pedidoItems } = await client.query(
      `SELECT id_variante_producto, cantidad
       FROM public.pedido_item
       WHERE id_pedido = $1
       ORDER BY id_pedido_item`,
      [idPedido]
    );
    if (!pedidoItems.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'El pedido no tiene items' });
    }

    const venta = await createVentaTx(client, {
      actorId: req.user.id || req.user.sub,
      idPedido,
      cliente: {
        cedula: pedido.cedula_cliente,
        nombre: pedido.cliente_nombre,
        email: pedido.cliente_email,
        telefono: pedido.cliente_telefono
      },
      items: pedidoItems,
      pagos: req.body?.pagos || [],
      metodoPago: req.body?.metodo_pago || null,
      referenciaPago: req.body?.referencia_pago || null,
      observacion: req.body?.observacion || pedido.observacion || null,
      tipoVenta: req.body?.tipo_venta || 'contado',
      source: 'pedido'
    });

    await client.query('COMMIT');
    res.status(201).json({ message: 'Pedido convertido a venta', venta });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { }
    if (err.status) return res.status(err.status).json({ message: err.message });
    if (err.code === '23505') return res.status(409).json({ message: 'Este pedido ya tiene una venta asociada' });
    next(err);
  } finally {
    client.release();
  }
});

/**
 * GET /api/ventas
 * Listado de ventas.
 */
router.get('/ventas', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  try {
    const estado = String(req.query.estado || '').trim();
    const tipo_venta = String(req.query.tipo_venta || '').trim();
    const estado_pago = String(req.query.estado_pago || '').trim();
    const estado_entrega = String(req.query.estado_entrega || '').trim();
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const search = String(req.query.search || '').trim();
    const page = Math.max(1, toInt(req.query.page, 1));
    const limit = Math.min(100, Math.max(1, toInt(req.query.limit, 20)));
    const offset = (page - 1) * limit;

    const conds = [];
    const params = [];
    let i = 1;

    console.log("DEBUG GET VENTAS REQ QUERY:", req.query);

    if (estado) { conds.push(`v.estado = $${i++}`); params.push(estado); }
    if (tipo_venta) { conds.push(`v.tipo_venta = $${i++}`); params.push(tipo_venta); }
    if (estado_pago) { conds.push(`v.estado_pago = $${i++}`); params.push(estado_pago); }
    if (estado_entrega) { conds.push(`v.estado_entrega = $${i++}`); params.push(estado_entrega); }
    if (from) { conds.push(`v.created_at >= $${i++}::timestamptz`); params.push(from); }
    if (to) { conds.push(`v.created_at < ($${i++}::timestamptz + INTERVAL '1 day')`); params.push(to); }
    if (search) {
      conds.push(`(v.cliente_nombre ILIKE $${i} OR v.cliente_email ILIKE $${i} OR v.cedula_cliente ILIKE $${i} OR COALESCE(v.referencia_pago, '') ILIKE $${i})`);
      params.push(`%${search}%`);
      i++;
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

    const { rows: t } = await pool.query(
      `SELECT COUNT(*)::int AS total FROM public.venta v ${where}`,
      params
    );
    const total = t[0]?.total || 0;

    const { rows } = await pool.query(
      `SELECT
         v.id_venta,
         v.id_pedido,
         v.cedula_cliente,
         v.cliente_nombre,
         v.cliente_email,
         v.cliente_telefono,
         v.estado,
         v.metodo_pago,
         v.referencia_pago,
         v.total::float AS total,
         v.id_usuario,
         v.tipo_venta,
         v.total_pagado::float AS total_pagado,
         v.estado_pago,
         v.estado_entrega,
         u.nombre AS usuario_nombre,
         COALESCE((SELECT SUM(vi.cantidad)::int FROM public.venta_item vi WHERE vi.id_venta = v.id_venta), 0) AS total_items,
         v.created_at,
         v.updated_at
       FROM public.venta v
       LEFT JOIN public.usuario u ON u.id_usuario = v.id_usuario
       ${where}
       ORDER BY v.created_at DESC
       LIMIT ${limit} OFFSET ${offset}`,
      params
    );

    res.json({ data: rows, page, limit, total });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/ventas/catalogo
 * Lista variantes vendibles con stock, precio e imagen.
 */
router.get('/ventas/catalogo', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const page = Math.max(1, toInt(req.query.page, 1));
    const limit = Math.min(1000, Math.max(1, toInt(req.query.limit, 20)));
    const offset = (page - 1) * limit;
    const includeNoStock = String(req.query.include_no_stock || '').toLowerCase() === 'true';

    const conds = [
      `p.eliminado = false`,
      `p.activo = true`,
      `vp.activo = true`
    ];
    const params = [];
    let i = 1;

    if (q) {
      conds.push(`(p.nombre ILIKE $${i} OR COALESCE(vp.sku, '') ILIKE $${i})`);
      params.push(`%${q}%`);
      i++;
    }

    if (!includeNoStock) {
      conds.push(`COALESCE(inv.stock, 0) > 0`);
    }

    const where = `WHERE ${conds.join(' AND ')}`;

    const { rows: t } = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM public.variante_producto vp
       JOIN public.producto p ON p.id_producto = vp.id_producto
       LEFT JOIN public.inventario inv ON inv.id_variante_producto = vp.id_variante_producto
       ${where}`,
      params
    );
    const total = t[0]?.total || 0;

    const { rows } = await pool.query(
      `SELECT
         vp.id_variante_producto,
         vp.id_producto,
         p.nombre AS nombre_producto,
         vp.sku,
         vp.atributos_json,
         vp.precio_lista::float AS precio_lista,
         COALESCE(inv.stock, 0)::int AS stock,
         COALESCE(
           (
             SELECT ip.url
             FROM public.imagen_producto ip
             WHERE ip.id_producto = p.id_producto
               AND ip.id_variante_producto = vp.id_variante_producto
               AND ip.activo = true
             ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
             LIMIT 1
           ),
           (
             SELECT ip.url
             FROM public.imagen_producto ip
             WHERE ip.id_producto = p.id_producto
               AND ip.id_variante_producto IS NULL
               AND ip.activo = true
             ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
             LIMIT 1
           ),
           (
             SELECT ip.url
             FROM public.imagen_producto ip
             WHERE ip.id_producto = p.id_producto
               AND ip.activo = true
             ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
             LIMIT 1
           )
         ) AS imagen_url
       FROM public.variante_producto vp
       JOIN public.producto p ON p.id_producto = vp.id_producto
       LEFT JOIN public.inventario inv ON inv.id_variante_producto = vp.id_variante_producto
       ${where}
       ORDER BY p.nombre ASC, vp.id_variante_producto ASC
       LIMIT ${limit} OFFSET ${offset}`,
      params
    );

    res.json({ data: rows, page, limit, total });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/ventas/:id
 * Detalle de una venta.
 */
router.get('/ventas/:id', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  try {
    const idVenta = toInt(req.params.id, 0);
    if (!idVenta) return res.status(400).json({ message: 'id_venta inválido' });

    const { rows: head } = await pool.query(
      `SELECT
         v.id_venta,
         v.id_pedido,
         v.cedula_cliente,
         v.cliente_nombre,
         v.cliente_email,
         v.cliente_telefono,
         v.estado,
         v.metodo_pago,
         v.referencia_pago,
         v.observacion,
         v.total::float AS total,
         v.id_usuario,
         v.tipo_venta,
         v.total_pagado::float AS total_pagado,
         v.estado_pago,
         v.estado_entrega,
         u.nombre AS usuario_nombre,
         v.created_at,
         v.updated_at
       FROM public.venta v
       LEFT JOIN public.usuario u ON u.id_usuario = v.id_usuario
       WHERE v.id_venta = $1`,
      [idVenta]
    );
    if (!head.length) return res.status(404).json({ message: 'Venta no encontrada' });

    let { rows: items } = await pool.query(
      `SELECT
         vi.id_venta_item,
         vi.id_variante_producto,
         vi.nombre_producto,
         vi.sku,
         vi.cantidad,
         vi.precio_unitario::float AS precio_unitario,
         vi.subtotal::float AS subtotal,
         COALESCE(vp.costo, 0)::float AS costo_unitario,
         COALESCE(
           (
             SELECT ip.url
             FROM public.imagen_producto ip
             JOIN public.variante_producto vp2 ON vp2.id_variante_producto = vi.id_variante_producto
             WHERE ip.id_producto = vp2.id_producto
               AND ip.id_variante_producto = vi.id_variante_producto
               AND ip.activo = true
             ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
             LIMIT 1
           ),
           (
             SELECT ip.url
             FROM public.imagen_producto ip
             JOIN public.variante_producto vp2 ON vp2.id_variante_producto = vi.id_variante_producto
             WHERE ip.id_producto = vp2.id_producto
               AND ip.id_variante_producto IS NULL
               AND ip.activo = true
             ORDER BY ip.es_principal DESC, ip.id_imagen_producto ASC
             LIMIT 1
           )
         ) AS imagen_url
       FROM public.venta_item vi
       LEFT JOIN public.variante_producto vp ON vp.id_variante_producto = vi.id_variante_producto
       WHERE vi.id_venta = $1
       ORDER BY vi.id_venta_item`,
      [idVenta]
    );

    // Fallback: Si no existen items en venta_item pero la venta proviene de un pedido (id_pedido), buscar en pedido_item
    if ((!items || items.length === 0) && head[0].id_pedido) {
      const { rows: pedidoItems } = await pool.query(
        `SELECT
           pi.id_pedido_item AS id_venta_item,
           pi.id_variante_producto,
           pi.nombre_producto,
           pi.sku,
           pi.cantidad,
           pi.precio_unitario::float AS precio_unitario,
           pi.subtotal::float AS subtotal,
           COALESCE(vp.costo, 0)::float AS costo_unitario
         FROM public.pedido_item pi
         LEFT JOIN public.variante_producto vp ON vp.id_variante_producto = pi.id_variante_producto
         WHERE pi.id_pedido = $1
         ORDER BY pi.id_pedido_item`,
        [head[0].id_pedido]
      );
      items = pedidoItems;
    }

    const { rows: pagos } = await pool.query(
      `SELECT t.id_transaccion, t.monto_usd, t.monto_real, t.tasa_cambio, t.concepto, c.nombre AS cuenta_nombre, c.moneda AS moneda_pago, t.created_at
       FROM public.transaccion_caja t
       JOIN public.cuenta c ON c.id_cuenta = t.id_cuenta
       WHERE t.tipo = 'ingreso'
         AND COALESCE(t.anulado, false) = false
         AND t.concepto ~ ('venta #' || $1 || '([^0-9]|$)')
       ORDER BY t.created_at ASC`,
      [String(idVenta)]
    );

    res.json({ ...head[0], items, pagos });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/ventas/:id/anular
 * Revierte stock y anula venta.
 */
router.patch('/ventas/:id/anular', requireAuth, requireRole('admin', 'manager'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const idVenta = toInt(req.params.id, 0);
    if (!idVenta) return res.status(400).json({ message: 'id_venta inválido' });

    await client.query('BEGIN');

    const { rows: ventas } = await client.query(
      `SELECT id_venta, id_pedido, estado, total, metodo_pago
       FROM public.venta
       WHERE id_venta = $1
       FOR UPDATE`,
      [idVenta]
    );
    if (!ventas.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Venta no encontrada' });
    }
    const venta = ventas[0];
    if (venta.estado === 'anulada') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'La venta ya está anulada' });
    }

    const { rows: items } = await client.query(
      `SELECT
         vi.id_variante_producto,
         vi.cantidad,
         vp.costo::numeric AS costo_actual
       FROM public.venta_item vi
       LEFT JOIN public.variante_producto vp ON vp.id_variante_producto = vi.id_variante_producto
       WHERE vi.id_venta = $1
       ORDER BY vi.id_venta_item`,
      [idVenta]
    );
    if (!items.length) throw httpError(400, 'La venta no tiene items para anular');

    for (const item of items) {
      await client.query(
        `INSERT INTO public.inventario (id_variante_producto, stock)
         VALUES ($1, 0)
         ON CONFLICT (id_variante_producto) DO NOTHING`,
        [item.id_variante_producto]
      );

      await client.query(
        `SELECT id_variante_producto
         FROM public.inventario
         WHERE id_variante_producto = $1
         FOR UPDATE`,
        [item.id_variante_producto]
      );

      await client.query(
        `UPDATE public.inventario
            SET stock = stock + $2,
                updated_at = NOW()
          WHERE id_variante_producto = $1`,
        [item.id_variante_producto, item.cantidad]
      );

      await client.query(
        `INSERT INTO public.movimiento_inventario
           (id_variante_producto, tipo, cantidad, motivo, ref_externa, costo_unitario, id_usuario)
         VALUES ($1, 'entrada', $2, $3, $4, $5, $6)`,
        [
          item.id_variante_producto,
          item.cantidad,
          `Anulación de venta #${idVenta}`,
          `ANUL-VTA-${idVenta}`,
          item.costo_actual == null ? null : Number(item.costo_actual),
          req.user.id || req.user.sub
        ]
      );
    }

    await client.query(
      `UPDATE public.venta
          SET estado = 'anulada',
              updated_at = NOW()
        WHERE id_venta = $1`,
      [idVenta]
    );

    await safeRegisterVentaAnulacionFinance(client, {
      venta,
      actorId: req.user.id || req.user.sub
    });

    if (venta.id_pedido) {
      await client.query(
        `UPDATE public.pedido
            SET estado = 'cancelado',
                updated_at = NOW()
          WHERE id_pedido = $1`,
        [venta.id_pedido]
      );
    }

    await client.query(
      `INSERT INTO public.auditoria (actor_id, target_pedido_id, target_tipo, action, payload, created_at)
       VALUES ($1, $2, 'venta', 'VENTA_ANULAR', $3::jsonb, NOW())`,
      [
        req.user.id || req.user.sub,
        venta.id_pedido || null,
        JSON.stringify({ id_venta: idVenta, motivo: req.body?.motivo || null })
      ]
    );

    await client.query('COMMIT');
    res.json({ message: 'Venta anulada correctamente', id_venta: idVenta });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { }
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  } finally {
    client.release();
  }
});

/**
 * POST /api/ventas/:id/abonos
 * Registra un abono a una venta (Crédito o Apartado).
 */
router.post('/ventas/:id/abonos', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const idVenta = toInt(req.params.id, 0);
    if (!idVenta) return res.status(400).json({ message: 'id_venta inválido' });

    const { pagos } = req.body || {};
    if (!pagos || !pagos.length) return res.status(400).json({ message: 'Se requiere al menos un pago' });

    await client.query('BEGIN');

    const { rows: ventas } = await client.query(
      `SELECT id_venta, estado, total, total_pagado, tipo_venta, id_pedido
       FROM public.venta
       WHERE id_venta = $1
       FOR UPDATE`,
      [idVenta]
    );
    if (!ventas.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Venta no encontrada' });
    }
    const venta = ventas[0];
    if (venta.estado === 'anulada') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'La venta está anulada' });
    }

    const pagoTotalAbono = round2(pagos.reduce((sum, p) => sum + Number(p.monto_usd), 0));
    if (pagoTotalAbono <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'El abono debe ser mayor a 0' });
    }

    const nuevoTotalPagado = round2(Number(venta.total_pagado) + pagoTotalAbono);
    if (nuevoTotalPagado > Number(venta.total) + 0.01) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'El abono excede el saldo pendiente' });
    }

    // Process payments
    const actorId = req.user.id || req.user.sub;
    for (const pago of pagos) {
      const idCuenta = toInt(pago.id_cuenta, 0);
      const valUsd = Number(pago.monto_usd);
      const rate = Number(pago.tasa_cambio || 1.0);
      const montoReal = Number(pago.monto_real || round2(valUsd * rate));

      if (!idCuenta) throw httpError(400, 'id_cuenta es requerido en cada pago');

      const { rows: cRows } = await client.query(
        `SELECT id_cuenta, saldo::float AS saldo, nombre, moneda, activo FROM public.cuenta WHERE id_cuenta = $1 AND eliminado = false FOR UPDATE`,
        [idCuenta]
      );
      if (cRows.length === 0) throw httpError(404, `La cuenta con id ${idCuenta} no existe`);
      if (!cRows[0].activo) throw httpError(400, `La cuenta está desactivada`);

      const nuevoSaldo = +(cRows[0].saldo + montoReal).toFixed(2);
      await client.query(`UPDATE public.cuenta SET saldo = $2, updated_at = NOW() WHERE id_cuenta = $1`, [idCuenta, nuevoSaldo]);

      await client.query(
        `INSERT INTO public.transaccion_caja (id_cuenta, tipo, monto_usd, tasa_cambio, monto_real, concepto, id_pedido, id_usuario)
         VALUES ($1, 'ingreso', $2, $3, $4, $5, $6, $7)`,
        [
          idCuenta, valUsd, rate, montoReal,
          `Abono a venta #${venta.id_venta} - Pago en ${pago.moneda_pago || cRows[0].moneda}`,
          venta.id_pedido, actorId || null
        ]
      );
    }

    const estadoPago = (nuevoTotalPagado >= Number(venta.total)) ? 'pagado' : 'parcial';

    await client.query(
      `UPDATE public.venta
       SET total_pagado = $1, estado_pago = $2, updated_at = NOW()
       WHERE id_venta = $3`,
      [nuevoTotalPagado, estadoPago, idVenta]
    );

    await client.query(
      `INSERT INTO public.auditoria (actor_id, target_pedido_id, target_tipo, action, payload, created_at)
       VALUES ($1, $2, 'venta', 'VENTA_ABONO', $3::jsonb, NOW())`,
      [actorId || null, venta.id_pedido, JSON.stringify({ id_venta: idVenta, monto_usd: pagoTotalAbono, nuevo_total_pagado: nuevoTotalPagado })]
    );

    await client.query('COMMIT');
    res.json({ message: 'Abono registrado', total_pagado: nuevoTotalPagado, estado_pago: estadoPago });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { }
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  } finally {
    client.release();
  }
});

/**
 * POST /api/ventas/:id/entregar
 * Marca una venta (Apartado) como entregada.
 */
router.post('/ventas/:id/entregar', requireAuth, requireRole('admin', 'manager', 'vendedor'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const idVenta = toInt(req.params.id, 0);
    if (!idVenta) return res.status(400).json({ message: 'id_venta inválido' });

    await client.query('BEGIN');

    const { rows: ventas } = await client.query(
      `SELECT id_venta, estado, tipo_venta, estado_entrega, estado_pago, id_pedido
       FROM public.venta
       WHERE id_venta = $1
       FOR UPDATE`,
      [idVenta]
    );
    if (!ventas.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Venta no encontrada' });
    }
    const venta = ventas[0];
    if (venta.estado === 'anulada') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'La venta está anulada' });
    }
    if (venta.estado_entrega === 'entregado') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'La venta ya ha sido entregada' });
    }
    if (venta.estado_pago !== 'pagado') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'No se puede entregar un apartado sin haber pagado el total' });
    }

    await client.query(
      `UPDATE public.venta
       SET estado_entrega = 'entregado', updated_at = NOW()
       WHERE id_venta = $1`,
      [idVenta]
    );

    await client.query(
      `INSERT INTO public.auditoria (actor_id, target_pedido_id, target_tipo, action, payload, created_at)
       VALUES ($1, $2, 'venta', 'VENTA_ENTREGAR', $3::jsonb, NOW())`,
      [req.user.id || req.user.sub, venta.id_pedido, JSON.stringify({ id_venta: idVenta })]
    );

    await client.query('COMMIT');
    res.json({ message: 'Venta marcada como entregada', estado_entrega: 'entregado' });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { }
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  } finally {
    client.release();
  }
});

module.exports = router;
