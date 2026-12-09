'use strict';
// ⚠️  ARCHIVO COMPARTIDO — la fuente está en core/ de la raíz del proyecto.
//     Edítalo ahí y corre `npm run sync`. Si editas esta copia, el test
//     core-sincronizado la detectará y fallará.

// Vigilancia del negocio: detectar que el agente dejó de vender EN SILENCIO.
//
// Las alertas que ya existían avisan cuando el proceso se cae. El problema real es el
// otro: el token de Meta caduca, el inventario carga vacío, el webhook deja de llegar…
// y todo "funciona" mientras nadie responde a ningún cliente. Eso puede durar días sin
// que nadie lo note, y son ventas perdidas.
//
// Este módulo comprueba cada cierto tiempo unas pocas señales de vida y avisa una vez
// por problema (el `alertar` de cada agente ya silencia repeticiones durante 10 min; las
// que se repetirían cada media hora durante días llevan además su propio intervalo).
//
// 2026-12-10: WhatsApp pasó del 3 de noviembre al 9 de diciembre sin un solo mensaje y
// nadie se enteró. La alerta de "2 h sin conversaciones" no servía con el volumen real
// (habría sonado casi todos los días, y una alerta que siempre suena se ignora) y, si el
// servicio se cae, la vigilancia se cae con él. Por eso ahora:
//   - el silencio se mide en DÍAS HÁBILES sin actividad (domingos y festivos no cuentan);
//   - cada agente vigila al otro por HTTP (`/salud`): si uno se cae, el otro avisa;
//   - los lunes a primera hora llega un resumen de la semana. Si un lunes no llega, algo
//     anda mal con los agentes o con Telegram, y eso también es una señal.

const negocio = require('./negocio');
const fechas = require('./fechas');

// Días hábiles completos sin un solo mensaje (comentario, DM o WhatsApp) a partir de los
// cuales se avisa. Con el volumen de diciembre de 2026 (pocos clientes por semana) menos
// de 3 sería ruido. Se puede ajustar con VIGILANCIA_DIAS_SIN_ACTIVIDAD.
const DIAS_HABILES_SIN_ACTIVIDAD = Number(process.env.VIGILANCIA_DIAS_SIN_ACTIVIDAD) || 3;
// Días de antelación con los que avisar de que un token está por caducar.
const DIAS_AVISO_TOKEN = 7;
// Fallos seguidos del otro agente antes de avisar: el primero puede ser un arranque en frío
// de Render (el plan gratis duerme el servicio y tarda hasta un minuto en despertar).
const FALLOS_PARA_AVISAR = 2;
const ESPERA_OTRO_MS = 60 * 1000;

// Avisos que, sin esto, llegarían cada 30 minutos mientras dure el problema.
const _ultimoAviso = new Map();
function tocaAvisar(clave, horas, ahora) {
  const antes = _ultimoAviso.get(clave);
  if (antes != null && ahora.getTime() - antes < horas * 3600000) return false;
  _ultimoAviso.set(clave, ahora.getTime());
  return true;
}

// Días hábiles (lunes a sábado que no son festivo) COMPLETOS entre dos instantes: no
// cuentan ni el día de la última actividad ni el de hoy, que todavía no ha terminado.
function diasHabilesEntre(desde, hasta) {
  let dia = fechas.sumarDias(fechas.hoy(desde), 1);
  const hoy = fechas.hoy(hasta);
  let n = 0;
  while (dia < hoy) {
    if (dia.getUTCDay() !== 0 && !fechas.festivo(dia)) n++;
    dia = fechas.sumarDias(dia, 1);
  }
  return n;
}

// Estado del otro agente entre una revisión y la siguiente.
const _otro = { fallos: 0, avisado: false };

// `deps` se inyecta para poder probar esto sin base de datos ni red:
//   ultimaActividad()           -> Date del último mensaje de un cliente, o null si nunca
//   contarInventario()          -> productos cargados en memoria
//   contarNotificacionesAtascadas() -> notificaciones con varios intentos fallidos
//   expiracionToken()           -> timestamp de caducidad del token, o null
//   estadoHorario()             -> { abierto } del agente
//   alertar(titulo, detalle)    -> alerta ya existente del agente
//   informar(titulo, texto)     -> aviso que NO es un problema (resumen, "ya volvió")
//   canal                       -> 'WhatsApp' | 'Instagram', para los textos
//   otro { nombre, url }        -> el `/salud` del otro agente (VIGILAR_URL); opcional
//   fetchFn                     -> para las pruebas; por defecto, fetch
async function revisarSaludDelNegocio(deps) {
  const {
    ultimaActividad,
    contarInventario,
    contarNotificacionesAtascadas,
    expiracionToken,
    estadoHorario,
    alertar,
    informar = alertar,
    canal = 'el agente',
    otro,
    fetchFn = globalThis.fetch,
    ahora = new Date(),
  } = deps;

  const hallazgos = [];

  // 1. Inventario vacío: el agente responde "no encontré nada" a todo el mundo y nadie se
  //    entera. Se comprueba siempre, haya o no horario.
  try {
    const productos = await contarInventario();
    if (!productos) {
      hallazgos.push({
        titulo: 'Inventario vacío',
        detalle: 'El agente no tiene productos cargados: va a responder que no encuentra nada a todos los clientes. Revisar la conexión a la base de datos y la tabla de productos.',
      });
    }
  } catch (e) {
    hallazgos.push({ titulo: 'No se pudo comprobar el inventario', detalle: e.message });
  }

  // 2. Días hábiles sin un solo mensaje. Solo se avisa en horario de atención (que alguien
  //    lo lea y pueda probar) y como mucho una vez al día.
  try {
    if (ultimaActividad && estadoHorario().abierto) {
      const ultima = await ultimaActividad();
      const dias = ultima ? diasHabilesEntre(new Date(ultima), ahora) : 0;
      if (dias >= DIAS_HABILES_SIN_ACTIVIDAD && tocaAvisar('silencio', 20, ahora)) {
        hallazgos.push({
          titulo: `${canal}: ${dias} días hábiles sin mensajes de clientes`,
          detalle: `El último llegó el ${fechas.textoLargo(fechas.hoy(new Date(ultima)))}. Puede ser una semana floja, pero también un webhook caído, un permiso de Meta, un token caducado o el número desconectado. Escribirle al agente desde otro número o cuenta para probar.`,
        });
      }
    }
  } catch (e) {
    hallazgos.push({ titulo: 'No se pudo comprobar la actividad', detalle: e.message });
  }

  // 3. Notificaciones que no logran llegar al sistema de ventas: son pedidos, citas y
  //    solicitudes de asesor que el equipo no está viendo.
  try {
    const atascadas = await contarNotificacionesAtascadas();
    if (atascadas > 0) {
      hallazgos.push({
        titulo: `${atascadas} notificación(es) sin poder entregarse`,
        detalle: 'Hay pedidos, citas o solicitudes de asesor que llevan varios intentos sin llegar al panel. Revisar que la API del sistema de ventas responda y que el token sea el correcto.',
      });
    }
  } catch (e) {
    hallazgos.push({ titulo: 'No se pudo revisar la cola de notificaciones', detalle: e.message });
  }

  // 4. Token a punto de caducar (Instagram): avisar ANTES de quedarse mudo, no después.
  if (expiracionToken) {
    try {
      const vence = await expiracionToken();
      if (vence) {
        const dias = (Number(vence) - ahora.getTime()) / 86400000;
        if (dias <= 0) {
          hallazgos.push({ titulo: 'Token de Instagram caducado', detalle: 'El agente no puede responder. Renovar el token de larga duración ya.' });
        } else if (dias <= DIAS_AVISO_TOKEN) {
          hallazgos.push({ titulo: `Token de Instagram caduca en ${Math.floor(dias)} día(s)`, detalle: 'Renovarlo antes de que el agente se quede mudo.' });
        }
      }
    } catch (e) {
      hallazgos.push({ titulo: 'No se pudo comprobar el token', detalle: e.message });
    }
  }

  // 5. El otro agente. Si su servicio se cae, su propia vigilancia se cae con él: este
  //    lo nota. Si se caen los dos a la vez (Render, la base), avisa el monitor externo.
  if (otro?.url && fetchFn) {
    let sano = false, motivo = '';
    try {
      const r = await fetchFn(otro.url, { signal: AbortSignal.timeout(ESPERA_OTRO_MS) });
      sano = r.ok;
      if (!sano) motivo = `respondió ${r.status}`;
    } catch (e) {
      motivo = e.name === 'TimeoutError' ? 'no respondió en un minuto' : e.message;
    }
    if (sano) {
      if (_otro.avisado) informar(`${otro.nombre} volvió a responder`, 'Ya está en pie otra vez.');
      _otro.fallos = 0;
      _otro.avisado = false;
    } else {
      _otro.fallos++;
      if (_otro.fallos >= FALLOS_PARA_AVISAR && tocaAvisar('otro', 3, ahora)) {
        _otro.avisado = true;
        hallazgos.push({
          titulo: `${otro.nombre} no responde`,
          detalle: `Su /salud ${motivo} (${_otro.fallos} revisiones seguidas). Mientras tanto nadie contesta por ese canal. Revisar el servicio en Render: si está caído, sus logs; si responde 503, la base de datos o el inventario.`,
        });
      }
    }
  }

  for (const h of hallazgos) alertar(h.titulo, h.detalle);
  return hallazgos;
}

// ── Resumen de los lunes ────────────────────────────────────────────────────────
//
// Sirve para dos cosas: ver cómo va el canal sin abrir nada, y saber que la vigilancia
// funciona. Sale el lunes entre las 8 y las 9 (hora de Colombia); la vigilancia corre cada
// 30 minutos, así que siempre cae una revisión en esa hora.
const _resumenEnviado = new Set();

function horaEnColombia(ahora) {
  return Number(new Intl.DateTimeFormat('en-US', {
    timeZone: fechas.ZONA, hour: 'numeric', hourCycle: 'h23',
  }).format(ahora));
}

function tocaResumen(ahora) {
  const dia = fechas.hoy(ahora);
  if (dia.getUTCDay() !== 1) return false;
  const hora = horaEnColombia(ahora);
  if (hora < 8 || hora >= 9) return false;
  const clave = fechas.iso(dia);
  if (_resumenEnviado.has(clave)) return false;
  _resumenEnviado.add(clave);
  return true;
}

// `resumenSemana()` lo arma cada agente: una lista de líneas ya escritas, de los últimos
// 7 días. Si falla, se manda igual el aviso de que no se pudo: callarse sería peor.
async function enviarResumenSemanal({ resumenSemana, ultimaActividad, informar, canal = 'el agente', ahora = new Date() }) {
  let lineas;
  try {
    lineas = await resumenSemana();
  } catch (e) {
    lineas = [`No se pudieron contar los datos de la semana: ${e.message}`];
  }
  try {
    const ultima = ultimaActividad ? await ultimaActividad() : null;
    if (ultima) lineas.push(`Último mensaje de un cliente: ${fechas.textoLargo(fechas.hoy(new Date(ultima)))}.`);
    else if (ultimaActividad) lineas.push('Todavía no ha llegado ningún mensaje de un cliente.');
  } catch { /* el resumen sale igual */ }
  lineas.push('Si un lunes no llega este resumen, revisar que el agente esté encendido.');
  informar(`Resumen de la semana — ${canal}`, lineas.join('\n'));
  return lineas;
}

// Arranca la vigilancia periódica. Devuelve el intervalo para poder pararlo en tests.
function iniciarVigilancia(deps, minutos = 30) {
  const correr = async () => {
    try {
      await revisarSaludDelNegocio(deps);
      if (deps.resumenSemana && tocaResumen(new Date())) await enviarResumenSemanal(deps);
    } catch (e) {
      console.error('[vigilancia] fallo al revisar:', e.message);
    }
  };
  const intervalo = setInterval(correr, minutos * 60 * 1000);
  if (intervalo.unref) intervalo.unref(); // que no impida cerrar el proceso
  return intervalo;
}

// Solo para las pruebas: olvidar avisos ya dados.
function reiniciarEstado() {
  _ultimoAviso.clear();
  _resumenEnviado.clear();
  _otro.fallos = 0;
  _otro.avisado = false;
}

module.exports = {
  revisarSaludDelNegocio,
  iniciarVigilancia,
  enviarResumenSemanal,
  tocaResumen,
  diasHabilesEntre,
  reiniciarEstado,
  DIAS_HABILES_SIN_ACTIVIDAD,
  DIAS_AVISO_TOKEN,
  negocio, // reexportado por comodidad para los agentes
};
