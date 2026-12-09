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
//      (deducido del comentario o del texto de la publicación), o las direcciones / el
//      horario, que pone el código (infoParaDm) — invitándolo a preguntar.
//   3. Y ahí se calla: lo que el cliente conteste en el DM lo responde el equipo, sin que
//      se note el paso de la IA a una persona (por eso nunca dice que es un bot ni usa el
//      nombre "Elena"). Cuando contesta, index.js (avisarAlEquipo) crea la tarjeta en
//      Redes como si hubiera pedido un asesor.
//
// La conversación completa por DM (index.js → _handleMessage) sigue intacta: se vuelve a
// encender con IG_MODO=completo.
//
// Por qué IA y no solo reglas, si lo público no se puede deshacer: las reglas dejaban sin
// respuesta los elogios y contestaban siempre lo mismo (en una publicación con 40
// comentarios, 40 veces "¡Hola! 😊 Ya te escribimos al privado", que se ve robótico). Para
// que el modelo no pueda meter la pata en público hay barandas en el código, no solo en el
// prompt:
//   · los insultos y las quejas fuertes se filtran ANTES con reglas y van a una persona;
//   · el modelo solo elige un tipo de una lista cerrada y escribe una frase corta;
//   · el texto se revisa (sin cifras, sin "$", sin enlaces, sin @, sin decir que es un bot,
//     corto) y si no pasa se usa la plantilla de siempre;
//   · los datos de sedes y horario los pone el código, no el modelo;
//   · el enlace del catálogo lo pone el código, no el modelo;
//   · si OpenAI falla, se cae a la clasificación por reglas de antes.
//
// Todo llega inyectado para poder probarlo sin red ni base de datos.

const MAX_PUBLICA = 220
const MAX_SALUDO  = 450
// Si ya le escribimos por un comentario hace menos de esto, no se le vuelve a dar la
// bienvenida como si fuera nuevo ("¡Hola de nuevo!").
const DIAS_YA_CONTACTADO = 30
// Caption de la publicación: se pide una vez por publicación y se recuerda un rato (en una
// publicación con muchos comentarios no hace falta preguntarle a Meta cada vez).
const CACHE_CAPTION_MS = 60 * 60 * 1000

const TIPOS = new Set(['consulta', 'elogio', 'ubicacion', 'horario', 'queja', 'ignorar'])

const PALABRAS_DE_BOT = /\b(bot|chatbot|ia|i\.a\.|inteligencia artificial|asistente virtual|asesora virtual|robot|automatic[oa]|soy elena)\b/i

function normalizar(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
}

// Quita las menciones (@amiga) para saber si el comentario dice algo más que etiquetar.
function sinMenciones(texto) {
  return String(texto ?? '').replace(/@[\w.]+/g, '').trim()
}

// ¿Se puede publicar este texto debajo del comentario? Las mismas barandas para el
// mensaje privado, que tampoco debe llevar precios (el enlace lo pone el código).
function textoSeguro(texto, max) {
  const t = String(texto ?? '').trim()
  if (!t || t.length > max) return null
  if (/\$|\d{3,}|\d[.,]\d{3}/.test(t)) return null          // precios y cifras
  if (/\b(mil|millon|millones|pesos|cop|lucas|barato|descuento|promo)\b/i.test(normalizar(t))) return null
  if (/https?:\/\/|www\.|\.com\b|\.co\b/i.test(t)) return null // enlaces
  if (/@\w/.test(t)) return null                              // menciones
  if (PALABRAS_DE_BOT.test(normalizar(t))) return null        // nunca decir que es un bot
  return t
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

const CIERRES = [
  'Cualquier pregunta que tengas, escríbenos con confianza 😊',
  'Mira con calma y cuéntanos qué te gusta, con gusto te ayudamos 😊',
  'Si algo te llama la atención, pregúntanos lo que quieras 🤗',
]

const elegirAzar = (lista, azar = Math.random) => lista[Math.floor(azar() * lista.length) % lista.length]

function construirPromptSistema(negocio) {
  const empresa  = negocio?.nombreEmpresa ?? 'la tienda'
  const sedes    = typeof negocio?.sedesAbiertas === 'function' ? negocio.sedesAbiertas() : []
  const ciudades = [...new Set(sedes.map(x => x.ciudad).filter(Boolean))].join(' y ')
  return [
    `Eres parte del equipo de redes de ${empresa}, fábrica de muebles${ciudades ? ` con tiendas en ${ciudades}` : ''}.`,
    'Respondes los comentarios de las publicaciones de Instagram en nombre de la marca, como lo haría una persona del equipo: cálida, cercana, natural, en español de Colombia.',
    'NUNCA digas ni insinúes que eres un bot, una IA o un asistente virtual, y no te presentes con ningún nombre.',
    'No sabes si la persona es hombre o mujer: usa frases neutras ("te damos la bienvenida", no "bienvenido" ni "bienvenida").',
    '',
    'Clasifica el comentario en UNO de estos tipos:',
    '- "consulta": pregunta o muestra interés de compra: precio, valor, "cuánto", medidas, colores, telas, materiales, disponibilidad, envíos, formas de pago, crédito, catálogo, "info", "me interesa", "lo quiero", "lo necesito", pide que le escriban.',
    '- "elogio": felicita, le gusta, emojis positivos, "hermoso", "qué lindo", "me encanta" sin preguntar nada.',
    '- "ubicacion": pregunta dónde quedan las tiendas o si hay sede en una ciudad.',
    '- "horario": pregunta a qué hora abren o si atienden cierto día.',
    '- "queja": reclamo, mala experiencia, molestia con un pedido, una entrega o la atención.',
    '- "ignorar": solo etiqueta a otras personas, conversación entre otros usuarios, spam, publicidad de otra cuenta, o algo sin relación con la tienda.',
    'Si dice que le gusta Y pregunta algo, es "consulta".',
    '',
    '"respuesta_publica" (va debajo del comentario y la lee todo el mundo):',
    '- Una o dos frases cortas (máximo 200 caracteres), con uno o dos emojis. Varía la redacción, no uses siempre la misma frase.',
    '- PROHIBIDO dar precios, cifras, medidas, disponibilidad, enlaces, promociones o datos del producto.',
    '- consulta: dile, con tus palabras, que ya le escribimos al interno / por privado para darle la información.',
    '- elogio: agradece de forma cercana (por ejemplo, que aquí estamos siempre para servirle).',
    '- queja: empatía breve y que ya le escribimos al interno para ayudarle. No discutas, no admitas culpa ni prometas nada.',
    '- ubicacion / horario: dile que ya le escribimos al interno con la dirección / el horario. NO escribas direcciones ni horas.',
    '- ignorar: deja "".',
    '',
    '"saludo_privado" (para consulta, queja, ubicacion y horario; si no, ""): el inicio del primer mensaje que le llega por DM.',
    '- consulta: salúdalo, dale la bienvenida a la tienda y menciona con naturalidad lo que le interesó (usa el texto de la publicación si el comentario no lo dice). Máximo dos frases. NO menciones el catálogo ni pongas enlaces: el sistema agrega el catálogo después de tu saludo. Sin precios ni cifras.',
    '- Si "ya_le_escribimos" es true, no le des la bienvenida como si fuera nuevo: salúdalo de nuevo.',
    '- queja: salúdalo, lamenta lo ocurrido y pídele que nos cuente qué pasó y su número de pedido si lo tiene.',
    '- ubicacion / horario: solo un saludo cálido de una frase. NO escribas direcciones ni horas: el sistema las agrega después de tu saludo.',
    '',
    '"categoria": la categoría de muebles que le interesa, copiada TAL CUAL de la lista de categorías que te paso; "" si no se puede saber. Si el comentario no la dice ("precio?"), dedúcela del texto de la publicación.',
    '',
    'Responde SOLO un JSON: {"tipo": "...", "categoria": "...", "respuesta_publica": "...", "saludo_privado": "..."}',
  ].join('\n')
}

function crearAgenteComentarios(deps) {
  const {
    openai, modelo = 'gpt-4o-mini',
    ig, db, catalogos, negocio,
    alertar = () => {}, log = console,
    cuentaPropiaId = () => null,
    registrarEnviadoPorIA = () => {},
    evento = () => {},
    // Lo de antes (index.js): se usa si la IA falla.
    respaldo = {},
    // Lo que va en el DM de ubicación y horario. Hoy sale de negocio.json; cuando el
    // sistema de ventas tenga esa información, se cambia solo esta función.
    infoParaDm = (tipo) => tipo === 'ubicacion'
      ? (negocio?.sedesPublico ? `Estas son nuestras tiendas 📍\n${negocio.sedesPublico}` : null)
      : tipo === 'horario'
        ? (negocio?.horarioPublico ? `Nuestro horario de atención 🕘\n${negocio.horarioPublico}` : null)
        : null,
    azar = Math.random,
    ahora = () => Date.now(),
  } = deps

  const promptSistema = construirPromptSistema(negocio)
  const RESPALDO_SALUDO = respaldoSaludo(negocio?.nombreEmpresa ?? 'nuestra tienda')
  const captions = new Map() // mediaId -> { caption, ts }

  async function captionDe(mediaId) {
    if (!mediaId || !ig.getMediaDetails) return ''
    const guardado = captions.get(mediaId)
    if (guardado && ahora() - guardado.ts < CACHE_CAPTION_MS) return guardado.caption
    const datos = await ig.getMediaDetails(mediaId).catch(() => null)
    const caption = String(datos?.caption ?? '').slice(0, 600)
    captions.set(mediaId, { caption, ts: ahora() })
    if (captions.size > 300) captions.delete(captions.keys().next().value)
    return caption
  }

  async function decidirConIA({ texto, caption, yaLeEscribimos, esRespuestaEnHilo }) {
    const categorias = (catalogos?.disponibles?.() ?? []).join(', ')
    const usuario = JSON.stringify({
      comentario: texto,
      texto_de_la_publicacion: caption || '(sin texto)',
      categorias_disponibles: categorias || '(ninguna)',
      ya_le_escribimos: yaLeEscribimos,
      es_respuesta_dentro_de_un_hilo: esRespuestaEnHilo,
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
      categoria:        String(json.categoria ?? '').trim(),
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
    return { tipo, categoria: '', respuestaPublica: '', saludoPrivado: '', fuente: 'reglas' }
  }

  function textoPublico(decision) {
    const { tipo } = decision
    if (!RESPALDO_PUBLICO[tipo]) return null
    return textoSeguro(decision.respuestaPublica, MAX_PUBLICA) ?? elegirAzar(RESPALDO_PUBLICO[tipo], azar)
  }

  // El catálogo: primero la categoría que dijo el modelo; si no, la que nombre el
  // comentario y, por último, la de la publicación ("precio?" en la foto de un comedor).
  // Ojo: catalogos.resolver solo entiende el nombre de una categoría ("comedores"), no un
  // caption entero, por eso del texto se sacan antes las categorías que nombra.
  function catalogoPara(decision, texto, caption) {
    const deTexto = t => respaldo.categoriasDeTexto?.(t) ?? []
    const intentos = [decision.categoria, ...deTexto(texto), ...deTexto(caption)].filter(Boolean)
    for (const pedido of intentos) {
      const c = catalogos?.resolver?.(pedido)
      if (c?.url && c.fuente !== 'portada') return c
    }
    return null
  }

  function mensajePrivado(decision, { texto, caption, yaLeEscribimos }) {
    if (decision.tipo === 'queja') {
      return textoSeguro(decision.saludoPrivado, MAX_SALUDO) ?? elegirAzar(RESPALDO_SALUDO.queja, azar)
    }
    const saludo = textoSeguro(decision.saludoPrivado, MAX_SALUDO)
      ?? elegirAzar(yaLeEscribimos ? RESPALDO_SALUDO.deNuevo : RESPALDO_SALUDO.nuevo, azar)
    const cat = catalogoPara(decision, texto, caption)

    // Ubicación y horario: los datos los pone el código, nunca el modelo. Si la
    // publicación deja ver qué mueble le gustó, se le suma ese catálogo.
    if (decision.tipo === 'ubicacion' || decision.tipo === 'horario') {
      const info = infoParaDm(decision.tipo)
      const partes = [saludo]
      if (info) partes.push(info)
      if (cat) partes.push(`Y si quieres ir mirando, aquí está nuestro catálogo de ${String(cat.nombre ?? '').replace(/[_-]+/g, ' ').toLowerCase()} 👇\n${cat.url}`)
      partes.push('¿Te podemos ayudar con algo más? 😊')
      return partes.join('\n\n')
    }
    if (cat) {
      const nombre = String(cat.nombre ?? '').replace(/[_-]+/g, ' ').trim().toLowerCase()
      return `${saludo}\n\nTe comparto nuestro catálogo${nombre ? ` de ${nombre}` : ''} 👇\n${cat.url}\n\n${elegirAzar(CIERRES, azar)}`
    }
    const portada = catalogos?.resolver?.('todos')
    if (portada?.url) {
      return `${saludo}\n\nTe comparto nuestros catálogos para que los mires con calma 👇\n${portada.url}\n\n¿Qué mueble estás buscando? Cuéntanos y con gusto te ayudamos 😊`
    }
    return `${saludo}\n\n¿Qué mueble estás buscando? Cuéntanos y con gusto te compartimos lo que tenemos 😊`
  }

  async function manejar(value) {
    const commentId = value?.id
    const texto     = String(value?.text ?? '')
    const usuarioId = value?.from?.id ?? null
    const usuario   = value?.from?.username ?? null
    const mediaId   = value?.media?.id ?? null
    const enHilo    = !!value?.parent_id

    if (!commentId) return { accion: 'nada', motivo: 'sin id' }
    if (usuarioId && usuarioId === cuentaPropiaId()) return { accion: 'nada', motivo: 'comentario propio' }

    // Solo etiquetas a amigos ("@maria mira"): no hay nada que contestar.
    if (!sinMenciones(texto).replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]/gu, '')) {
      return { accion: 'nada', motivo: 'solo menciones' }
    }

    // Insultos o acusaciones: nada en automático, lo ve una persona. Discutir en público
    // solo alimenta el hilo.
    if (respaldo.comentarioEsHostil?.(texto)) {
      alertar('Comentario negativo en Instagram', `@${usuario ?? usuarioId}: "${texto.slice(0, 300)}" — no se respondió en automático, revisarlo.`)
      log.info?.('[comentario] hostil, se deja a una persona', commentId)
      return { accion: 'nada', motivo: 'hostil' }
    }

    // Una sola respuesta por comentario (Meta lo exige; evita doble respuesta si el webhook
    // reentrega el evento). Se marca antes de gastar en el modelo.
    if (!(await db.registrarComentario(commentId))) return { accion: 'nada', motivo: 'ya respondido' }

    const [caption, ultimoDm] = await Promise.all([
      captionDe(mediaId),
      usuarioId ? db.getUltimoDmComentario(usuarioId).catch(() => null) : null,
    ])
    const yaLeEscribimos = !!ultimoDm && ahora() - new Date(ultimoDm).getTime() < DIAS_YA_CONTACTADO * 86400000

    let decision
    try {
      decision = await decidirConIA({ texto, caption, yaLeEscribimos, esRespuestaEnHilo: enHilo })
    } catch (e) {
      log.warn?.('[comentario] la IA no respondió, se usan las reglas:', e.message)
      decision = decidirPorReglas(texto)
    }

    // Dentro de un hilo (alguien le contesta a otro, o a nuestra respuesta) solo se
    // interviene si pregunta algo: agradecerle cada "gracias" sería una cadena sin fin.
    if (enHilo && !CON_DM.has(decision.tipo)) {
      return { accion: 'nada', motivo: `en hilo (${decision.tipo})`, decision }
    }
    if (decision.tipo === 'ignorar') return { accion: 'nada', motivo: 'ignorar', decision }

    if (decision.tipo === 'queja') {
      alertar('Queja en un comentario de Instagram', `@${usuario ?? usuarioId}: "${texto.slice(0, 300)}" — se le escribió al interno, falta que una persona la atienda.`)
    }

    const resultado = { accion: 'respondido', decision, publica: null, privada: null }

    const publica = textoPublico(decision)
    if (publica) {
      const ok = await ig.replyToComment(commentId, publica)
      resultado.publica = ok ? publica : null
      log.log?.(`[comentario] pública (${decision.tipo}, ${decision.fuente}) ${ok ? 'enviada' : 'FALLÓ'} · ${commentId}`)
    }

    if (CON_DM.has(decision.tipo)) {
      const privada = mensajePrivado(decision, { texto, caption, yaLeEscribimos })
      // Se anota como enviado por la IA para que su eco no se lea como un asesor escribiendo.
      if (usuarioId) registrarEnviadoPorIA(usuarioId, privada)
      const ok = await ig.sendPrivateReplyToComment(commentId, privada)
      resultado.privada = ok ? privada : null
      log.log?.(`[comentario] privado ${ok ? 'enviado' : 'FALLÓ'} · ${commentId}`)
      if (ok && usuarioId) {
        await db.registrarDmComentario(usuarioId).catch(() => {})
        // Queda en el historial del cliente: si algún día se enciende la conversación
        // completa, Elena sabe por dónde llegó y qué se le mandó.
        const publicacion = caption ? ` "${caption.replace(/\s+/g, ' ').slice(0, 80)}"` : ''
        await db.guardarMensaje(usuarioId, 'user', `[Comentó en la publicación${publicacion}] ${texto}`).catch(() => {})
        await db.guardarMensaje(usuarioId, 'assistant', privada).catch(() => {})
        evento(usuarioId, 'comentario_a_dm', { tipo: decision.tipo, categoria: decision.categoria || null })
      }
    }
    return resultado
  }

  return { manejar }
}

module.exports = { crearAgenteComentarios, textoSeguro, sinMenciones, construirPromptSistema }
