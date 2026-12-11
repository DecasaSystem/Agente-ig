'use strict'
// ── Modo "solo comentarios": el agente atiende los comentarios y el equipo los DM ───────
//
// Decisión del dueño (2026-12-09): por ahora Elena NO conversa por DM. Lo que hace es:
//   1. Responder cada comentario de las publicaciones como lo haría una persona del equipo
//      (no con plantillas fijas): agradece un elogio, y a quien pregunta precio, medidas,
//      disponibilidad… le dice que ya le escribimos al interno. NUNCA da precios ni
//      información larga en público.
//   2. Al que pregunta (producto, ubicación, horario o una queja), le escribe UN mensaje
//      privado: saludo natural y lo que pidió — el catálogo de lo que le interesó
//      (deducido del comentario, de la foto o del texto de la publicación), o las
//      direcciones / el horario, que pone el código (infoParaDm) — invitándolo a preguntar.
//   3. Y ahí se calla: lo que el cliente conteste en el DM lo responde el equipo, sin que
//      se note el paso de la IA a una persona (por eso nunca dice que es un bot ni usa el
//      nombre "Elena"). Cuando contesta, index.js (avisarAlEquipo) crea la tarjeta en
//      Redes como si hubiera pedido un asesor.
//
// La conversación completa por DM (index.js → _handleMessage) sigue intacta: se vuelve a
// encender con IG_MODO=completo.
//
// Cómo llega un comentario (2026-12-10, para que ninguno se pierda ni quede mal):
//   recibir(value)  → filtros rápidos y a la BANDEJA (ig_comentarios_cola) con un retraso
//                     humano de 30–90 s. Una respuesta en 2 s delata que es automática.
//   procesarCola()  → el worker toma los que ya toca y llama a atender(). Cada paso
//                     (decisión, DM, respuesta pública) queda anotado: un reinicio de Render
//                     a mitad de camino no repite lo ya enviado ni deja el comentario sin
//                     respuesta. Lo que falla por algo pasajero se reintenta.
//   atender()       → PRIMERO el mensaje privado y DESPUÉS la respuesta pública, que dice
//                     "ya te escribimos" solo si el privado de verdad salió. Si no salió,
//                     dice "escríbenos al interno" y avisa por Telegram.
//
// Por qué IA y no solo reglas, si lo público no se puede deshacer: las reglas dejaban sin
// respuesta los elogios y contestaban siempre lo mismo (en una publicación con 40
// comentarios, 40 veces "¡Hola! 😊 Ya te escribimos al privado", que se ve robótico). Para
// que el modelo no pueda meter la pata en público hay barandas en el código, no solo en el
// prompt:
//   · los insultos y las quejas fuertes se filtran ANTES con reglas y van a una persona;
//   · el modelo solo elige un tipo de una lista cerrada y escribe una frase corta;
//   · el texto se revisa (sin cifras, "$", enlaces, @, género, muebles sin respaldo, ni
//     decir que es un bot) y si no pasa se usa una plantilla;
//   · qué mueble le interesa lo decide el código con algo que lo respalde, no el modelo;
//   · los datos de sedes y horario y el enlace del catálogo los pone el código;
//   · si OpenAI falla, se cae a la clasificación por reglas de antes.
//
// Límites (contra sorteos, avalanchas y spam):
//   · a quien comenta varias veces se le escribe cada vez (dueño, 2026-12-10: "hay gente
//     que le gusta mucho comentar y es mejor atenderlos"), con dos frenos: no dos DM en
//     MINUTOS_ENTRE_DM (tres comentarios seguidos no son tres mensajes en un minuto) y
//     como mucho MAX_DM_PERSONA_DIA al día;
//   · como mucho MAX_COMENTARIOS_PERSONA_DIA comentarios de una persona al día pasan por el
//     modelo; los demás se ignoran;
//   · en publicaciones de sorteo los comentarios de participación ("participo @ana") no
//     se responden;
//   · un tope de DMs por hora para todo (IG_MAX_DM_HORA); al pasarlo, avisa por Telegram.
//   · a quien ya está hablando con el equipo no se le escribe nada automático: se le
//     responde "seguimos por el interno" y el asesor recibe el aviso.
//
// Todo llega inyectado para poder probarlo sin red ni base de datos.

const MAX_PUBLICA = 220
const MAX_SALUDO  = 450
// Si ya le escribimos por un comentario hace menos de esto, no se le vuelve a dar la
// bienvenida como si fuera nuevo ("¡Hola de nuevo!").
const DIAS_YA_CONTACTADO = 30
// Lo que muestra una publicación (texto y foto, que pasa por visión): se mira una vez y se
// recuerda un día; en una publicación con muchos comentarios no hace falta mirarla cada vez.
const CACHE_PUBLICACION_MS = 24 * 60 * 60 * 1000
const MAX_DM_PERSONA_DIA = 10
const MINUTOS_ENTRE_DM = 10
const MAX_COMENTARIOS_PERSONA_DIA = 10
// Reintentos de la bandeja: al minuto, a los 5 y a los 15. Después, se da por perdido y se
// avisa por Telegram.
const ESPERAS_REINTENTO_SEG = [60, 300, 900]
const MAX_INTENTOS = ESPERAS_REINTENTO_SEG.length + 1

const TIPOS = new Set(['consulta', 'elogio', 'ubicacion', 'horario', 'queja', 'ignorar'])

const PALABRAS_DE_BOT = /\b(bot|chatbot|ia|i\.a\.|inteligencia artificial|asistente virtual|asesora virtual|robot|automatic[oa]|soy elena)\b/i

// Publicaciones de sorteo: allá "participo @ana @juan" es participación, no una consulta.
const ES_SORTEO = /\b(sorteo|sorteamos|concurso|giveaway|rifa|rifamos|dinamica|ganador(a|es)?|participa(r|n)?)\b/

function normalizar(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

// Quita las menciones (@amiga) para saber si el comentario dice algo más que etiquetar.
function sinMenciones(texto) {
  return String(texto ?? '').replace(/@[\w.]+/g, '').trim()
}

// Por qué NO se puede publicar un texto (o null si se puede). Las mismas barandas para el
// mensaje privado, que tampoco debe llevar precios (el enlace lo pone el código).
function motivoInseguro(texto, max) {
  const t = String(texto ?? '').trim()
  if (!t) return 'vacío'
  if (t.length > max) return 'largo'
  if (/\$|\d{3,}|\d[.,]\d{3}/.test(t)) return 'cifras'
  if (/\b(mil|millon|millones|pesos|cop|lucas|barato|descuento|promo)\b/i.test(normalizar(t))) return 'plata'
  if (/https?:\/\/|www\.|\.com\b|\.co\b/i.test(t)) return 'enlace'
  if (/@\w/.test(t)) return 'mención'
  if (PALABRAS_DE_BOT.test(normalizar(t))) return 'dice que es un bot'
  return null
}

function textoSeguro(texto, max) {
  return motivoInseguro(texto, max) ? null : String(texto).trim()
}

// Variantes de respaldo para cuando el modelo falla o su texto no pasa la revisión. Varias,
// para que una publicación con muchos comentarios no tenga la misma frase repetida.
const RESPALDO_PUBLICO = {
  consulta: [
    '¡Hola! 😊 Ya te escribimos al interno para darte toda la información 📩',
    '¡Claro que sí! Te acabamos de escribir por privado con todos los detalles 💬',
    '¡Hola! Revisa tus mensajes, ya te escribimos para ayudarte 😊📩',
  ],
  elogio: [
    '¡Muchas gracias! 😊 Aquí estamos siempre para servirte 🛋️',
    '¡Gracias por tu cariño! 🤍 Nos alegra mucho que te guste',
    '¡Qué lindo leerte! Gracias 😊 Aquí estamos para lo que necesites',
  ],
  queja: [
    'Hola, lamentamos mucho lo ocurrido 🙏 Ya te escribimos al interno para ayudarte',
  ],
  ubicacion: [
    '¡Hola! 😊 Te escribimos al interno con la dirección de nuestras tiendas 📍',
    '¡Claro! Revisa tus mensajes, ahí te dejamos nuestras direcciones 📍😊',
  ],
  horario: [
    '¡Hola! 😊 Te escribimos al interno con nuestro horario de atención 🕘',
    '¡Claro! Ya te enviamos el horario por mensaje privado 😊',
  ],
}

// Cuando NO se le escribió al interno en esta ocasión, la respuesta pública no puede decir
// "ya te escribimos". Son textos fijos a propósito: la IA los escribió pensando en el caso
// normal.
const PUBLICO_SIN_DM = {
  // Ya se le había escrito por esta misma publicación (o ya van varios hoy).
  yaEscrito: [
    '¡Ya te escribimos al interno! 😊 Revisa tus mensajes 📩',
    '¡Hola! Ya seguimos por mensaje privado 😊',
  ],
  // Lo está atendiendo el equipo por DM: el asesor recibe el aviso.
  conElEquipo: [
    '¡Seguimos por el interno! 😊',
    '¡Hola! Ya te respondemos por mensaje privado 😊',
  ],
  // El DM no salió (Meta lo rechazó, tope por hora…): que nos escriba él.
  escribenos: [
    '¡Hola! 😊 Escríbenos al interno y con gusto te damos toda la información 📩',
    '¡Con gusto! Escríbenos por mensaje privado y te contamos todo 😊',
  ],
}

// Los que reciben mensaje al interno. El elogio no: un "gracias" en público basta.
const CON_DM = new Set(['consulta', 'queja', 'ubicacion', 'horario'])

// "Te damos la bienvenida" y no "bienvenido": no sabemos si es hombre o mujer.
const respaldoSaludo = (empresa) => ({
  nuevo: [
    `¡Hola! 😊 Te damos la bienvenida a ${empresa}, qué bueno que te haya gustado.`,
    `¡Hola! Muchas gracias por escribirnos, te damos la bienvenida a ${empresa} 🛋️`,
  ],
  deNuevo: [
    '¡Hola de nuevo! 😊 Qué bueno tenerte por aquí otra vez.',
  ],
  queja: [
    'Hola, vimos tu comentario y lamentamos mucho lo que pasó 🙏 Cuéntanos por aquí qué ocurrió y, si tienes, tu número de pedido, para ayudarte lo antes posible.',
  ],
})

// Opcional y como un favor para el cliente, no como requisito.
const SUGERENCIA_CELULAR = '📲 Si quieres una asesoría más completa, puedes dejarnos tu número de celular y un asesor te contacta (es opcional).'

// Ejemplos para cuando no se sabe qué le gustó (la sospecha de la foto va de primero).
const EJEMPLOS_GENERALES = ['sofás', 'comedores', 'sillas', 'relojes', 'camas']

// El privado termina SIEMPRE en una pregunta que acerca a decidir, y es lo último que lee
// (informe 2026-12-11: el horario y el celular quedaban después y la pregunta se perdía).
const CIERRES = [
  '¿Cuál te gustó más? Cuéntanos y te damos su precio exacto y más fotos 😊',
  '¿Alguno te llamó la atención? Dinos cuál y te contamos todo: precio, medidas y fotos 🤗',
  '¿Cuál te imaginas en tu espacio? Cuéntanos y te ayudamos a elegir 😊',
]

const pesosCO = n => `$${Number(n ?? 0).toLocaleString('es-CO')}`

// Quita las preguntas del saludo de la IA: la pregunta del privado la pone el sistema, al
// final (caso real del 2026-12-11: "¿En qué podemos ayudarte hoy?" + catálogo + "cuéntanos
// qué te gusta").
const sinPreguntas = s => String(s ?? '').replace(/\s*¿[^?]*\?/g, '').trim()

const elegirAzar = (lista, azar = Math.random) => lista[Math.floor(azar() * lista.length) % lista.length]

// Muebles que el saludo de la IA podría nombrar. Solo puede nombrar los que están
// respaldados por algo real (lo que dijo el cliente, lo que muestra la publicación o la
// categoría que eligió el código): así no vuelve a pasar lo de las "sillas de comedor" en
// una publicación de relojes.
const MUEBLES = ['silla', 'sillita', 'mesa', 'sofa', 'sofacama', 'cama', 'comedor', 'reloj', 'espejo',
  'lampara', 'colchon', 'cuna', 'escritorio', 'cajonero', 'cajonera', 'bife', 'comoda', 'puff',
  'consola', 'estante', 'repisa', 'banca', 'camarote', 'litera', 'nochero', 'throw', 'sala',
  'butaco', 'poltrona', 'modular', 'alcoba', 'protector', 'cuadro', 'lienzo']

function mueblesNombrados(texto) {
  const t = normalizar(texto)
  return MUEBLES.filter(m => new RegExp(`\\b${m}(s|es)?\\b`).test(t))
}

// "Interesado", "bienvenida"…: no sabemos si es hombre o mujer.
const CON_GENERO = /\b(interesad|bienvenid|encantad|querid)[oa]s?\b/

// Errores que se reintentan en la bandeja (un fallo pasajero de Meta o de la red).
class ErrorReintentable extends Error {}

function construirPromptSistema(negocio) {
  const empresa  = negocio?.nombreEmpresa ?? 'la tienda'
  const sedes    = typeof negocio?.sedesAbiertas === 'function' ? negocio.sedesAbiertas() : []
  const ciudades = [...new Set(sedes.map(x => x.ciudad).filter(Boolean))].join(' y ')
  return [
    `Eres parte del equipo de redes de ${empresa}, fábrica de muebles${ciudades ? ` con tiendas en ${ciudades}` : ''}.`,
    'Respondes los comentarios de las publicaciones de Instagram en nombre de la marca, como lo haría una persona del equipo: cálida, cercana, natural, en español de Colombia.',
    'NUNCA digas ni insinúes que eres un bot, una IA o un asistente virtual, y no te presentes con ningún nombre.',
    'No sabes si la persona es hombre o mujer: usa frases neutras. Nada de "bienvenido/a", "interesado/a", "encantado/a": di "te damos la bienvenida", "qué bueno que te guste".',
    '',
    'Clasifica el comentario en UNO de estos tipos:',
    '- "consulta": pregunta o muestra interés de compra: precio, valor, "cuánto", medidas, colores, telas, materiales, disponibilidad, envíos, formas de pago, crédito, catálogo, "info", "me interesa", "lo quiero", "lo necesito", pide que le escriban.',
    '- "elogio": felicita, le gusta, emojis positivos, "hermoso", "qué lindo", "me encanta" sin preguntar nada.',
    '- "ubicacion": pregunta dónde quedan las tiendas o si hay sede en una ciudad.',
    '- "horario": pregunta a qué hora abren o si atienden cierto día.',
    '- "queja": reclamo, mala experiencia, molestia con un pedido, una entrega o la atención.',
    '- "ignorar": solo etiqueta a otras personas, conversación entre otros usuarios, spam, publicidad de otra cuenta, o algo sin relación con la tienda.',
    'Si dice que le gusta Y pregunta algo, es "consulta".',
    'Si "es_sorteo" es true, los comentarios para participar ("participo", "yo quiero ganar", "me encantaría ganarlo", etiquetas a amigos) son "ignorar"; solo las preguntas de verdad (precio, dónde quedan, cómo comprar) se clasifican normal.',
    '',
    '"respuesta_publica" (va debajo del comentario y la lee todo el mundo):',
    '- Una o dos frases cortas (máximo 200 caracteres), con uno o dos emojis. Varía la redacción, no uses siempre la misma frase.',
    '- PROHIBIDO dar precios, cifras, medidas, disponibilidad, enlaces, promociones o datos del producto.',
    '- consulta: dile, con tus palabras, que ya le escribimos al interno / por privado para darle la información. Si "lo_que_le_interesa" trae un producto o un mueble, nómbralo con cariño (por ejemplo "¡El sofá cama Torello es una belleza! Te escribimos al interno con el precio y las medidas 😊"): quien lee los comentarios ve que le respondimos de ESE producto. Sin precio ni datos.',
    '- elogio: agradece de forma cercana (por ejemplo, que aquí estamos siempre para servirle).',
    '- queja: empatía breve y que ya le escribimos al interno para ayudarle. No discutas, no admitas culpa ni prometas nada.',
    '- ubicacion / horario: dile que ya le escribimos al interno con la dirección / el horario. NO escribas direcciones ni horas.',
    '- ignorar: deja "".',
    '',
    '"saludo_privado" (para consulta, queja, ubicacion y horario; si no, ""): el inicio del primer mensaje que le llega por DM. Máximo dos frases, sin precios, cifras ni enlaces. Salvo en una queja, SIN preguntas: la pregunta la pone el sistema al final del mensaje.',
    '- consulta: salúdalo y dale la bienvenida a la tienda. Si "lo_que_le_interesa" trae algo, menciónalo con naturalidad (el sistema agrega después los datos de ese producto, o el catálogo: no los menciones tú). Si "lo_que_le_interesa" es null, NO nombres NINGÚN mueble ni producto, ni lo adivines por la publicación: solo saluda (el sistema le pregunta después qué le gustó).',
    '- Si "ya_le_escribimos" es true, no le des la bienvenida como si fuera nuevo: salúdalo de nuevo.',
    '- queja: salúdalo, lamenta lo ocurrido y pídele que nos cuente qué pasó y su número de pedido si lo tiene.',
    '- ubicacion / horario: solo un saludo cálido de una frase. NO escribas direcciones ni horas: el sistema las agrega después de tu saludo.',
    '',
    'Responde SOLO un JSON: {"tipo": "...", "respuesta_publica": "...", "saludo_privado": "..."}',
  ].join('\n')
}

function crearAgenteComentarios(deps) {
  const {
    openai, modelo = 'gpt-4o-mini',
    ig, db, catalogos, negocio,
    alertar = () => {}, log = console,
    cuentaPropiaId = () => null,
    // @usuario de la cuenta del negocio: segunda forma de reconocer los comentarios
    // propios, por si el id del webhook no coincide con el configurado.
    cuentaPropiaUsuario = () => null,
    registrarEnviadoPorIA = () => {},
    evento = () => {},
    // Lo de antes (index.js): se usa si la IA falla.
    respaldo = {},
    // ¿Qué muestra la publicación? (index.js → describirPublicacion: mira la foto). Si no
    // llega, solo se usa el texto de la publicación.
    describirPublicacion = async (mediaId) => {
      const d = mediaId && ig.getMediaDetails ? await ig.getMediaDetails(mediaId).catch(() => null) : null
      return { caption: String(d?.caption ?? '').slice(0, 600), categoria: null, producto: null, descripcion: '', fuente: null, permalink: d?.permalink ?? null }
    },
    nombreCategoria = () => null,
    // ¿El equipo ya está hablando con esta persona por DM? (tarjeta abierta en Redes o un
    // asesor le escribió hace poco). Si sí, no se le manda nada automático.
    loAtiendeElEquipo = async () => false,
    // Avisar al asesor que la persona que ya atiende comentó en otra publicación.
    avisarAlEquipo = async () => {},
    // Guardar en su perfil lo que se sabe que le interesó (va a Clientes → Redes).
    recordarInteres = async () => {},
    // Nombre, precio (calculado por el código), entrega y hoja del catálogo de UN producto.
    fichaProducto = () => null,
    // Lo que va en el DM de ubicación y horario. Sale de Gestión del sistema de ventas
    // (core/sedes-horario.js lo deja en negocio) o, mientras no lo haya, de negocio.json.
    // Al horario se le suman los días especiales de las próximas dos semanas.
    infoParaDm = (tipo) => {
      if (tipo === 'ubicacion') return negocio?.sedesPublico ? `Estas son nuestras tiendas 📍\n${negocio.sedesPublico}` : null
      if (tipo !== 'horario' || !negocio?.horarioPublico) return null
      const especiales = typeof negocio.proximosDiasEspeciales === 'function' ? negocio.proximosDiasEspeciales({ dias: 15 }) : []
      return `Nuestro horario de atención 🕘\n${negocio.horarioPublico}` +
        (especiales.length ? `\n\nDías especiales:\n${especiales.map(d => `• ${d}`).join('\n')}` : '')
    },
    // ¿Cuándo responde el equipo, si ahora no hay nadie? null = hay alguien atendiendo.
    // index.js lo saca de core/horario.js ("mañana a partir de las 8am").
    proximaAtencion = () => null,
    // ¿Elena contesta el interno cuando el cliente responde? (IG_RESPUESTAS_ELENA_DM > 0 o
    // modo completo). Si sí, fuera de horario no se le dice "te respondemos a las 8": sería
    // falso, Elena le contesta en el acto.
    elenaContestaElInterno = () => false,
    // Qué hay en una categoría, del inventario: { desde, enExistencia } o null. Con eso
    // "¿precio?" recibe un precio real aunque no se sepa el producto exacto.
    resumenCategoria = () => null,
    // Retraso humano antes de responder (segundos). En las pruebas, 0.
    retrasoSegundos = () => 30 + Math.round(Math.random() * 60),
    maxDmPorHora = 60,
    azar = Math.random,
    ahora = () => Date.now(),
  } = deps

  const promptSistema = construirPromptSistema(negocio)
  const RESPALDO_SALUDO = respaldoSaludo(negocio?.nombreEmpresa ?? 'nuestra tienda')
  const publicaciones = new Map() // mediaId -> { promesa, ts }
  let ultimoAvisoTope = 0

  // Una publicación se mira una sola vez (la foto pasa por visión): con 40 comentarios en
  // la misma publicación no se paga 40 veces. Se guarda la PROMESA, así diez comentarios
  // que llegan a la vez a una publicación nueva esperan la misma mirada.
  function publicacionDe(mediaId) {
    const vacia = { caption: '', categoria: null, producto: null, descripcion: '', fuente: null, permalink: null }
    if (!mediaId) return Promise.resolve(vacia)
    const guardada = publicaciones.get(mediaId)
    if (guardada && ahora() - guardada.ts < CACHE_PUBLICACION_MS) return guardada.promesa
    const promesa = Promise.resolve()
      .then(() => describirPublicacion(mediaId))
      .then(d => ({ ...vacia, ...(d ?? {}) }))
      .catch(() => vacia)
    publicaciones.set(mediaId, { promesa, ts: ahora() })
    if (publicaciones.size > 300) publicaciones.delete(publicaciones.keys().next().value)
    return promesa
  }

  // Qué le interesa, decidido por el CÓDIGO con algo que lo respalde, de lo más seguro a lo
  // menos:
  //   1. lo que el cliente nombra en su comentario ("¿tienen espejos?" en un reloj → espejos);
  //   2. la foto exacta de un producto del catálogo (o su nombre escrito en la foto);
  //   3. lo que dice el texto de la publicación ("Nuevo reloj Angel");
  //   4. lo que la visión reconoce en la foto (una foto de ambiente puede engañar, por eso
  //      va de último, y si ve varios muebles distintos no decide: ver describirPublicacion).
  // Si nada lo respalda, null: no se adivina, se le pregunta.
  //
  // Dueño, 2026-12-10: lo 4 es una SOSPECHA, no un dato. Con ella no se manda el catálogo de
  // esa categoría ni se nombra el mueble: se le pregunta qué le gustó, con ejemplos (el que
  // sospecha la visión de primero), y se le manda el catálogo general. Si responde
  // "relojes", el equipo le manda ese.
  function interesDe(texto, pub) {
    const deTexto = t => respaldo.categoriasDeTexto?.(t) ?? []
    const nombre = clave => nombreCategoria(clave) ?? String(clave).replace(/[_-]+/g, ' ')
    const delComentario = deTexto(texto)[0]
    if (delComentario) return { clave: delComentario, nombre: nombre(delComentario), producto: null, fuente: 'comentario' }
    const exacta = pub.categoria && pub.fuente !== 'visión'
    if (exacta) return { clave: pub.categoria, nombre: nombre(pub.categoria), producto: pub.producto ?? null, fuente: pub.fuente ?? 'foto' }
    const delCaption = deTexto(pub.caption)[0]
    if (delCaption) return { clave: delCaption, nombre: nombre(delCaption), producto: null, fuente: 'texto de la publicación' }
    if (pub.categoria) return { clave: pub.categoria, nombre: nombre(pub.categoria), producto: pub.producto ?? null, fuente: 'visión' }
    return null
  }

  async function decidirConIA({ texto, pub, interes, yaLeEscribimos, esRespuestaEnHilo, esSorteo }) {
    const usuario = JSON.stringify({
      comentario: texto,
      texto_de_la_publicacion: pub.caption || '(sin texto)',
      lo_que_le_interesa: interes ? (interes.producto ? `${interes.nombre} (${interes.producto})` : interes.nombre) : null,
      ya_le_escribimos: yaLeEscribimos,
      es_respuesta_dentro_de_un_hilo: esRespuestaEnHilo,
      es_sorteo: esSorteo,
    })
    const r = await openai.chat.completions.create({
      model: modelo,
      temperature: 0.8,
      max_tokens: 300,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: promptSistema },
        { role: 'user', content: usuario },
      ],
    }, { timeout: 20000 })
    const json = JSON.parse(r.choices?.[0]?.message?.content ?? '{}')
    const tipo = TIPOS.has(json.tipo) ? json.tipo : null
    if (!tipo) throw new Error(`tipo inválido: ${json.tipo}`)
    return {
      tipo,
      respuestaPublica: String(json.respuesta_publica ?? '').trim(),
      saludoPrivado:    String(json.saludo_privado ?? '').trim(),
      fuente: 'ia',
    }
  }

  // Lo de antes, por reglas: si OpenAI no responde, el comentario igual se atiende.
  function decidirPorReglas(texto) {
    const tipoViejo = respaldo.clasificarComentario?.(texto) ?? null
    const tipo = tipoViejo === 'catalogo' ? 'consulta'
      : tipoViejo === 'hostil' ? 'queja'
      : tipoViejo ?? 'ignorar'
    return { tipo, respuestaPublica: '', saludoPrivado: '', fuente: 'reglas' }
  }

  // Un texto de la IA solo se usa si además de ser seguro no le pone género al cliente ni
  // nombra un mueble que nada respalda. Cuando se descarta, queda en el log el porqué: así
  // se ve si el prompt necesita ajuste (si se descarta mucho, se ve robótico).
  function textoValido(textoIA, max, respaldoMuebles, que) {
    if (!textoIA) return null
    let motivo = motivoInseguro(textoIA, max)
    const t = String(textoIA).trim()
    if (!motivo && CON_GENERO.test(normalizar(t).replace(/\b(la|una|tu|su) bienvenida\b/g, ''))) motivo = 'género'
    if (!motivo) {
      const permitidos = new Set(mueblesNombrados(respaldoMuebles))
      const sobran = mueblesNombrados(t).filter(m => !permitidos.has(m))
      if (sobran.length) motivo = `nombra ${sobran.join(', ')} sin respaldo`
    }
    if (motivo) {
      log.info?.(`[comentario] texto de la IA descartado (${que}: ${motivo}): "${t.slice(0, 120)}"`)
      evento(null, 'comentario_texto_descartado', `${que}: ${motivo}`)
      return null
    }
    return t
  }

  function catalogoDe(interes) {
    if (!interes) return null
    const c = catalogos?.resolver?.(interes.clave) ?? catalogos?.resolver?.(interes.nombre)
    return c?.url && c.fuente !== 'portada' ? c : null
  }

  // El privado, en este orden (informe 2026-12-11): lo que le contamos → cuándo le
  // contestan, si estamos fuera de horario → la sugerencia del celular → la pregunta, que
  // es lo último que lee y lo deja decidiendo.
  // Fuera de horario (un sábado en la tarde, un domingo, un festivo) se le dice con
  // naturalidad cuándo le contestan, para que no sienta que lo dejaron hablando solo. Si
  // Elena contesta el interno, se le dice eso: el asesor solo confirma lo que haga falta.
  function mensajePrivado(decision, datos) {
    const { cuerpo, pregunta } = armarPrivadoSinCelular(decision, datos)
    let cuando = null
    try { cuando = proximaAtencion() } catch { cuando = null }
    let horario = null
    if (cuando) {
      let contesta = false
      try { contesta = !!elenaContestaElInterno() } catch { contesta = false }
      horario = contesta && decision.tipo !== 'queja'
        ? `Si nos escribes ahora, te respondemos por aquí mismo 😊 Y lo que haya que confirmar con un asesor te lo confirmamos ${cuando}.`
        : `Te cuento que en este momento estamos fuera de horario, pero ${cuando} te respondemos con todo el gusto 🙌`
    }
    return [cuerpo, horario, decision.tipo === 'queja' ? null : SUGERENCIA_CELULAR, pregunta].filter(Boolean).join('\n\n')
  }

  // "💰 En camas tenemos opciones desde $1.280.000 y 4 modelos en existencia para entrega
  // inmediata." Cifras del inventario (index.js → resumenCategoria), nunca del modelo.
  function lineaCategoria(interes, nombreCat) {
    let r = null
    try { r = interes ? resumenCategoria(interes.clave) : null } catch { r = null }
    if (!r || !(Number(r.desde) > 0)) return null
    const n = Number(r.enExistencia) || 0
    const existencia = n > 0 ? ` y ${n === 1 ? '1 modelo' : `${n} modelos`} en existencia para entrega inmediata` : ''
    return `💰 En ${nombreCat} tenemos opciones desde ${pesosCO(r.desde)}${existencia}.`
  }

  // "relojes, sofás, comedores o sillas": lo que la foto parece (si algo) y otros de lo que
  // vendemos, para que sepa qué escribir.
  function ejemplosPara(posible) {
    const lista = [posible?.nombre, ...EJEMPLOS_GENERALES].filter(Boolean).map(x => String(x).toLowerCase())
    const unicos = [...new Set(lista)].slice(0, 4)
    return `${unicos.slice(0, -1).join(', ')} o ${unicos[unicos.length - 1]}`
  }

  // El catálogo general (la portada con todos los de Gestión), si lo hay.
  function catalogoGeneral() {
    const c = catalogos?.resolver?.('todos')
    return c?.url ?? null
  }

  function preguntaConEjemplos(posible) {
    return `¿Qué fue lo que más te gustó de la publicación? Cuéntanos, por ejemplo: ${ejemplosPara(posible)}, y te mandamos ese catálogo con fotos y medidas 😊`
  }

  // Dueño, 2026-12-10: recomendarle (sin obligarlo) que nos deje su celular para asesorarlo
  // mejor. Va en todos los privados menos el de una queja, justo antes de la pregunta final
  // (mensajePrivado). Si lo deja, index.js lo guarda en su perfil y sale en la tarjeta del
  // equipo (Clientes → Redes).
  //
  // Devuelve { cuerpo, pregunta }: lo que le contamos y la pregunta que lo deja decidiendo.
  function armarPrivadoSinCelular(decision, { interes, posible = null, yaLeEscribimos, respaldoMuebles }) {
    if (decision.tipo === 'queja') {
      return { cuerpo: textoValido(decision.saludoPrivado, MAX_SALUDO, respaldoMuebles, 'saludo') ?? elegirAzar(RESPALDO_SALUDO.queja, azar), pregunta: null }
    }
    const saludoIA = textoValido(decision.saludoPrivado, MAX_SALUDO, respaldoMuebles, 'saludo')
    // La pregunta la pone el sistema: si el saludo de la IA trae una ("¿En qué podemos
    // ayudarte hoy?"), quedan dos que se pisan (casos reales del 2026-12-10 y 2026-12-11).
    const sinPregunta = sinPreguntas(saludoIA)
    const saludo = sinPregunta.length >= 8 ? sinPregunta : elegirAzar(yaLeEscribimos ? RESPALDO_SALUDO.deNuevo : RESPALDO_SALUDO.nuevo, azar)
    const cat = catalogoDe(interes)
    const nombreCat = interes ? String(interes.nombre).toLowerCase() : ''

    // Ubicación y horario: los datos los pone el código, nunca el modelo. Si la
    // publicación deja ver qué mueble le gustó, se le suma ese catálogo.
    if (decision.tipo === 'ubicacion' || decision.tipo === 'horario') {
      const info = infoParaDm(decision.tipo)
      const partes = [saludo]
      if (info) partes.push(info)
      if (cat) partes.push(`Y si quieres ir mirando, aquí está nuestro catálogo de ${nombreCat} 👇\n${cat.url}`)
      return { cuerpo: partes.join('\n\n'), pregunta: cat ? '¿Te gustó algo de la publicación? Cuéntanos y te damos su precio y fotos 😊' : '¿Te podemos ayudar con algo más? 😊' }
    }
    // Se sabe QUÉ producto le gustó (lo nombra la publicación, es la foto del catálogo o
    // su nombre sale en la foto): se le habla de ESE producto, no se le manda un catálogo
    // (dueño, 2026-12-11: comentó la silla Nube giratoria y le llegó el de comedores).
    let ficha = null
    if (interes?.producto) { try { ficha = fichaProducto(interes.producto) } catch { ficha = null } }
    if (ficha?.texto) {
      const verla = ficha.url ?? cat?.url ?? null
      return {
        cuerpo: [saludo, ficha.texto, verla ? `Aquí puedes ver más 👇\n${verla}` : null].filter(Boolean).join('\n\n'),
        // La pregunta sale de lo que de verdad hay (medidas o colores del producto, fotos):
        // antes ofrecía "los colores disponibles" de productos sin colores en la base.
        pregunta: ficha.pregunta ?? '¿Quieres que te mande más fotos para que lo veas de cerca? 😊',
      }
    }
    // Se sabe la categoría pero no el producto: precio "desde" y cuántos hay en existencia,
    // del inventario, para que "¿precio?" reciba un precio (informe 2026-12-11).
    const enCategoria = lineaCategoria(interes, nombreCat)
    if (cat) {
      return {
        cuerpo: [saludo, enCategoria, `Te comparto nuestro catálogo de ${nombreCat} 👇\n${cat.url}`].filter(Boolean).join('\n\n'),
        pregunta: elegirAzar(CIERRES, azar),
      }
    }
    // Sin catálogo que lo respalde no se manda uno cualquiera: se le pregunta, y la
    // conversación sigue.
    if (interes) {
      const general = catalogoGeneral()
      return {
        cuerpo: [saludo, enCategoria, general ? `Aquí puedes ver todos nuestros catálogos 👇\n${general}` : null].filter(Boolean).join('\n\n'),
        pregunta: `¿Qué te gustó de ${nombreCat}? Cuéntanos y te compartimos fotos, medidas y precio 😊`,
      }
    }
    const general = catalogoGeneral()
    return {
      cuerpo: [saludo, general ? `Aquí puedes ver todos nuestros catálogos 👇\n${general}` : null].filter(Boolean).join('\n\n'),
      pregunta: preguntaConEjemplos(posible),
    }
  }

  // ── Filtros que no necesitan base de datos ni modelo ─────────────────────────────
  function filtrar(value) {
    const commentId = value?.id
    const texto     = String(value?.text ?? '')
    const usuarioId = value?.from?.id ?? null
    const usuario   = value?.from?.username ?? null
    const mediaId   = value?.media?.id ?? null
    // padreId: el comentario principal del hilo. Instagram solo deja responder comentarios
    // principales (a una respuesta, Meta devuelve el error 100, visto el 2026-12-10).
    const padreId   = value?.parent_id ?? null
    const info = { commentId, texto, usuarioId, usuario, mediaId, enHilo: !!padreId, padreId }

    if (!commentId) return { ...info, motivo: 'sin id' }
    const propio = cuentaPropiaUsuario()
    if ((usuarioId && usuarioId === cuentaPropiaId()) ||
        (usuario && propio && normalizar(usuario) === normalizar(String(propio).replace(/^@/, '')))) {
      return { ...info, motivo: 'comentario propio' }
    }
    // Solo etiquetas a amigos ("@maria mira"): no hay nada que contestar.
    if (!sinMenciones(texto).replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]/gu, '')) {
      return { ...info, motivo: 'solo menciones' }
    }
    // Insultos o acusaciones: nada en automático, lo ve una persona. Discutir en público
    // solo alimenta el hilo.
    if (respaldo.comentarioEsHostil?.(texto)) return { ...info, motivo: 'hostil' }
    return { ...info, motivo: null }
  }

  function alertarHostil(f) {
    alertar('Comentario negativo en Instagram', `@${f.usuario ?? f.usuarioId}: "${f.texto.slice(0, 300)}" — no se respondió en automático, revisarlo.`)
    log.info?.('[comentario] hostil, se deja a una persona', f.commentId)
  }

  // ── El trabajo de verdad ─────────────────────────────────────────────────────
  // `progreso` es lo que ya se hizo en un intento anterior (decisión, DM, pública) y
  // `guardar` lo anota. `ultimoIntento`: si es el último, un fallo ya no se reintenta.
  async function atender(value, { progreso = {}, guardar = async () => {}, ultimoIntento = true } = {}) {
    const f = filtrar(value)
    if (f.motivo) {
      if (f.motivo === 'hostil') alertarHostil(f)
      return { accion: 'nada', motivo: f.motivo }
    }
    const { commentId, texto, usuarioId, usuario, mediaId, enHilo, padreId } = f

    // Spam: una persona que comenta sin parar no puede costar una llamada al modelo por
    // comentario. Solo se mira la primera vez (no en un reintento).
    if (!progreso.decision && usuarioId && db.contarComentariosUsuario) {
      const hoy = await db.contarComentariosUsuario(usuarioId, 24).catch(() => 0)
      if (hoy > MAX_COMENTARIOS_PERSONA_DIA) return { accion: 'nada', motivo: 'demasiados comentarios hoy' }
    }

    const [pub, ultimoDm] = await Promise.all([
      publicacionDe(mediaId),
      usuarioId ? db.getUltimoDmComentario(usuarioId).catch(() => null) : null,
    ])
    const yaLeEscribimos = !!ultimoDm && ahora() - new Date(ultimoDm).getTime() < DIAS_YA_CONTACTADO * 86400000
    const esSorteo = ES_SORTEO.test(normalizar(pub.caption))
    const candidato = interesDe(texto, pub)
    // Lo de la visión sola es una sospecha: sirve de ejemplo para la pregunta, nada más.
    const posible = candidato?.fuente === 'visión' ? candidato : null
    const interes = posible ? null : candidato
    // Lo único que la IA puede nombrar: lo que dijo el cliente, lo que muestra la
    // publicación y lo que eligió el código. La descripción de la visión solo cuando hay
    // algo seguro: si no, la IA terminaría nombrando el mueble que el código no confirmó.
    const respaldoMuebles = [texto, pub.caption, interes && pub.descripcion, pub.producto, interes?.nombre].filter(Boolean).join(' ')

    // En un sorteo, comentar etiquetando amigos es participar: no se responde.
    if (esSorteo && /@[\w.]/.test(texto) && !progreso.decision) {
      return { accion: 'nada', motivo: 'participación en sorteo' }
    }

    let decision = progreso.decision
    if (!decision) {
      try {
        decision = await decidirConIA({ texto, pub, interes, yaLeEscribimos, esRespuestaEnHilo: enHilo, esSorteo })
      } catch (e) {
        log.warn?.('[comentario] la IA no respondió, se usan las reglas:', e.message)
        decision = decidirPorReglas(texto)
      }
      progreso.decision = decision
      await guardar(progreso)
    }
    decision.interes = interes
    decision.posible = posible

    // Dentro de un hilo (alguien le contesta a otro, o a nuestra respuesta) solo se
    // interviene si pregunta algo: agradecerle cada "gracias" sería una cadena sin fin.
    if (enHilo && !CON_DM.has(decision.tipo)) {
      return { accion: 'nada', motivo: `en hilo (${decision.tipo})`, decision }
    }
    if (decision.tipo === 'ignorar') return { accion: 'nada', motivo: 'ignorar', decision }

    if (decision.tipo === 'queja' && !progreso.quejaAvisada) {
      alertar('Queja en un comentario de Instagram', `@${usuario ?? usuarioId}: "${texto.slice(0, 300)}" — falta que una persona la atienda.`)
      progreso.quejaAvisada = true
    }

    const resultado = { accion: 'respondido', decision, publica: null, privada: null, sinDm: null }

    // 1) PRIMERO el mensaje privado: la respuesta pública depende de si de verdad salió.
    let publicaElegida = null
    if (CON_DM.has(decision.tipo) && !progreso.dmOk && !progreso.sinDm) {
      const sinDm = await motivoParaNoEscribir({ usuarioId, mediaId })
      if (sinDm) {
        progreso.sinDm = sinDm
        if (sinDm === 'conElEquipo') {
          await avisarAlEquipo(usuarioId, { texto, publicacion: pub.producto || pub.caption.replace(/\s+/g, ' ').slice(0, 80), permalink: pub.permalink }).catch(() => {})
        }
        await guardar(progreso)
      } else {
        const privada = progreso.privada ?? mensajePrivado(decision, { interes, posible, yaLeEscribimos, respaldoMuebles })
        progreso.privada = privada
        log.log?.(`[comentario] le interesa: ${interes ? `${interes.clave} (por ${interes.fuente})` : (posible ? `no se sabe (la foto parece ${posible.clave}) → se le pregunta` : 'no se sabe → se le pregunta')} · ${commentId}`)
        // Se anota como enviado por la IA para que su eco no se lea como un asesor escribiendo.
        if (usuarioId) registrarEnviadoPorIA(usuarioId, privada)
        const r = await ig.enviarRespuestaPrivada(commentId, privada)
        if (r.ok) {
          progreso.dmOk = true
          await guardar(progreso, { dmEnviado: true })
          // El historial se guarda con el id con el que esa persona escribe por DM (el que
          // devuelve Meta): es el que llega cuando contesta, y así la tarjeta sabe de qué
          // comentario viene. Si no coincide con el del comentario, queda en el log para
          // saberlo (pendiente de confirmar en producción, 2026-12-10).
          const idDm = r.destinatarioId || usuarioId
          if (r.destinatarioId && usuarioId && r.destinatarioId !== usuarioId) {
            log.warn?.(`[comentario] el id del comentario (${usuarioId}) no es el del DM (${r.destinatarioId}); se usa el del DM`)
            evento(r.destinatarioId, 'comentario_id_distinto', usuarioId)
          }
          log.log?.(`[comentario] privado enviado · ${commentId}`)
          if (idDm) await anotarDm(idDm, { idComentario: usuarioId, texto, pub, interes, privada, decision })
        } else if (r.reintentable && !ultimoIntento) {
          await guardar(progreso)
          throw new ErrorReintentable(`privado: ${r.codigo ?? r.status ?? ''} ${r.mensaje}`)
        } else {
          progreso.sinDm = 'escribenos'
          await guardar(progreso)
          alertar('No se pudo escribir al interno por un comentario',
            `@${usuario ?? usuarioId}: "${texto.slice(0, 200)}" — Meta respondió ${r.codigo ?? r.status ?? '?'} (${r.mensaje}). En público se le pidió que escriba al interno.`)
        }
      }
    }
    if (progreso.dmOk) resultado.privada = progreso.privada
    resultado.sinDm = progreso.sinDm ?? null

    // 2) La respuesta pública, según lo que pasó con el privado.
    if (!progreso.publicaOk) {
      if (progreso.sinDm) {
        publicaElegida = elegirAzar(PUBLICO_SIN_DM[progreso.sinDm], azar)
      } else if (RESPALDO_PUBLICO[decision.tipo]) {
        publicaElegida = textoValido(decision.respuestaPublica, MAX_PUBLICA, respaldoMuebles, 'pública')
          ?? elegirAzar(RESPALDO_PUBLICO[decision.tipo], azar)
      }
      if (publicaElegida) {
        // En un hilo se responde al comentario principal, mencionando a la persona para que
        // se vea a quién va (y a ella le llega la notificación).
        const publicaFinal = padreId && usuario ? `@${usuario} ${publicaElegida}` : publicaElegida
        const r = await ig.enviarRespuestaPublica(padreId ?? commentId, publicaFinal)
        if (r.ok) {
          progreso.publicaOk = true
          progreso.publica = publicaFinal
          await guardar(progreso)
        } else if (r.reintentable && !ultimoIntento) {
          await guardar(progreso)
          throw new ErrorReintentable(`pública: ${r.codigo ?? r.status ?? ''} ${r.mensaje}`)
        } else {
          alertar('No se pudo responder un comentario', `@${usuario ?? usuarioId}: "${texto.slice(0, 200)}" — Meta respondió ${r.codigo ?? r.status ?? '?'} (${r.mensaje}).`)
        }
        log.log?.(`[comentario] pública (${decision.tipo}, ${decision.fuente}${progreso.sinDm ? `, sin DM: ${progreso.sinDm}` : ''}) ${r.ok ? 'enviada' : 'FALLÓ'} · ${commentId}`)
      }
    }
    resultado.publica = progreso.publica ?? null
    evento(usuarioId, 'comentario', JSON.stringify({ tipo: decision.tipo, dm: !!progreso.dmOk, sinDm: progreso.sinDm ?? null, categoria: interes?.clave ?? null }))
    return resultado
  }

  // ¿Por qué NO escribirle al interno esta vez? null = sí se le escribe.
  async function motivoParaNoEscribir({ usuarioId, mediaId }) {
    if (usuarioId && await loAtiendeElEquipo(usuarioId).catch(() => false)) return 'conElEquipo'
    if (usuarioId && db.contarDmsComentarios) {
      const recientes = await db.contarDmsComentarios({ usuarioId, minutos: MINUTOS_ENTRE_DM }).catch(() => 0)
      if (recientes > 0) return 'yaEscrito'
      const suyos = await db.contarDmsComentarios({ usuarioId, horas: 24 }).catch(() => 0)
      if (suyos >= MAX_DM_PERSONA_DIA) return 'yaEscrito'
    }
    if (db.contarDmsComentarios && maxDmPorHora > 0) {
      const enLaHora = await db.contarDmsComentarios({ horas: 1 }).catch(() => 0)
      if (enLaHora >= maxDmPorHora) {
        if (ahora() - ultimoAvisoTope > 60 * 60 * 1000) {
          ultimoAvisoTope = ahora()
          alertar('Tope de mensajes por comentarios', `Ya van ${enLaHora} mensajes privados en la última hora (tope ${maxDmPorHora}). Mientras tanto, en público se les pide que escriban al interno. ¿Es un sorteo o algo se volvió viral? Se cambia con IG_MAX_DM_HORA.`)
        }
        return 'escribenos'
      }
    }
    return null
  }

  async function anotarDm(usuarioId, { idComentario, texto, pub, interes, privada, decision }) {
    // "Ya le escribimos" se consulta con el id del comentario (el que trae el próximo
    // comentario); el historial, con el del DM.
    await db.registrarDmComentario(idComentario || usuarioId).catch(() => {})
    // Queda en el historial del cliente: la tarjeta de Redes lo muestra y, si algún día
    // se enciende la conversación completa, Elena sabe por dónde llegó.
    // El enlace a la publicación va en la etiqueta: index.js (avisarAlEquipo) lo saca para
    // la tarjeta de Redes, y así el asesor abre la publicación que comentó.
    const queEra = pub.producto || pub.caption.replace(/\s+/g, ' ').slice(0, 80) || (interes?.nombre ?? '')
    const publicacion = `${queEra ? ` "${queEra}"` : ''}${pub.permalink ? ` · ${pub.permalink}` : ''}`
    await db.guardarMensaje(usuarioId, 'user', `[Comentó en la publicación${publicacion}] ${texto}`).catch(() => {})
    await db.guardarMensaje(usuarioId, 'assistant', privada).catch(() => {})
    // Solo lo seguro (no la sospecha de la visión: esa no llega aquí como interés).
    if (interes?.clave) {
      await Promise.resolve(recordarInteres(usuarioId, { categorias: [interes.clave], productos: interes.producto ? [interes.producto] : [] })).catch(() => {})
    }
    evento(usuarioId, 'comentario_a_dm', JSON.stringify({ tipo: decision.tipo, categoria: interes?.clave ?? null }))
  }

  // ── Entrada desde el webhook: a la bandeja ───────────────────────────────────────
  async function recibir(value) {
    const f = filtrar(value)
    if (f.motivo) {
      if (f.motivo === 'hostil') {
        // Se anota igual, para no avisar dos veces si Meta reentrega el evento.
        const nuevo = await db.encolarComentario({ commentId: f.commentId, usuarioId: f.usuarioId, mediaId: f.mediaId, datos: value })
          .then(n => { if (n) db.terminarComentario(f.commentId, 'omitido', 'hostil').catch(() => {}); return n })
          .catch(() => true)
        if (nuevo) alertarHostil(f)
      }
      return { accion: 'nada', motivo: f.motivo }
    }
    try {
      const nuevo = await db.encolarComentario({
        commentId: f.commentId, usuarioId: f.usuarioId, mediaId: f.mediaId, datos: value, retrasoSeg: retrasoSegundos(),
      })
      return nuevo ? { accion: 'en bandeja' } : { accion: 'nada', motivo: 'ya recibido' }
    } catch (e) {
      // Sin base no hay bandeja: se atiende en el momento, como antes, para no perderlo.
      log.warn?.('[comentario] no se pudo guardar en la bandeja, se atiende ya:', e.message)
      return manejar(value)
    }
  }

  // ── El worker: atiende lo que ya toca ───────────────────────────────────────────
  let trabajando = false
  async function procesarCola({ limite = 5 } = {}) {
    if (trabajando) return 0
    trabajando = true
    let atendidos = 0
    try {
      const filas = await db.tomarComentariosListos(limite)
      for (const fila of filas) {
        const progreso = fila.progreso ?? {}
        const ultimoIntento = fila.intentos + 1 >= MAX_INTENTOS
        try {
          const r = await atender(fila.datos, {
            progreso,
            guardar: (p, opciones) => db.guardarProgresoComentario(fila.commentId, p, opciones),
            ultimoIntento,
          })
          await db.terminarComentario(fila.commentId, r.accion === 'respondido' ? 'hecho' : 'omitido', r.motivo ?? null)
        } catch (e) {
          if (!ultimoIntento) {
            const espera = ESPERAS_REINTENTO_SEG[fila.intentos] ?? ESPERAS_REINTENTO_SEG.at(-1)
            log.warn?.(`[comentario] ${fila.commentId} falló (${e.message}), se reintenta en ${espera} s`)
            await db.reintentarComentario(fila.commentId, espera, e.message).catch(() => {})
          } else {
            await db.terminarComentario(fila.commentId, 'fallido', e.message).catch(() => {})
            alertar('Comentario sin atender', `${fila.commentId}: ${e.message}. Se intentó ${MAX_INTENTOS} veces; revisarlo a mano en Instagram.`)
          }
        }
        atendidos++
      }
    } catch (e) {
      log.warn?.('[comentario] la bandeja no respondió:', e.message)
    } finally {
      trabajando = false
    }
    return atendidos
  }

  // Atender en el momento, sin bandeja (si la base no deja encolar, y en las pruebas).
  async function manejar(value) {
    const f = filtrar(value)
    if (!f.motivo && !(await db.registrarComentario(f.commentId))) return { accion: 'nada', motivo: 'ya respondido' }
    return atender(value)
  }

  return { recibir, procesarCola, manejar, atender, filtrar }
}

module.exports = {
  crearAgenteComentarios, textoSeguro, motivoInseguro, sinMenciones, construirPromptSistema, mueblesNombrados,
  ErrorReintentable, MAX_INTENTOS,
}
