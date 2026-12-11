'use strict';
// ⚠️  ARCHIVO COMPARTIDO — la fuente está en core/ de la raíz del proyecto.
//     Edítalo ahí y corre `npm run sync`. Si editas esta copia, el test
//     core-sincronizado la detectará y fallará.

// Configuración del negocio al que atiende el agente. Todo lo que cambia de un cliente a
// otro (nombre, sedes, horario, políticas, categorías, textos) vive en negocio.json; aquí
// solo se carga, se valida y se expone en la forma que necesita el código.
//
// Para desplegar el agente para otro negocio: se copia negocio.json, se edita y se apunta
// NEGOCIO_CONFIG a la copia. Los datos sensibles (teléfono de compras, email legal) se
// pueden dejar fuera del archivo y pasarlos por variables de entorno.

const fs   = require('fs');
const path = require('path');

const RUTA = process.env.NEGOCIO_CONFIG || path.join(__dirname, 'negocio.json');

function cargar() {
  try {
    const cfg = JSON.parse(fs.readFileSync(RUTA, 'utf8'));
    validar(cfg);
    return cfg;
  } catch (e) {
    // Sin configuración válida el agente no puede atender a nadie: mejor no arrancar que
    // responder con los datos de otro negocio o con huecos.
    throw new Error(`No se pudo cargar la configuración del negocio (${RUTA}): ${e.message}`);
  }
}

function validar(cfg) {
  const faltan = [];
  if (!cfg.asesora?.nombre)     faltan.push('asesora.nombre');
  if (!cfg.empresa?.nombre)     faltan.push('empresa.nombre');
  if (!cfg.empresa?.zonaHoraria) faltan.push('empresa.zonaHoraria');
  if (!Array.isArray(cfg.sedes) || !cfg.sedes.length) faltan.push('sedes');
  if (!cfg.categorias || !Object.keys(cfg.categorias).length) faltan.push('categorias');
  if (!cfg.horario?.semana || !cfg.horario?.sabado) faltan.push('horario.semana/horario.sabado');
  if (faltan.length) throw new Error(`faltan campos obligatorios: ${faltan.join(', ')}`);

  for (const s of cfg.sedes) {
    if (!s.id || !s.direccion) throw new Error(`sede sin id o dirección: ${JSON.stringify(s)}`);
  }
}

const cfg = cargar();

// Los datos de contacto pueden venir por entorno para no guardarlos en el repositorio.
const comprasWhatsapp  = process.env.COMPRAS_WHATSAPP || cfg.contactos?.comprasWhatsapp || null;
const emailPrivacidad  = process.env.CONTACTO_PRIVACIDAD_EMAIL || cfg.contactos?.emailPrivacidad || null;
// App del sistema de ventas: de ahí salen los enlaces a sus catálogos públicos (catalogos.js).
const urlCatalogoPublico = (process.env.CATALOGO_PUBLICO_URL || cfg.catalogoPublico?.urlBase || '').replace(/\/+$/, '') || null;

// ── Sedes ─────────────────────────────────────────────────────────────────────

// { 1: 'Avenida Bolívar…' } — dirección completa por número de sede.
const UBICACIONES = Object.fromEntries(cfg.sedes.map(s => [s.id, s.direccion]));
// { 1: 'Decasa Bolívar — …' } — nombre comercial, el que ve el asesor en el panel.
const SEDE_NOMBRE = Object.fromEntries(cfg.sedes.map(s => [s.id, s.nombre || s.direccion]));
// { 1: 1 } — id de la tienda en la base de datos del sistema de ventas.
const SEDE_TIENDA_ID = Object.fromEntries(cfg.sedes.map(s => [s.id, s.tiendaId ?? s.id]));

// Una sede cerrada ("activa": false en negocio.json) se queda en la lista para poder
// nombrar las citas viejas que tenía, pero no se ofrece ni se acepta para citas nuevas.
// Circunvalar cerró el 2026-08-27 y el agente la seguía ofreciendo: el cliente podía
// llegar a una tienda cerrada.
//
// Además, al arrancar el agente compara las sedes con la tabla `tiendas` del sistema de
// ventas (contrato-bd.js → verificarSedes) y marca aquí las que allá estén cerradas, para
// que el próximo cierre no dependa de que alguien se acuerde de editar este archivo.
const sedesCerradasEnBD = new Set();
const sedeAbierta = s => s.activa !== false && !sedesCerradasEnBD.has(s.id);
const sedesAbiertas = () => cfg.sedes.filter(sedeAbierta);

const sedeMin = Math.min(...cfg.sedes.filter(s => s.activa !== false).map(s => s.id));
const sedeMax = Math.max(...cfg.sedes.filter(s => s.activa !== false).map(s => s.id));

function sedeValida(n) {
  return sedesAbiertas().some(s => s.id === Number(n));
}

// Lo llama el agente con las sedes cuya tienda está cerrada en la BD del sistema.
function marcarSedesCerradas(ids) {
  sedesCerradasEnBD.clear();
  for (const id of ids) sedesCerradasEnBD.add(Number(id));
}

// Lista numerada de sedes ABIERTAS para pedirle al cliente que elija. Va dentro del prompt:
// sale de negocio.json o, desde el 2026-12-10, de Gestión → Tiendas (core/sedes-horario.js),
// que solo cambia cuando un supervisor la edita, así que la caché se pierde una vez y ya.
function listaSedes({ indent = '  ', emojiNumeros = false } = {}) {
  const numeros = ['0️⃣', '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];
  return cfg.sedes
    .filter(s => s.activa !== false)
    .map(s => `${indent}${emojiNumeros ? (numeros[s.id] ?? `${s.id}.`) : `${s.id}.`} ${s.corta || s.direccion}`)
    .join('\n');
}

// ── Categorías ────────────────────────────────────────────────────────────────

const CATEGORIAS = cfg.categorias;
const clavesCategorias = Object.keys(CATEGORIAS);

// Las claves en bloques de 5 por línea, como se listan en el prompt.
function categoriasParaPrompt(porLinea = 5) {
  const lineas = [];
  for (let i = 0; i < clavesCategorias.length; i += porLinea) {
    lineas.push(clavesCategorias.slice(i, i + porLinea).join(' | '));
  }
  return lineas.join('\n');
}

// ── Moneda ────────────────────────────────────────────────────────────────────

function formatearMoneda(valor) {
  return '$' + Number(valor || 0).toLocaleString(cfg.empresa.localeMoneda || 'es-CO');
}

// ── Descuento por pago en efectivo o transferencia ──────────────────────────
// El porcentaje que la asesora puede ofrecer sola (5 %, dueño 2026-10-08). Más que eso lo
// decide un asesor humano. La cifra la calcula SIEMPRE el código: si el modelo hiciera la
// cuenta, podría equivocarse y el cliente se quedaría con un precio prometido que no existe.
const porcentajeDescuentoEfectivo = Number(cfg.pagos?.descuentos?.porcentaje) > 0
  ? Number(cfg.pagos.descuentos.porcentaje) : 0;

function conDescuentoEfectivo(valor) {
  const n = Number(valor);
  if (!porcentajeDescuentoEfectivo || !Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * (100 - porcentajeDescuentoEfectivo) / 100);
}

// El descuento solo vale para lo que hay en EXISTENCIA (dueño, 2026-10-20): lo que toca
// fabricar no lleva el 5 %. `producto.existencias` son las unidades libres en las sedes
// activas (disponible − reservada), las carga db.js con el inventario. Si no se sabe
// (null/undefined) NO se ofrece la cifra con descuento: mejor no prometerla.
const descuentoSoloEnExistencia = cfg.pagos?.descuentos?.soloEnExistencia === true;

function aplicaDescuentoEfectivo(producto) {
  if (!porcentajeDescuentoEfectivo) return false;
  if (!descuentoSoloEnExistencia) return true;
  return Number(producto?.existencias) > 0;
}

// Qué decirle al modelo de un producto SIN descuento. Va en la respuesta de la
// herramienta (no en el prompt, regla 9 del AGENT.md).
function notaSinDescuento(producto) {
  if (!porcentajeDescuentoEfectivo || !descuentoSoloEnExistencia || aplicaDescuentoEfectivo(producto)) return null;
  return producto?.existencias == null
    ? `El ${porcentajeDescuentoEfectivo}% por efectivo/transferencia solo aplica si el producto está en existencia, y eso no lo sabemos ahora: no le des cifra con descuento, dile que un asesor lo confirma.`
    : `Hoy no hay unidades en existencia: se fabrica sobre pedido y lo que se fabrica NO tiene el ${porcentajeDescuentoEfectivo}% de descuento por efectivo/transferencia. Díselo con naturalidad si habla de descuento o de forma de pago.`;
}

// Qué decirle al modelo de un producto EN existencia (dueño, 2026-11-03): "a todos los que ya
// estén en existencia para entrega inmediata, eso también se lo puede decir a la gente". Va
// en la respuesta de la herramienta, como notaSinDescuento. La tienda no se dice: la existencia
// suma las sedes activas y se recarga cada 30 min.
//
// Desde 2026-12-11 (dueño) sí se dice CUÁNTAS hay ("hay 2 en existencia"), para que el
// cliente vea la oportunidad (promoción de existencia, 5 %). Lo que no sabe Elena es de qué
// color o tela son esas unidades (el inventario no va por variante): eso, y las fotos de las
// disponibles, lo confirma un asesor. La tienda sigue sin decirse.
function notaEnExistencia(producto) {
  const n = Number(producto?.existencias);
  if (!(n > 0)) return null;
  const desc = aplicaDescuentoEfectivo(producto) && porcentajeDescuentoEfectivo
    ? ` y, pagando en efectivo o transferencia, tiene el ${porcentajeDescuentoEfectivo}% de descuento`
    : '';
  const cuantas = n === 1 ? 'hay 1 unidad' : `hay ${n} unidades`;
  return `EN EXISTENCIA: ${cuantas} para entrega inmediata${desc}. Díselo como ventaja para cerrar ("este lo tenemos en existencia para entrega inmediata, ${n === 1 ? 'nos queda 1' : `tenemos ${n}`} 🙌"). NO sabes de qué color o tela son esas unidades ni puedes mandar fotos de ellas: si pregunta por el color/tela de las disponibles o quiere verlas, dile que un asesor se lo confirma y ofrécele pasarlo. Si lo quiere en otro color o tela, se fabrica sobre pedido (eso no lleva el descuento ni las promociones de existencia). No digas en qué tienda está.`;
}

// Total con descuento de un carrito: el % se aplica solo a las líneas cuyo producto está
// en existencia. lineas = [{ valor, producto }] (valor = precio × cantidad). Devuelve
// null si ninguna línea lleva descuento.
function totalConDescuentoEfectivo(lineas) {
  let total = 0, conDescuento = 0;
  const sinDescuento = [];
  for (const l of lineas) {
    const v = Number(l.valor) || 0;
    total += v;
    if (aplicaDescuentoEfectivo(l.producto)) conDescuento += v;
    else sinDescuento.push(l.nombre ?? l.producto?.nombre);
  }
  const rebaja = conDescuento ? conDescuento - conDescuentoEfectivo(conDescuento) : 0;
  if (!rebaja) return null;
  return { total: total - rebaja, sinDescuento: sinDescuento.filter(Boolean) };
}

// Nota de venta que acompaña a los productos de ciertas categorías ("las sillas se venden
// aparte" en las bases de comedor). Va en el resultado de la búsqueda, no solo en el prompt:
// así el modelo la tiene delante justo cuando presenta el producto.
function notaDeVenta(categoria) {
  const nota = cfg.servicios?.notaVentaPorUnidad;
  const en = cfg.servicios?.notaVentaPorUnidadEn ?? [];
  return nota && en.includes(categoria) ? `${nota}: díselo al cliente en este mismo mensaje y ofrécele verlas.` : null;
}

// ── Operación ─────────────────────────────────────────────────────────────────

const op = cfg.operacion ?? {};

// "16:35" → "4:35pm", 12 → "12pm", 8 → "8am": para decirle al cliente hasta qué hora.
function horaTexto(valor) {
  const m = String(valor ?? '').trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return String(valor ?? '');
  const h = parseInt(m[1]);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${m[2] && m[2] !== '00' ? `:${m[2]}` : ''}${h >= 12 ? 'pm' : 'am'}`;
}

function rangoCitas(r = {}) {
  return { desde: parseInt(r.abre), ultima: Number(r.ultimaCita), cierra: horaTexto(r.cierra) };
}

// Sedes, horario y días especiales del sistema de ventas (core/sedes-horario.js). Cada
// agente llama a sedesHorario.iniciar() al arrancar; mientras no lea nada, rige negocio.json.
const sedesHorario = require('./sedes-horario');

module.exports = {
  cfg,
  RUTA,
  // Identidad
  nombreAsesora: cfg.asesora.nombre,
  nombreEmpresa: cfg.empresa.nombre,
  zonaHoraria:   cfg.empresa.zonaHoraria,
  // Sedes
  UBICACIONES, SEDE_NOMBRE, SEDE_TIENDA_ID, sedeMin, sedeMax, sedeValida, listaSedes,
  sedes: cfg.sedes, marcarSedesCerradas, sedesAbiertas,
  // Categorías
  CATEGORIAS, clavesCategorias, categoriasParaPrompt,
  mapaCategoriasBD: cfg.mapaCategoriasBD ?? {},
  urlCatalogoPublico,
  // Palabras del cliente → nombre del catálogo (catalogos.js → formasDelPedido).
  aliasCatalogos: cfg.catalogoPublico?.alias ?? {},
  // Textos
  // {horario} y {ciudades} se llenan en el momento con lo que manda el sistema de ventas
  // (sedes-horario.js cambia horarioPublico y sedes cada 30 min). Antes el saludo de
  // WhatsApp traía el horario y "más de 200 productos" escritos a mano (informe 2026-12-11).
  saludo: canal => {
    const n = module.exports;
    const ciudades = [...new Set((n.sedes ?? []).filter(s => s.activa !== false).map(s => s.ciudad).filter(Boolean))];
    const lista = ciudades.length > 1 ? `${ciudades.slice(0, -1).join(', ')} y ${ciudades[ciudades.length - 1]}` : (ciudades[0] ?? '');
    return String(cfg.saludos?.[canal] ?? '')
      .replace(/\{horario\}/g, n.horarioPublico ?? '')
      .replace(/\{ciudades\}/g, lista);
  },
  sedesPublico: cfg.sedesPublico ?? '',
  horarioTexto: cfg.horario.texto ?? '',
  horarioPublico: cfg.horario.textoPublico ?? cfg.horario.texto ?? '',
  // Contactos (pueden venir por entorno)
  comprasWhatsapp, emailPrivacidad,
  // Horario / operación
  horario: cfg.horario,
  // El mismo horario en la forma que valida las citas (fechas.validarFechaHoraCita). Antes
  // las citas usaban un horario escrito aparte en fechas.js y decían "hasta las 5pm".
  horarioCitas: {
    semana: rangoCitas(cfg.horario.semana),
    sabado: rangoCitas(cfg.horario.sabado),
  },
  cerradoEnFestivos: cfg.horario.cerradoEnFestivos !== false,
  // Días que no se abre como siempre (24 y 31 de diciembre, inventario…). Los llena
  // sedes-horario.js desde la tabla dias_especiales; sin ella, ninguno.
  diasEspeciales: [],
  diaEspecial(fecha, sedeId = null) { return sedesHorario.diaEspecial(this, fecha, sedeId); },
  proximosDiasEspeciales(opciones) { return sedesHorario.proximosDiasEspeciales(this, opciones); },
  horarioCitasDe(sedeId) { return sedesHorario.horarioCitasDe(this, sedeId); },
  margenCierreTransferenciaMin: cfg.horario.margenCierreTransferenciaMin ?? 20,
  ventanaConversacionMinutos: op.ventanaConversacionMinutos ?? 45,
  timeoutCarritoHoras:        op.timeoutCarritoHoras ?? 72,
  retencionHistorialDias:     op.retencionHistorialDias ?? 90,
  timeoutTransferidoMinutos:  op.timeoutTransferidoMinutos ?? 360,
  maxItemsCarrito:            op.maxItemsCarrito ?? 10,
  maxPedidosDiarios:          op.maxPedidosDiarios ?? 3,
  minutosSilencioAsesor:      op.minutosSilencioAsesor ?? 60,
  topeGastoDiarioUsd:         op.topeGastoDiarioUsd ?? 0,
  // Pagos
  porcentajeDescuentoEfectivo, conDescuentoEfectivo,
  descuentoSoloEnExistencia, aplicaDescuentoEfectivo, notaSinDescuento, notaEnExistencia, totalConDescuentoEfectivo,
  notaDeVenta,
  // Utilidades
  formatearMoneda,
};
