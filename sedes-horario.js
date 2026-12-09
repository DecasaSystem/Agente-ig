'use strict';
// ⚠️  ARCHIVO COMPARTIDO — la fuente está en core/ de la raíz del proyecto.
//     Edítalo ahí y corre `npm run sync`. Si editas esta copia, el test
//     core-sincronizado la detectará y fallará.

// Sedes, horario y días especiales: los manda el SISTEMA DE VENTAS (Gestión → Tiendas,
// Ajustes y Días especiales), donde los cambian los supervisores. Decisión del dueño,
// 2026-12-10: un solo horario, el del sistema de ventas; los teléfonos de las tiendas
// son internos y no se le dan al cliente.
//
// Antes estaban en tres sitios que ya no coincidían (tiendas, Herramientas escritas a
// mano y negocio.json). Ahora el agente lee lo mismo que arma Herramientas
// (App\Support\SedesYHorario en Laravel) directamente de la base, cada 30 minutos:
//
//   tiendas            activa, visible_publico, es_fabrica, es_independientes,
//                      nombre, nombre_publico, ciudad, direccion, maps_url, horario (JSON)
//   configuracion      clave 'horario_atencion' (JSON, ver más abajo)
//   dias_especiales    fecha, tienda_id (null = todas), cerrado, abre, cierra, nota
//
// TODO es opcional: si falta la columna, la clave o la tabla, o si el dato no pasa la
// validación, el agente sigue con lo que dice negocio.json (y con lo último que leyó).
//
// Forma del horario (horas "HH:MM" en hora de Colombia; null = cerrado):
//   { "lunes_a_viernes": { "abre": "08:00", "cierra": "17:00", "ultima_cita": "16:00" },
//     "sabado":          { "abre": "08:00", "cierra": "12:00", "ultima_cita": "11:00" },
//     "domingo":         null,
//     "cerrado_en_festivos": true }

const fechas = require('./fechas');

const CLAVE_HORARIO = 'horario_atencion';
// Cuántos días hacia adelante se leen los días especiales.
const DIAS_ESPECIALES_ADELANTE = 60;

// "8:00", "08:00", "8" → minutos desde medianoche; lo demás → null.
function minutos(valor) {
  const m = String(valor ?? '').trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!m) return null;
  const h = parseInt(m[1]), mm = m[2] ? parseInt(m[2]) : 0;
  return h > 23 || mm > 59 ? null : h * 60 + mm;
}
const hhmm = min => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// 960 → "4pm", 1015 → "4:55pm", 720 → "12pm".
function horaCorta(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return `${h % 12 === 0 ? 12 : h % 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h >= 12 ? 'pm' : 'am'}`;
}

// Un grupo de días del JSON → { abre, cierra, ultimaCita } en la forma de negocio.json,
// o null si ese día se cierra. Lanza si no tiene sentido (las mismas reglas que valida
// Laravel: cierra después de abrir, última cita dentro del horario).
function rangoDelSistema(dia, nombre) {
  if (dia === null || dia === false || (dia && dia.cerrado)) return null;
  if (typeof dia !== 'object') throw new Error(`el horario de ${nombre} no se entiende`);
  const abre = minutos(dia.abre), cierra = minutos(dia.cierra);
  if (abre == null || cierra == null) throw new Error(`${nombre}: abre/cierra tienen que ser HH:MM`);
  if (cierra <= abre) throw new Error(`${nombre}: cierra antes de abrir`);
  let ultima = dia.ultima_cita == null || dia.ultima_cita === '' ? null : minutos(dia.ultima_cita);
  if (dia.ultima_cita != null && dia.ultima_cita !== '' && ultima == null) throw new Error(`${nombre}: última cita no es HH:MM`);
  if (ultima != null && (ultima < abre || ultima >= cierra)) throw new Error(`${nombre}: la última cita queda fuera del horario`);
  // Sin última cita: una hora antes del cierre, en hora entera (las citas son por hora).
  if (ultima == null) ultima = Math.max(abre, Math.floor((cierra - 60) / 60) * 60);
  return { abre: hhmm(abre), cierra: hhmm(cierra), ultimaCita: Math.floor(ultima / 60) };
}

// JSON del sistema de ventas → { semana, sabado, domingoCerrado, cerradoEnFestivos }.
// Lanza si algo no tiene sentido. Entre semana y el sábado tienen que abrir: el agente no
// sabe atender citas un domingo ni dejar de atender toda la semana.
function horarioDelSistema(h) {
  if (!h || typeof h !== 'object') throw new Error('horario vacío');
  const semana = rangoDelSistema(h.lunes_a_viernes, 'lunes a viernes');
  const sabado = rangoDelSistema(h.sabado, 'sábado');
  if (!semana) throw new Error('lunes a viernes sin horario');
  return {
    semana,
    sabado: sabado ?? { abre: semana.abre, cierra: semana.abre, ultimaCita: -1, cerrado: true },
    sabadoCerrado: !sabado,
    domingoCerrado: rangoDelSistema(h.domingo, 'domingo') === null,
    cerradoEnFestivos: h.cerrado_en_festivos !== false,
  };
}

// Textos del horario: el corto para el prompt y el que se le manda al cliente.
function textosHorario(h) {
  const r = x => `${horaCorta(minutos(x.abre))}-${horaCorta(minutos(x.cierra))}`;
  const cerrado = [];
  if (h.sabadoCerrado) cerrado.push('sábados');
  if (h.domingoCerrado) cerrado.push('domingos');
  if (h.cerradoEnFestivos) cerrado.push('festivos');
  const cerradoTxt = cerrado.length ? cerrado.join(' y ').replace(/ y (?=[^y]* y )/, ', ') : '';
  return {
    texto: [`Lunes-Viernes ${r(h.semana)}`, h.sabadoCerrado ? null : `Sábado ${r(h.sabado)}`,
            cerradoTxt ? `${cerradoTxt[0].toUpperCase()}${cerradoTxt.slice(1)} cerrado` : null].filter(Boolean).join(' | '),
    textoPublico: `🕐 Lunes a viernes ${r(h.semana)}${h.sabadoCerrado ? '' : ` y sábados ${r(h.sabado)}`}${cerradoTxt ? ` (${cerradoTxt} cerrado)` : ''}`,
  };
}

// "Avenida Bolívar # 16 N 26, Armenia, Quindío" → "Avenida Bolívar # 16 N 26" (la ciudad
// va aparte, en el grupo).
function direccionCorta(direccion, ciudad) {
  let d = String(direccion ?? '').trim();
  if (ciudad) {
    const i = d.toLowerCase().lastIndexOf(`, ${String(ciudad).toLowerCase()}`);
    if (i > 0) d = d.slice(0, i);
  }
  return d.replace(/[.,\s]+$/, '');
}

// Una fila de `tiendas` → sede en la forma de negocio.json. null si no es pública.
function sedeDeTienda(t, empresa) {
  if (!t || Number(t.activa) !== 1 || Number(t.visible_publico) !== 1) return null;
  if (Number(t.es_fabrica) === 1 || Number(t.es_independientes) === 1) return null;
  const direccion = String(t.direccion ?? '').trim();
  if (!direccion) return null;
  const ciudad = t.ciudad ? String(t.ciudad).trim() : null;
  const nombrePublico = String(t.nombre_publico ?? '').trim() || String(t.nombre ?? '').trim();
  const corta = direccionCorta(direccion, ciudad);
  const completa = ciudad && !direccion.toLowerCase().includes(ciudad.toLowerCase()) ? `${direccion}, ${ciudad}` : direccion;
  let horario = null;
  if (t.horario) {
    try { horario = horarioDelSistema(typeof t.horario === 'string' ? JSON.parse(t.horario) : t.horario); } catch { /* sin horario propio */ }
  }
  return {
    id: Number(t.id),
    tiendaId: Number(t.id),
    direccion: completa,
    corta: ciudad ? `${corta}, ${ciudad}` : corta,
    // El que ve el asesor en el panel (como "Decasa Bolívar — Av. Bolívar…" de antes).
    nombre: `${empresa ? `${empresa} ` : ''}${nombrePublico} — ${ciudad ? `${corta}, ${ciudad}` : corta}`,
    nombrePublico,
    ciudad,
    mapsUrl: t.maps_url ? String(t.maps_url).trim() : null,
    horario,
    activa: true,
  };
}

// Texto de las sedes para el cliente, agrupado por ciudad, con el enlace del mapa si
// la tienda lo tiene puesto en Gestión.
function textoSedes(sedes) {
  const porCiudad = new Map();
  for (const s of sedes) {
    const c = s.ciudad || '';
    if (!porCiudad.has(c)) porCiudad.set(c, []);
    porCiudad.get(c).push(s);
  }
  const lineas = [];
  for (const [ciudad, lista] of porCiudad) {
    lineas.push(`📍 ${ciudad ? `${ciudad}: ` : ''}${lista.map(s => direccionCorta(s.direccion, s.ciudad)).join(' · ')}`);
  }
  const mapas = sedes.filter(s => s.mapsUrl).map(s => `🗺️ ${s.nombrePublico}: ${s.mapsUrl}`);
  return [...lineas, ...mapas].join('\n');
}

// Fila de `dias_especiales` → { fecha:'YYYY-MM-DD', tiendaId, cerrado, abre, cierra, nota }.
function diaEspecialDeFila(f) {
  const fecha = f.fecha instanceof Date ? fechas.iso(fechas.hoy(f.fecha)) : String(f.fecha ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return null;
  const abre = minutos(f.abre), cierra = minutos(f.cierra);
  const cerrado = Number(f.cerrado) === 1 || f.cerrado === true || abre == null || cierra == null || cierra <= abre;
  return {
    fecha,
    tiendaId: f.tienda_id == null ? null : Number(f.tienda_id),
    cerrado,
    abre: cerrado ? null : hhmm(abre),
    cierra: cerrado ? null : hhmm(cierra),
    nota: f.nota ? String(f.nota).trim() : null,
  };
}

// "miércoles 24 de diciembre: 8am-12pm (Nochebuena)" / "jueves 25 de diciembre: cerrado".
function textoDiaEspecial(d) {
  const [y, m, dd] = d.fecha.split('-').map(Number);
  const f = fechas.fechaCivil(y, m, dd);
  const cuando = `${fechas.diaSemana(f)} ${dd} de ${fechas.MESES[m - 1]}`;
  const como = d.cerrado ? 'cerrado' : `${horaCorta(minutos(d.abre))}-${horaCorta(minutos(d.cierra))}`;
  return `${cuando}: ${como}${d.nota ? ` (${d.nota})` : ''}`;
}

// ── Lectura de la base ───────────────────────────────────────────────────────

const faltaTabla = e => e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR');

// Lee lo que haya. Devuelve { sedes, horario, diasEspeciales, problemas } donde cada dato
// es null si no está (y entonces se queda el de negocio.json). Nunca lanza por un dato
// que falta; los problemas (un JSON dañado) se devuelven para alertar.
async function leer(pool, { empresa = '' } = {}) {
  const res = { sedes: null, horario: null, diasEspeciales: null, problemas: [] };

  // Sedes. SELECT * para no fallar si una columna todavía no existe: sin
  // visible_publico no se sabe cuáles se le dicen al cliente y no se toca nada.
  const [tiendas] = await pool.query('SELECT * FROM tiendas');
  if (tiendas.length && Object.prototype.hasOwnProperty.call(tiendas[0], 'visible_publico')) {
    const sedes = tiendas.map(t => sedeDeTienda(t, empresa)).filter(Boolean).sort((a, b) => a.id - b.id);
    if (sedes.length) res.sedes = sedes;
    else res.problemas.push('Ninguna tienda está marcada como visible al público: se siguen usando las sedes de negocio.json.');
  }

  // Horario general.
  try {
    const [[fila]] = await pool.query('SELECT valor FROM configuracion WHERE clave = ?', [CLAVE_HORARIO]);
    if (fila?.valor) {
      try {
        res.horario = horarioDelSistema(typeof fila.valor === 'string' ? JSON.parse(fila.valor) : fila.valor);
      } catch (e) {
        res.problemas.push(`El horario de atención del sistema de ventas no es válido (${e.message}): se sigue con el anterior.`);
      }
    }
  } catch (e) {
    if (!faltaTabla(e)) throw e;
  }

  // Días especiales (de ayer en adelante: "ayer" por la diferencia de zona horaria).
  try {
    const [filas] = await pool.query(
      `SELECT DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, tienda_id, cerrado, abre, cierra, nota
       FROM dias_especiales
       WHERE fecha >= CURDATE() - INTERVAL 1 DAY AND fecha <= CURDATE() + INTERVAL ? DAY
       ORDER BY fecha, id`, [DIAS_ESPECIALES_ADELANTE]);
    res.diasEspeciales = filas.map(diaEspecialDeFila).filter(Boolean);
  } catch (e) {
    if (!faltaTabla(e)) throw e;
  }

  return res;
}

// Aplica lo leído sobre el objeto `negocio` (core/negocio.js) EN SU SITIO, para que todo
// lo que ya lo usa (prompt, citas, "¿hay alguien atendiendo?", comentarios) vea lo nuevo
// sin cambiar. Devuelve la lista de cosas que cambiaron (para el log).
function aplicar(negocio, datos) {
  const cambios = [];

  if (datos.sedes?.length) {
    const nuevas = new Map(datos.sedes.map(s => [s.id, s]));
    // Las de negocio.json que ya no son públicas se quedan cerradas: sirven para
    // nombrar las citas viejas, pero no se ofrecen.
    const viejas = negocio.sedes.filter(s => !nuevas.has(s.id)).map(s => ({ ...s, activa: false }));
    const lista = [...datos.sedes, ...viejas].sort((a, b) => a.id - b.id);
    const antes = JSON.stringify(negocio.sedes.filter(s => s.activa !== false).map(s => [s.id, s.corta]));
    negocio.sedes.splice(0, negocio.sedes.length, ...lista);
    for (const s of lista) {
      negocio.UBICACIONES[s.id] = s.direccion;
      negocio.SEDE_NOMBRE[s.id] = s.nombre || s.direccion;
      negocio.SEDE_TIENDA_ID[s.id] = s.tiendaId ?? s.id;
    }
    const abiertas = lista.filter(s => s.activa !== false).map(s => s.id);
    negocio.sedeMin = Math.min(...abiertas);
    negocio.sedeMax = Math.max(...abiertas);
    negocio.sedesPublico = textoSedes(datos.sedes);
    if (antes !== JSON.stringify(datos.sedes.map(s => [s.id, s.corta]))) cambios.push('sedes');
  }

  if (datos.horario) {
    const h = datos.horario;
    const t = textosHorario(h);
    if (t.texto !== negocio.horarioTexto) cambios.push('horario');
    Object.assign(negocio.horario, {
      semana: { ...h.semana }, sabado: { ...h.sabado }, sabadoCerrado: h.sabadoCerrado,
      domingoCerrado: h.domingoCerrado, cerradoEnFestivos: h.cerradoEnFestivos,
      texto: t.texto, textoPublico: t.textoPublico,
    });
    negocio.horarioTexto = t.texto;
    negocio.horarioPublico = t.textoPublico;
    negocio.cerradoEnFestivos = h.cerradoEnFestivos;
    negocio.horarioCitas.semana = rangoCitas(h.semana);
    negocio.horarioCitas.sabado = rangoCitas(h.sabado);
  }

  if (datos.diasEspeciales) {
    if (JSON.stringify(datos.diasEspeciales) !== JSON.stringify(negocio.diasEspeciales)) cambios.push('días especiales');
    negocio.diasEspeciales = datos.diasEspeciales;
  }

  return cambios;
}

// La forma que usa fechas.validarFechaHoraCita.
function rangoCitas(r) {
  return { desde: Math.floor(minutos(r.abre) / 60), ultima: Number(r.ultimaCita), cierra: horaCorta(minutos(r.cierra)) };
}

// El día especial que aplica a una fecha civil (Date UTC medianoche) y, si se da, a una
// sede: el de la sede manda sobre el general. null si ese día se abre como siempre.
function diaEspecial(negocio, fecha, sedeId = null) {
  const lista = negocio.diasEspeciales ?? [];
  if (!lista.length || !fecha) return null;
  const clave = fechas.iso(fecha);
  const tiendaId = sedeId == null ? null : (negocio.SEDE_TIENDA_ID?.[sedeId] ?? Number(sedeId));
  return (tiendaId != null && lista.find(d => d.fecha === clave && d.tiendaId === tiendaId))
    || lista.find(d => d.fecha === clave && d.tiendaId == null)
    || null;
}

// Los días especiales generales de los próximos `dias` días, en texto, para el cliente.
function proximosDiasEspeciales(negocio, { dias = 15, ahora = new Date() } = {}) {
  const hoy = fechas.iso(fechas.hoy(ahora));
  const hasta = fechas.iso(fechas.sumarDias(fechas.hoy(ahora), dias));
  return (negocio.diasEspeciales ?? [])
    .filter(d => d.tiendaId == null && d.fecha >= hoy && d.fecha <= hasta)
    .map(textoDiaEspecial);
}

// Horario de citas de una sede: el propio si lo tiene en Gestión, si no el general.
function horarioCitasDe(negocio, sedeId) {
  const s = negocio.sedes.find(x => x.id === Number(sedeId));
  return s?.horario ? { semana: rangoCitas(s.horario.semana), sabado: rangoCitas(s.horario.sabado) } : negocio.horarioCitas;
}

// Lee y aplica ahora y luego cada `minutos`. `avisar(titulo, detalle)` para los problemas
// (una vez por problema mientras siga igual).
function iniciar({ pool, negocio, avisar = () => {}, minutos: cada = 30, log = console }) {
  const yaAvisado = new Set();
  const correr = async () => {
    try {
      const datos = await leer(pool, { empresa: negocio.nombreEmpresa });
      const cambios = aplicar(negocio, datos);
      if (cambios.length) log.log?.(`[sedes-horario] del sistema de ventas: ${cambios.join(', ')}`);
      for (const p of datos.problemas) {
        if (!yaAvisado.has(p)) { yaAvisado.add(p); avisar('Sedes y horario del sistema de ventas', p); }
      }
      for (const p of [...yaAvisado]) if (!datos.problemas.includes(p)) yaAvisado.delete(p);
    } catch (e) {
      log.error?.('[sedes-horario] no se pudo leer:', e.message);
    }
  };
  const primera = correr();
  const intervalo = setInterval(correr, cada * 60 * 1000);
  if (intervalo.unref) intervalo.unref();
  return { primera, intervalo };
}

module.exports = {
  leer, aplicar, iniciar,
  diaEspecial, proximosDiasEspeciales, horarioCitasDe, textoDiaEspecial,
  horarioDelSistema, textosHorario, sedeDeTienda, textoSedes, direccionCorta, diaEspecialDeFila,
  CLAVE_HORARIO,
};
