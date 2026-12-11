'use strict';
// Promociones por tienda del sistema de ventas (Inventario → Promociones, tablas
// `promociones` + `promocion_tienda`, migración 2026_10_23 allá). Las programa un
// supervisor: qué se rebaja (el producto entero, una opción `config_id` o una
// tela/medida `variante_id`), en qué tiendas, cuánto y de qué fecha a qué fecha.
//
// La cuenta es la misma de Promocion::precioCon y utils/promociones.js de la app:
//   porcentaje → valor = 15 (15 % menos) · monto → le quita $valor · precio → queda en $valor
// y si a un producto le aplican dos, gana la más concreta (la de la opción o la tela, o
// la "sin opciones" cuando se vende sin ninguna); entre dos del mismo nivel, la que más
// rebaja. Igual que promoParaItem de la app.
//
// Desde 2026-10-28 una promoción puede llevar varios productos (tabla
// `promocion_productos`): db.js la reparte, una entrada por producto o versión, con
// `sin_versiones` = true cuando es solo para el producto sin opciones ni tela.
//
// Decisiones del dueño (2026-10-20):
//   - Elena vende por redes, que no es ninguna tienda: ofrece TODAS las vigentes y dice
//     en qué tiendas corren.
//   - Solo para lo que está en EXISTENCIA, igual que el 5 %. Desde 2026-12-10 cada
//     promoción dice a qué aplica (`aplica_a`, ver aplicaPara): existencia (lo de
//     siempre, y lo que se asume sin la columna), una pieza puntual con cupo, todo, o
//     solo para fabricar. Las mismas reglas que Nueva orden y el servidor.
//   - El 5 % por efectivo/transferencia se SUMA, calculado sobre el precio de promoción
//     (como el descuento condicionado de Nueva orden).
//
// `producto.promociones` lo llena db.js con las encendidas que no han terminado; aquí se
// filtran por la fecha de hoy en Bogotá, así no hay que recargar a medianoche.

const fechas = require('./fechas');

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function hoyIso() {
  return fechas.iso(fechas.hoy());
}

function vigentes(producto, hoy = hoyIso()) {
  return (producto?.promociones ?? []).filter(p =>
    p.fecha_inicio <= hoy && p.fecha_fin >= hoy);
}

function esConcreta(promo) {
  return Boolean(promo.config_id || promo.variante_id);
}

// Cuánto queda una unidad que valía `lista`. Nunca menos de 0 ni más de `lista`.
function precioCon(promo, lista) {
  const l = Number(lista) || 0;
  const v = Number(promo?.valor) || 0;
  let queda = l;
  if (promo?.tipo === 'porcentaje') queda = l - Math.round(l * v / 100);
  else if (promo?.tipo === 'monto') queda = l - v;
  else if (promo?.tipo === 'precio') queda = Math.min(l, v);
  return Math.max(0, Math.min(l, Math.round(queda)));
}

// La variante del producto a la que apunta la promoción (null = el producto entero).
function varianteDe(producto, promo) {
  const vs = producto?.variantes ?? [];
  if (promo.config_id) return vs.find(v => Number(v.configId) === Number(promo.config_id)) ?? null;
  if (promo.variante_id) return vs.find(v => Number(v.varianteId) === Number(promo.variante_id)) ?? null;
  return null;
}

// Precio de lista de lo que se rebaja, como Promocion::precioDeLista: el de la opción o
// la tela si tiene uno propio, si no el del producto.
function precioDeLista(producto, promo) {
  const base = Number(String(producto?.precio ?? 0).replace(/[^0-9]/g, '')) || 0;
  const v = varianteDe(producto, promo);
  return v && v.precioPropio !== false && Number(v.precio) > 0 ? Number(v.precio) : base;
}

function enExistencia(producto) {
  return Number(producto?.existencias) > 0;
}

// ¿A qué aplica? (sistema de ventas, 2026-12-10: columna `promociones.aplica_a`). Cada
// promoción lo dice; antes el agente daba todas por "solo existencia" (decisión del
// 2026-10-20), y sin la columna sigue siendo así.
//   existencia → lo que está fabricado y libre en alguna tienda o en la fábrica;
//   pieza      → una pieza puntual de una tienda, con cupo: al venderse deja de aplicar;
//   todo       → en existencia y sobre pedido;
//   fabricar   → solo sobre pedido.
const ALCANCES = ['existencia', 'pieza', 'todo', 'fabricar'];
function alcanceDe(promo) {
  return ALCANCES.includes(promo?.aplica_a) ? promo.aplica_a : 'existencia';
}
function cupoAgotado(promo) {
  return promo?.cupo != null && Number(promo.cupo_restante ?? promo.cupo) <= 0;
}

// ¿Le sirve a este producto tal como lo vende Elena (de existencia si hay, si no sobre
// pedido)? { aplica, nota }: la nota le dice al modelo por qué no, para que no la ofrezca.
function aplicaPara(promo, producto) {
  const existe = enExistencia(producto);
  switch (alcanceDe(promo)) {
    case 'todo':
      return { aplica: true };
    case 'fabricar':
      return existe
        ? { aplica: false, nota: 'Esta promoción es solo para lo que se manda a fabricar sobre pedido, y este producto está en existencia: NO la ofrezcas como si aplicara. Si el cliente quiere uno fabricado, que el asesor le confirme.' }
        : { aplica: true };
    case 'pieza':
      if (cupoAgotado(promo)) return { aplica: false, nota: 'La pieza que estaba en promoción ya se vendió: NO la ofrezcas.' };
      return existe
        ? { aplica: true }
        : { aplica: false, nota: 'Es para una pieza puntual que ya no aparece en existencia: NO la ofrezcas; si pregunta, que el asesor confirme.' };
    default:
      return existe
        ? { aplica: true }
        : { aplica: false, nota: 'La promoción es solo para lo que está en existencia: hoy este producto se fabrica sobre pedido, así que NO aplica. No la ofrezcas como si aplicara.' };
  }
}

// "solo para lo que está en existencia", "una sola pieza, en Unicentro (queda 1)"…
function textoAlcance(promo) {
  switch (alcanceDe(promo)) {
    case 'pieza': {
      const n = promo.cupo != null ? Number(promo.cupo_restante ?? promo.cupo) : null;
      const donde = promo.tienda_origen ? `, en ${promo.tienda_origen}` : '';
      const quedan = n != null ? ` (${n === 1 ? 'queda 1' : `quedan ${n}`})` : '';
      return `pieza puntual${donde}${quedan}`;
    }
    case 'todo':     return 'en existencia y también sobre pedido';
    case 'fabricar': return 'solo sobre pedido (para fabricar)';
    default:         return 'solo para lo que está en existencia';
  }
}

// La promoción que le toca a una versión del producto (la variante elegida, o null para
// el producto sin opción) y su precio. Entre las que le tocan se prefiere una que aplique
// (y entre ellas la pieza puntual, como en Nueva orden); si ninguna aplica se devuelve la
// mejor con `aplica` = false y su `nota`.
function promoPara(producto, variante = null, { hoy } = {}) {
  const lista = vigentes(producto, hoy);
  if (!lista.length) return null;
  const concretas = variante
    ? lista.filter(p =>
        (p.config_id && Number(p.config_id) === Number(variante.configId)) ||
        (p.variante_id && Number(p.variante_id) === Number(variante.varianteId)))
    : lista.filter(p => p.sin_versiones);
  const generales = lista.filter(p => !esConcreta(p) && !p.sin_versiones);
  const nivel = concretas.length ? concretas : generales;
  if (!nivel.length) return null;
  const precioLista = variante && variante.precioPropio !== false && Number(variante.precio) > 0
    ? Number(variante.precio)
    : precioDeLista(producto, { });
  const aplicables = nivel.filter(p => aplicaPara(p, producto).aplica);
  const piezas = aplicables.filter(p => alcanceDe(p) === 'pieza');
  const candidatas = piezas.length ? piezas : (aplicables.length ? aplicables : nivel);
  const mejor = candidatas.reduce((a, b) => precioCon(b, precioLista) < precioCon(a, precioLista) ? b : a);
  const { aplica, nota } = aplicaPara(mejor, producto);
  return { promo: mejor, precioLista, precioPromo: precioCon(mejor, precioLista), aplica, ...(nota && { nota }) };
}

function textoRebaja(promo) {
  const v = Number(promo?.valor) || 0;
  const pesos = n => '$' + Math.round(n).toLocaleString('es-CO');
  if (promo?.tipo === 'porcentaje') return `−${Number.isInteger(v) ? v : v.toFixed(1)} %`;
  if (promo?.tipo === 'monto') return `−${pesos(v)}`;
  return `a ${pesos(v)}`;
}

function textoHasta(fecha) {
  const [, m, d] = String(fecha ?? '').slice(0, 10).split('-').map(Number);
  return m ? `${d} de ${MESES[m - 1]}` : '';
}

function textoTiendas(promo) {
  const t = promo?.tiendas ?? [];
  return t.length > 1 ? `${t.slice(0, -1).join(', ')} y ${t[t.length - 1]}` : (t[0] ?? '');
}

// Todas las promociones vigentes del producto, listas para la respuesta de una
// herramienta (regla 9: lo que depende de la base no va en el prompt).
function resumenPromociones(producto, { hoy } = {}) {
  return vigentes(producto, hoy).map(p => {
    const lista = precioDeLista(producto, p);
    const version = varianteDe(producto, p)?.etiqueta ?? null;
    const { aplica, nota } = aplicaPara(p, producto);
    return {
      ...(p.nombre && { nombre: p.nombre }),
      version: version ?? (p.sin_versiones ? 'sin opciones ni tela' : 'todas las versiones'),
      rebaja: textoRebaja(p),
      precio_lista: lista,
      precio_promocion: precioCon(p, lista),
      tiendas: textoTiendas(p),
      hasta: textoHasta(p.fecha_fin),
      aplica_a: textoAlcance(p),
      // Cuántas hay para esta promoción (dueño, 2026-12-11: "tenemos esta promoción en
      // existencia y hay tantas"). No dice de qué color/tela: eso lo confirma el asesor.
      ...(aplica && alcanceDe(p) !== 'fabricar' && enExistencia(producto) && { en_existencia: Number(producto.existencias) }),
      ...(p.detalle && { detalle: p.detalle }),
      aplica,
      ...(nota && { nota }),
    };
  });
}

// Una línea de texto, para el canal que arma la ficha en texto (Instagram).
function lineaPromocion(r) {
  return `PROMOCIÓN${r.nombre ? ` "${r.nombre}"` : ''} (${r.version}; ${r.aplica_a}) ${r.rebaja}: queda en $${r.precio_promocion.toLocaleString('es-CO')} (precio de lista $${r.precio_lista.toLocaleString('es-CO')}) en ${r.tiendas}, hasta el ${r.hasta}.${r.en_existencia ? ` Hay ${r.en_existencia} en existencia.` : ''}${r.detalle ? ` ${r.detalle}.` : ''}${r.nota ? ` ${r.nota}` : ''}`;
}

// Las promociones que aplican HOY a una lista de productos (los de una categoría), para
// decirlas junto con el catálogo sin que el cliente pregunte. Solo las que aplican: lo que
// se fabrica no lleva promoción. `max` productos como mucho, para no soltar una lista.
function promocionesDeProductos(productos, { hoy, max = 6 } = {}) {
  const lineas = [];
  for (const p of productos ?? []) {
    const aplicables = resumenPromociones(p, { hoy }).filter(r => r.aplica);
    if (aplicables.length) lineas.push(`${p.nombre}: ${aplicables.map(lineaPromocion).join(' ')}`);
    if (lineas.length >= max) break;
  }
  return lineas;
}

// Reparte las promociones por producto. `rows`: una fila por promoción (con sus tiendas en
// "A|B"); `objetivos`: las filas de `promocion_productos` de esas promociones, o null si la
// tabla no existe (base de antes del 2026-10-28). Una promoción de 5 productos queda en los
// 5; una de "solo algunas versiones", una entrada por versión. Si no hay tabla, o una
// promoción no tiene filas en ella, se usan las columnas viejas (el primer producto).
function repartirPorProducto(rows, objetivos) {
  const porPromo = new Map();
  for (const o of objetivos ?? []) {
    if (!porPromo.has(o.promocion_id)) porPromo.set(o.promocion_id, []);
    porPromo.get(o.promocion_id).push(o);
  }
  const mapa = new Map();
  for (const r of rows ?? []) {
    const filas = porPromo.get(r.id)
      ?? (r.producto_id ? [{ producto_id: r.producto_id, config_id: r.config_id, variante_id: r.variante_id }] : []);
    for (const o of filas) {
      const productoId = Number(o.producto_id);
      if (!mapa.has(productoId)) mapa.set(productoId, []);
      mapa.get(productoId).push({
        id: r.id, nombre: r.nombre || null,
        config_id: o.config_id ?? null, variante_id: o.variante_id ?? null,
        sin_versiones: Boolean(Number(o.sin_versiones ?? 0)),
        tipo: r.tipo, valor: Number(r.valor) || 0,
        fecha_inicio: r.fecha_inicio, fecha_fin: r.fecha_fin,
        tiendas: String(r.tiendas ?? '').split('|').filter(Boolean),
        // A qué aplica (sin la columna: solo existencia, lo de antes).
        aplica_a: r.aplica_a || 'existencia',
        tienda_origen: r.tienda_origen || null,
        cupo: r.cupo != null ? Number(r.cupo) : null,
        cupo_restante: r.cupo != null ? Math.max(0, Number(r.cupo) - (Number(r.cupo_usado) || 0)) : null,
        detalle: r.nota || null,
      });
    }
  }
  return mapa;
}

// La consulta de las promociones encendidas que no han terminado, una fila por promoción
// con sus tiendas activas. `conAlcance`: también a qué aplican, de qué tienda es la pieza,
// su cupo y cuánto se ha vendido con ella (órdenes que apartan: no borradores ni
// cotizaciones, ni canceladas o devueltas; igual que Promocion::cupoUsado). Si la base aún
// no tiene esas columnas (ER_BAD_FIELD_ERROR), db.js repite sin ellas.
function sqlPromociones(conAlcance = true) {
  const alcance = conAlcance
    ? `pr.aplica_a, pr.cupo, pr.nota,
              (SELECT tor.nombre FROM tiendas tor WHERE tor.id = pr.tienda_origen_id) AS tienda_origen,
              (SELECT COALESCE(SUM(oi.cantidad), 0) FROM orden_items oi
                 JOIN ordenes o ON o.id = oi.orden_id
                WHERE oi.promocion_id = pr.id AND oi.devuelto_en IS NULL
                  AND o.estado NOT IN ('borrador', 'cotizacion', 'cancelado', 'devuelto')) AS cupo_usado,
              `
    : '';
  return `SELECT pr.id, pr.nombre, pr.producto_id, pr.config_id, pr.variante_id, pr.tipo, pr.valor,
              ${alcance}DATE_FORMAT(pr.fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
              DATE_FORMAT(pr.fecha_fin, '%Y-%m-%d')    AS fecha_fin,
              GROUP_CONCAT(t.nombre ORDER BY t.nombre SEPARATOR '|') AS tiendas
       FROM promociones pr
       JOIN promocion_tienda pt ON pt.promocion_id = pr.id
       JOIN tiendas t           ON t.id = pt.tienda_id AND t.activa = 1
       WHERE pr.activa = 1 AND pr.fecha_fin >= CURDATE() - INTERVAL 1 DAY
       GROUP BY pr.id`;
}

module.exports = {
  repartirPorProducto, aplicaPara, textoAlcance, sqlPromociones,
  vigentes, precioCon, precioDeLista, promoPara, resumenPromociones, lineaPromocion, promocionesDeProductos,
  textoRebaja, textoHasta, textoTiendas, hoyIso,
};
