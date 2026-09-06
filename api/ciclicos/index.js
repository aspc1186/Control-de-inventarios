// api/ciclicos/index.js — Inventarios Cíclicos sync across devices
const { getSQL, cors } = require('../_db');
const { randomUUID } = require('crypto');

function text(v, fallback = null) {
  if (v === undefined || v === null || v === '') return fallback;
  return String(v).trim();
}

function nowParts() {
  const d = new Date();
  return {
    fecha: d.toLocaleDateString('es-CO', { year:'numeric', month:'2-digit', day:'2-digit' }),
    hora: d.toLocaleTimeString('es-CO', { hour:'2-digit', minute:'2-digit', second:'2-digit' })
  };
}

async function ensureMovimientos(sql) {
  await sql`CREATE EXTENSION IF NOT EXISTS pgcrypto`;
  await sql`
    CREATE TABLE IF NOT EXISTS movimientos (
      id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
      tipo TEXT NOT NULL,
      sku TEXT NOT NULL,
      articulo TEXT NOT NULL,
      cantidad NUMERIC(12,2) NOT NULL,
      stock_anterior NUMERIC(12,2) NOT NULL,
      stock_resultante NUMERIC(12,2) NOT NULL,
      usuario TEXT,
      observacion TEXT,
      proveedor TEXT,
      factura TEXT,
      area TEXT,
      empresa_id TEXT,
      fecha TEXT,
      hora TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;
  await sql`ALTER TABLE movimientos ADD COLUMN IF NOT EXISTS empresa_id TEXT`;
}

async function ensureArticulosConteo(sql) {
  await sql`CREATE EXTENSION IF NOT EXISTS pgcrypto`;
  await sql`ALTER TABLE articulos ADD COLUMN IF NOT EXISTS stock_reservado NUMERIC(12,2) DEFAULT 0`;
  await sql`ALTER TABLE articulos ADD COLUMN IF NOT EXISTS empresa_id TEXT`;
  await sql`ALTER TABLE articulos ADD COLUMN IF NOT EXISTS estado TEXT DEFAULT 'Activo'`;
  await sql`ALTER TABLE articulos ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`;
}

function countEntries(conteo) {
  if (!Array.isArray(conteo)) return [];
  return conteo.map((entry) => ({
    sku: text(entry.sku || entry.codigo, '').toUpperCase(),
    producto: text(entry.producto || entry.nombre || entry.articulo, ''),
    cantidad: Number(entry.cantidad ?? entry.conteo ?? entry.stock_fisico ?? 0),
    usuario: text(entry.usuario || entry.responsable, 'Sistema'),
    ubicacion: text(entry.ubicacion, ''),
    observacion: text(entry.observacion, '')
  })).filter((entry) => entry.sku && !Number.isNaN(entry.cantidad));
}

module.exports = async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const sql = getSQL();

  // Ensure table exists
  await sql`
    CREATE TABLE IF NOT EXISTS ciclicos (
      id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
      codigo       TEXT NOT NULL,
      nombre       TEXT NOT NULL,
      tipo         TEXT DEFAULT 'CICLICO',
      fecha        TEXT,
      hora         TEXT,
      bodega       TEXT,
      responsable  TEXT,
      observacion  TEXT,
      estado       TEXT DEFAULT 'PROGRAMADO',
      creado_por   TEXT,
      creado_en    TIMESTAMPTZ DEFAULT NOW(),
      iniciado_en  TIMESTAMPTZ,
      finalizado_en TIMESTAMPTZ,
      cerrado_en   TIMESTAMPTZ,
      cancelado_en TIMESTAMPTZ,
      conteo       JSONB DEFAULT '[]',
      ubicaciones   JSONB DEFAULT '[]',
      ubic_estados  JSONB DEFAULT '{}',
      asignaciones  JSONB DEFAULT '[]',
      multi_usuario BOOLEAN DEFAULT FALSE,
      blind_mode    BOOLEAN DEFAULT TRUE,
      double_count  BOOLEAN DEFAULT FALSE,
      movement_policy TEXT DEFAULT 'LOCK_LOCATIONS',
      tolerance     NUMERIC(12,4) DEFAULT 0,
      prioridad     TEXT DEFAULT 'NORMAL',
      empresa_id    TEXT,
      updated_at   TIMESTAMPTZ DEFAULT NOW()
    )
  `.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS ubicaciones JSONB DEFAULT '[]'`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS ubic_estados JSONB DEFAULT '{}'`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS asignaciones JSONB DEFAULT '[]'`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS multi_usuario BOOLEAN DEFAULT FALSE`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS blind_mode BOOLEAN DEFAULT TRUE`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS double_count BOOLEAN DEFAULT FALSE`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS movement_policy TEXT DEFAULT 'LOCK_LOCATIONS'`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS tolerance NUMERIC(12,4) DEFAULT 0`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS prioridad TEXT DEFAULT 'NORMAL'`.catch(()=>{});
  await sql`ALTER TABLE ciclicos ADD COLUMN IF NOT EXISTS empresa_id TEXT`.catch(()=>{});

  // GET — list all
  if (req.method === 'GET') {
    try {
      const { responsable, empresa_id } = req.query;
      let rows;
      if (responsable && empresa_id && empresa_id !== '__SA__') {
        rows = await sql`
          SELECT * FROM ciclicos
          WHERE empresa_id = ${empresa_id} AND responsable = ${responsable}
          ORDER BY creado_en DESC`;
      } else if (empresa_id && empresa_id !== '__SA__') {
        rows = await sql`
          SELECT * FROM ciclicos
          WHERE empresa_id = ${empresa_id}
          ORDER BY creado_en DESC`;
      } else if (responsable) {
        rows = await sql`
          SELECT * FROM ciclicos
          WHERE responsable = ${responsable}
          ORDER BY creado_en DESC`;
      } else {
        rows = await sql`SELECT * FROM ciclicos ORDER BY creado_en DESC`;
      }
      return res.json({ data: rows, total: rows.length });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // POST — create or update
  if (req.method === 'POST') {
    const b = req.body || {};
    const action = String(req.query.action || b.action || '').toLowerCase();
    if (action === 'adjust' || action === 'cerrar-ajuste' || action === 'close-adjust') {
      if (!b.id) return res.status(400).json({ ok: false, error: 'id requerido' });
      try {
        await ensureMovimientos(sql);
        await ensureArticulosConteo(sql);
        const empresaId = text(req.query.empresa_id || b.empresa_id);
        const found = empresaId && empresaId !== '__SA__'
          ? await sql`SELECT * FROM ciclicos WHERE id=${b.id} AND empresa_id=${empresaId} LIMIT 1`
          : await sql`SELECT * FROM ciclicos WHERE id=${b.id} LIMIT 1`;
        if (!found.length) return res.status(404).json({ ok: false, error: 'conteo no encontrado' });

        const inv = found[0];
        const entries = countEntries(b.conteo || inv.conteo);
        if (!entries.length) return res.status(400).json({ ok: false, error: 'conteo sin registros' });
        const grouped = new Map();
        for (const entry of entries) {
          const prev = grouped.get(entry.sku) || { sku: entry.sku, producto: entry.producto, cantidad: 0, usuario: entry.usuario, observaciones: [] };
          prev.cantidad += Number(entry.cantidad || 0);
          if (entry.observacion) prev.observaciones.push(entry.observacion);
          grouped.set(entry.sku, prev);
        }

        const applied = [];
        const skipped = [];
        const { fecha, hora } = nowParts();
        for (const row of grouped.values()) {
          const arts = empresaId && empresaId !== '__SA__'
            ? await sql`SELECT id, sku, nombre, stock, stock_reservado, empresa_id FROM articulos WHERE sku=${row.sku} AND empresa_id=${empresaId} AND COALESCE(estado,'Activo') <> 'Inactivo' LIMIT 1`
            : await sql`SELECT id, sku, nombre, stock, stock_reservado, empresa_id FROM articulos WHERE sku=${row.sku} AND COALESCE(estado,'Activo') <> 'Inactivo' LIMIT 1`;
          if (!arts.length) {
            skipped.push({ sku: row.sku, reason: 'SKU no encontrado' });
            continue;
          }
          const art = arts[0];
          const anterior = Number(art.stock || 0);
          const contado = Number(row.cantidad || 0);
          const diff = contado - anterior;
          if (diff === 0) {
            applied.push({ sku: row.sku, stock_anterior: anterior, stock_resultante: anterior, diferencia: 0, adjusted: false });
            continue;
          }
          const updated = empresaId && empresaId !== '__SA__'
            ? await sql`UPDATE articulos SET stock=${contado}, stock_reservado=LEAST(COALESCE(stock_reservado,0), ${contado}), updated_at=NOW() WHERE sku=${row.sku} AND empresa_id=${empresaId} RETURNING sku, stock, stock_reservado`
            : await sql`UPDATE articulos SET stock=${contado}, stock_reservado=LEAST(COALESCE(stock_reservado,0), ${contado}), updated_at=NOW() WHERE sku=${row.sku} RETURNING sku, stock, stock_reservado`;
          await sql`
            INSERT INTO movimientos
              (id, tipo, sku, articulo, cantidad, stock_anterior, stock_resultante,
               usuario, observacion, proveedor, factura, area, empresa_id, fecha, hora)
            VALUES (
              ${randomUUID()}, ${diff > 0 ? 'AJUSTE_POS' : 'AJUSTE_NEG'}, ${row.sku}, ${art.nombre || row.producto || row.sku},
              ${Math.abs(diff)}, ${anterior}, ${contado}, ${row.usuario || b.usuario || b.responsable || 'Sistema'},
              ${text(b.observacion_ajuste, `Ajuste por conteo ${inv.codigo || inv.id}`) + (row.observaciones.length ? ` | ${row.observaciones.join(' | ')}` : '')},
              null, ${inv.codigo || inv.id}, 'CONTEO_CICLICO', ${empresaId || art.empresa_id || null}, ${fecha}, ${hora}
            )`;
          applied.push({ sku: row.sku, stock_anterior: anterior, stock_resultante: Number(updated[0]?.stock || contado), diferencia: diff, adjusted: true });
        }

        const nextConteo = b.conteo || inv.conteo || [];
        const rows = await sql`
          UPDATE ciclicos
          SET estado='FINALIZADO',
              conteo=${JSON.stringify(nextConteo)}::jsonb,
              cerrado_en=NOW(),
              finalizado_en=COALESCE(finalizado_en, NOW()),
              observacion=${text(b.observacion || inv.observacion, '')},
              updated_at=NOW()
          WHERE id=${b.id}
          RETURNING *`;
        return res.status(200).json({ ok: true, data: rows[0], applied, skipped, adjusted: applied.filter((x) => x.adjusted).length });
      } catch (err) {
        console.error('[ciclicos adjust]', err.message);
        return res.status(500).json({ ok: false, error: err.message });
      }
    }
    if (!b.codigo || !b.nombre) return res.status(400).json({ error: 'codigo y nombre requeridos' });
    try {
      const rows = await sql`
        INSERT INTO ciclicos
          (id, codigo, nombre, tipo, fecha, hora, bodega, responsable,
           observacion, estado, creado_por, creado_en,
           iniciado_en, finalizado_en, cerrado_en, cancelado_en, conteo,
           ubicaciones, ubic_estados, asignaciones, multi_usuario, blind_mode,
           double_count, movement_policy, tolerance, prioridad, empresa_id)
        VALUES (
          ${b.id || null}, ${b.codigo}, ${b.nombre}, ${b.tipo||'CICLICO'},
          ${b.fecha||null}, ${b.hora||null}, ${b.bodega||null}, ${b.responsable||null},
          ${b.observacion||null}, ${b.estado||'PROGRAMADO'}, ${b.creado_por||null},
          ${b.creado_en||null},
          ${b.iniciado_en||null}, ${b.finalizado_en||null},
          ${b.cerrado_en||null},  ${b.cancelado_en||null},
          ${JSON.stringify(b.conteo||[])},
          ${JSON.stringify(b.ubicaciones||[])},
          ${JSON.stringify(b.ubicEstados||b.ubic_estados||{})},
          ${JSON.stringify(b.asignaciones||b.assignments||[])},
          ${!!(b.multiUsuario||b.multi_usuario)},
          ${b.blindMode !== false && b.blind_mode !== false},
          ${!!(b.doubleCount||b.double_count)},
          ${b.movementPolicy||b.movement_policy||'LOCK_LOCATIONS'},
          ${Number(b.tolerance||b.tolerancia||0)},
          ${b.prioridad||b.priority||'NORMAL'},
          ${b.empresa_id||null}
        )
        ON CONFLICT (id) DO UPDATE SET
          nombre       = EXCLUDED.nombre,
          tipo         = EXCLUDED.tipo,
          fecha        = EXCLUDED.fecha,
          hora         = EXCLUDED.hora,
          bodega       = EXCLUDED.bodega,
          responsable  = EXCLUDED.responsable,
          observacion  = EXCLUDED.observacion,
          estado       = EXCLUDED.estado,
          iniciado_en  = EXCLUDED.iniciado_en,
          finalizado_en= EXCLUDED.finalizado_en,
          cerrado_en   = EXCLUDED.cerrado_en,
          cancelado_en = EXCLUDED.cancelado_en,
          conteo       = EXCLUDED.conteo,
          ubicaciones  = EXCLUDED.ubicaciones,
          ubic_estados = EXCLUDED.ubic_estados,
          asignaciones = EXCLUDED.asignaciones,
          multi_usuario= EXCLUDED.multi_usuario,
          blind_mode   = EXCLUDED.blind_mode,
          double_count = EXCLUDED.double_count,
          movement_policy = EXCLUDED.movement_policy,
          tolerance    = EXCLUDED.tolerance,
          prioridad    = EXCLUDED.prioridad,
          empresa_id   = EXCLUDED.empresa_id,
          updated_at   = NOW()
        RETURNING *`;
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      console.error('[ciclicos POST]', err.message);
      return res.status(500).json({ error: err.message });
    }
  }

  // DELETE
  if (req.method === 'DELETE') {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'id requerido' });
    try {
      await sql`DELETE FROM ciclicos WHERE id = ${id}`;
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  res.status(405).end();
};
