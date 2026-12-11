'use strict'
// Modo "solo comentarios" (comentarios-agente.js): la IA responde el comentario, le
// escribe al interno a quien pregunta y se calla. Todo simulado: sin red ni base de datos.

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { crearAgenteComentarios, textoSeguro, sinMenciones, ErrorReintentable, MAX_INTENTOS } = require('../comentarios-agente')
const agente = require('../index.js')

function montar({ respuestaIA, fallaIA = false, ultimoDm = null, caption = '', publicacion = null, privado = null, publico = null, extra = {}, db: dbExtra = {} } = {}) {
  const llamadas = { publicas: [], publicasA: [], privadas: [], alertas: [], guardados: [], dms: [], ia: [], avisosEquipo: [] }
  const respondidos = new Set()
  const openai = {
    chat: { completions: { create: async (body) => {
      llamadas.ia.push(JSON.parse(body.messages[1].content))
      if (fallaIA) throw new Error('timeout')
      return { choices: [{ message: { content: JSON.stringify(respuestaIA) } }] }
    } } },
  }
  const ig = {
    // `privado` / `publico`: funciones que deciden qué responde Meta (por defecto, ok).
    enviarRespuestaPrivada: async (id, texto) => {
      const r = privado ? await privado(texto) : { ok: true }
      if (r.ok) llamadas.privadas.push(texto)
      return r
    },
    enviarRespuestaPublica: async (id, texto) => {
      const r = publico ? await publico(texto) : { ok: true }
      if (r.ok) { llamadas.publicas.push(texto); llamadas.publicasA.push(id) }
      return r
    },
    getMediaDetails: async () => ({ caption }),
  }
  const db = {
    registrarComentario: async (id) => { if (respondidos.has(id)) return false; respondidos.add(id); return true },
    getUltimoDmComentario: async () => ultimoDm,
    registrarDmComentario: async (u) => { llamadas.dms.push(u) },
    guardarMensaje: async (...a) => { llamadas.guardados.push(a) },
    ...dbExtra,
  }
  const catalogos = {
    disponibles: () => ['comedores', 'sofas', 'camas'],
    resolver: (pedido) => {
      // Como el de verdad: solo entiende el nombre de la categoría, no un texto largo.
      const p = String(pedido).toLowerCase()
      if (p.trim().includes(' ')) return null
      if (p === 'todos') return { url: 'https://x.co/c', fuente: 'portada', nombre: 'todos los catálogos' }
      if (/^(comedores|bases_comedores)$/.test(p)) return { url: 'https://x.co/c/comedores', fuente: 'visual', nombre: 'Comedores' }
      if (/^(sofas)$/.test(p)) return { url: 'https://x.co/c/sofas', fuente: 'visual', nombre: 'Sofás' }
      if (/^(relojes)$/.test(p)) return { url: 'https://x.co/catalogo/reloj', fuente: 'inventario', nombre: 'Reloj' }
      if (/^(espejos)$/.test(p)) return { url: 'https://x.co/catalogo/espejos', fuente: 'inventario', nombre: 'Espejos' }
      return null
    },
  }
  const enviadosIA = []
  const a = crearAgenteComentarios({
    openai, ig, db, catalogos,
    negocio: {
      nombreEmpresa: 'DeCasa', sedesAbiertas: () => [{ ciudad: 'Armenia' }],
      sedesPublico: '📍 Av. Bolívar, Armenia', horarioPublico: 'Lunes a viernes de 8 am a 4:35 pm',
    },
    alertar: (t, d) => llamadas.alertas.push({ t, d }),
    log: { log() {}, warn() {}, info() {} },
    cuentaPropiaId: () => 'CUENTA',
    registrarEnviadoPorIA: (psid, t) => enviadosIA.push({ psid, t }),
    respaldo: {
      clasificarComentario: agente.clasificarComentario,
      respuestaPublicaComentario: agente.respuestaPublicaComentario,
      comentarioEsHostil: agente.comentarioEsHostil,
      categoriasDeTexto: agente.categoriasDeTexto,
    },
    nombreCategoria: clave => require('../negocio').CATEGORIAS[clave] ?? null,
    // Lo que "ve" la foto de la publicación (index.js → describirPublicacion).
    ...(publicacion && { describirPublicacion: async () => ({ caption, ...publicacion }) }),
    azar: () => 0,
    retrasoSegundos: () => 0,
    avisarAlEquipo: async (u, d) => { llamadas.avisosEquipo.push({ u, ...d }) },
    ...extra,
  })
  return { a, llamadas, enviadosIA }
}

const comentario = (text, extra = {}) => ({ id: `c-${Math.random()}`, text, from: { id: 'U1', username: 'cliente' }, media: { id: 'M1' }, ...extra })

test('consulta de precio: acuse público sin cifras + DM con saludo y catálogo de la publicación', async () => {
  const { a, llamadas, enviadosIA } = montar({
    caption: 'Comedor Bali de 6 puestos 🤎',
    respuestaIA: { tipo: 'consulta', categoria: 'comedores', respuesta_publica: '¡Hola! Ya te escribimos al interno con toda la info 📩', saludo_privado: '¡Hola! 😊 Te damos la bienvenida a DeCasa, vimos que te gustó el comedor Bali.' },
  })
  await a.manejar(comentario('precio?'))

  assert.equal(llamadas.publicas.length, 1)
  assert.doesNotMatch(llamadas.publicas[0], /\$|\d{3,}/)
  assert.equal(llamadas.privadas.length, 1)
  assert.match(llamadas.privadas[0], /comedor Bali/)
  assert.match(llamadas.privadas[0], /https:\/\/x\.co\/c\/comedores/)
  // A la IA le llega el texto de la publicación para deducir qué le interesa
  assert.equal(llamadas.ia[0].texto_de_la_publicacion, 'Comedor Bali de 6 puestos 🤎')
  // Queda registrado para no dar la bienvenida dos veces, y el eco no callará a nadie
  assert.deepEqual(llamadas.dms, ['U1'])
  assert.equal(enviadosIA[0].t, llamadas.privadas[0])
})

test('elogio: agradece en público y NO escribe al interno', async () => {
  const { a, llamadas } = montar({
    respuestaIA: { tipo: 'elogio', categoria: '', respuesta_publica: '¡Gracias! 😊 Aquí estamos siempre para servirte', saludo_privado: '' },
  })
  await a.manejar(comentario('muy bonito 😍'))
  assert.deepEqual(llamadas.publicas, ['¡Gracias! 😊 Aquí estamos siempre para servirte'])
  assert.equal(llamadas.privadas.length, 0)
})

test('si la IA mete un precio, un enlace o dice que es un bot, se usa la plantilla', async () => {
  for (const malo of ['Vale $2.500.000, te escribimos', 'Mira www.decasa.co', 'Soy un asistente virtual, te escribo', 'Cuesta 2 millones']) {
    const { a, llamadas } = montar({ respuestaIA: { tipo: 'consulta', categoria: '', respuesta_publica: malo, saludo_privado: malo } })
    await a.manejar(comentario('cuanto vale'))
    assert.notEqual(llamadas.publicas[0], malo)
    assert.match(llamadas.publicas[0], /interno|privado|mensajes/)
    assert.ok(!llamadas.privadas[0].includes(malo), 'el DM tampoco lleva el texto malo')
  }
})

test('ubicación y horario: acuse en público y los datos por el interno, puestos por el código', async () => {
  const { a, llamadas } = montar({
    caption: 'Sofá Roma',
    respuestaIA: { tipo: 'ubicacion', categoria: '', respuesta_publica: '¡Hola! Te escribimos al interno con nuestras direcciones 📍', saludo_privado: '¡Hola! Qué gusto saludarte 😊' },
  })
  await a.manejar(comentario('donde quedan?'))
  assert.doesNotMatch(llamadas.publicas[0], /Bolívar/, 'la dirección no va en público')
  assert.equal(llamadas.privadas.length, 1)
  assert.match(llamadas.privadas[0], /^¡Hola! Qué gusto saludarte/)
  assert.match(llamadas.privadas[0], /Av\. Bolívar, Armenia/)
  assert.match(llamadas.privadas[0], /x\.co\/c\/sofas/, 'suma el catálogo de lo que se ve en la publicación')

  const otro = montar({ fallaIA: true })
  await otro.a.manejar(comentario('a que hora abren?'))
  assert.match(otro.llamadas.publicas[0], /horario/)
  assert.match(otro.llamadas.privadas[0], /4:35 pm/)
})

test('el comentario queda en el historial con la publicación, para la tarjeta de Redes', async () => {
  const { a, llamadas } = montar({ caption: 'Comedor Bali 6 puestos', fallaIA: true })
  await a.manejar(comentario('precio?'))
  assert.equal(llamadas.guardados[0][2], '[Comentó en la publicación "Comedor Bali 6 puestos"] precio?')
})

test('insulto: no responde nada y avisa a una persona; queja: responde y avisa', async () => {
  const { a, llamadas } = montar({ respuestaIA: { tipo: 'queja', categoria: '', respuesta_publica: 'Lamentamos lo ocurrido 🙏 ya te escribimos al interno', saludo_privado: 'Hola, lamentamos lo que pasó. Cuéntanos qué ocurrió.' } })
  await a.manejar(comentario('son unos estafadores'))
  assert.equal(llamadas.publicas.length, 0)
  assert.equal(llamadas.ia.length, 0, 'ni siquiera se le pregunta a la IA')
  assert.equal(llamadas.alertas.length, 1)

  await a.manejar(comentario('llevo una semana esperando mi pedido'))
  assert.equal(llamadas.publicas.length, 1)
  assert.equal(llamadas.privadas.length, 1)
  assert.equal(llamadas.alertas.length, 2)
})

test('solo etiquetas, comentarios propios y repetidos: nada', async () => {
  const { a, llamadas } = montar({ respuestaIA: { tipo: 'elogio', respuesta_publica: 'Gracias 😊' } })
  await a.manejar(comentario('@maria @juan'))
  await a.manejar({ id: 'x', text: 'gracias', from: { id: 'CUENTA' } })
  const c = comentario('hermoso')
  await a.manejar(c)
  await a.manejar(c)
  assert.equal(llamadas.publicas.length, 1)
})

test('dentro de un hilo solo se interviene si pregunta algo', async () => {
  const { a, llamadas } = montar({ respuestaIA: { tipo: 'elogio', respuesta_publica: 'Gracias 😊' } })
  await a.manejar(comentario('gracias!', { parent_id: 'P1' }))
  assert.equal(llamadas.publicas.length, 0)
})

// 2026-12-10: alguien contestó "Precio?" dentro del hilo de nuestra respuesta y Meta
// devolvió el error 100: a una respuesta no se le puede responder, solo al comentario
// principal. Se responde ahí, mencionando a la persona.
test('una pregunta dentro de un hilo se responde en el comentario principal, con @usuario', async () => {
  const { a, llamadas } = montar({
    caption: 'Comedor Bali',
    respuestaIA: { tipo: 'consulta', categoria: 'comedores', respuesta_publica: '¡Hola! Ya te escribimos al interno 📩', saludo_privado: '¡Hola! 😊 Te damos la bienvenida a DeCasa.' },
  })
  await a.manejar(comentario('Precio?', { id: 'RESPUESTA', parent_id: 'P1' }))
  assert.deepEqual(llamadas.publicasA, ['P1'])
  assert.match(llamadas.publicas[0], /^@cliente /)
  assert.equal(llamadas.privadas.length, 1) // el privado sí va al comentario de la persona
})

test('un comentario normal se sigue respondiendo en sí mismo, sin mención', async () => {
  const { a, llamadas } = montar({ respuestaIA: { tipo: 'elogio', respuesta_publica: '¡Gracias! 😊' } })
  await a.manejar(comentario('qué lindo', { id: 'C9' }))
  assert.deepEqual(llamadas.publicasA, ['C9'])
  assert.doesNotMatch(llamadas.publicas[0], /^@/)
})

test('sin OpenAI: cae a las reglas de antes y responde igual', async () => {
  const { a, llamadas } = montar({ fallaIA: true, caption: 'Sofá Roma' })
  await a.manejar(comentario('cuanto cuesta?'))
  assert.equal(llamadas.publicas.length, 1)
  assert.match(llamadas.privadas[0], /x\.co\/c\/sofas/, 'el catálogo sale del texto de la publicación')
})

test('si ya le escribimos hace poco, no le da la bienvenida como nuevo', async () => {
  const { a, llamadas } = montar({ fallaIA: true, ultimoDm: new Date() })
  await a.manejar(comentario('precio'))
  assert.match(llamadas.privadas[0], /de nuevo/)
})

test('textoSeguro y sinMenciones', () => {
  assert.equal(textoSeguro('¡Gracias! 😊', 200), '¡Gracias! 😊')
  assert.equal(textoSeguro('Cuesta $900.000', 200), null)
  assert.equal(textoSeguro('x'.repeat(300), 200), null)
  assert.equal(textoSeguro('Hola, día feliz', 200), 'Hola, día feliz', '"día" no se confunde con "IA"')
  assert.equal(sinMenciones('@ana mira esto'), 'mira esto')
})

// Caso real del 2026-12-09: comentario en una publicación de RELOJES cuyo texto no decía
// nada útil, y el DM salió con el catálogo de sillas de comedor ("Nos alegra que estés
// interesado en nuestras sillas de comedor").
test('publicación de relojes sin texto: la foto dice que es un reloj y se manda ese catálogo', async () => {
  const { a, llamadas } = montar({
    caption: '✨ Nuevo ✨',
    publicacion: { categoria: 'relojes', producto: 'RELOJ DE PARED ANGEL', fuente: 'foto del catálogo' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: '¡Hola! Ya te escribimos al interno 📩', saludo_privado: '¡Hola! Te damos la bienvenida, qué bueno que te guste nuestro reloj Angel.' },
  })
  await a.manejar(comentario('precio'))
  assert.ok(llamadas.privadas[0].includes('x.co/catalogo/reloj'))
  assert.match(llamadas.privadas[0], /catálogo de relojes/)
  assert.match(llamadas.privadas[0], /reloj Angel/)
  assert.equal(llamadas.ia[0].lo_que_le_interesa, 'Relojes (RELOJ DE PARED ANGEL)')
  assert.match(llamadas.guardados[0][2], /RELOJ DE PARED ANGEL/)
})

test('si la IA nombra un mueble que nada respalda, o le pone género, se descarta su saludo', async () => {
  const { a, llamadas } = montar({
    publicacion: { categoria: 'relojes', fuente: 'visión' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos 📩', saludo_privado: '¡Hola! Nos alegra que estés interesado en nuestras sillas de comedor.' },
  })
  await a.manejar(comentario('precio?'))
  assert.doesNotMatch(llamadas.privadas[0], /sillas de comedor|interesado/)

  const otro = montar({
    publicacion: { categoria: 'relojes', fuente: 'visión' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos 📩', saludo_privado: '¡Hola! Bienvenido, qué lindo que te guste el reloj.' },
  })
  await otro.a.manejar(comentario('precio?'))
  assert.doesNotMatch(otro.llamadas.privadas[0], /Bienvenido/)
})

test('sin información de la publicación: no adivina, pregunta con ejemplos y manda el catálogo general', async () => {
  const { a, llamadas } = montar({
    publicacion: { categoria: null },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos al interno 📩', saludo_privado: '¡Hola! Te damos la bienvenida a DeCasa 😊' },
  })
  await a.manejar(comentario('precio?'))
  assert.ok(llamadas.privadas[0].includes('¿Qué fue lo que más te gustó de la publicación?'))
  assert.match(llamadas.privadas[0], /por ejemplo: sofás, comedores, sillas o relojes/)
  assert.ok(llamadas.privadas[0].includes('todos nuestros catálogos 👇\nhttps://x.co/c\n'))
  assert.equal(llamadas.ia[0].lo_que_le_interesa, null)
})

// Dueño, 2026-12-10: si solo la visión "cree" que es un reloj, no se adivina: se pregunta
// (con relojes de primer ejemplo) y va el catálogo general, no el de relojes.
test('lo que solo sospecha la foto: pregunta con ese ejemplo primero y manda el general', async () => {
  const { a, llamadas } = montar({
    caption: '✨ Nuevo ✨',
    publicacion: { categoria: 'relojes', fuente: 'visión', descripcion: 'reloj de pared dorado' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos 📩', saludo_privado: '¡Hola! Qué bueno que te guste nuestro reloj.' },
  })
  await a.manejar(comentario('precio?'))
  const dm = llamadas.privadas[0]
  assert.match(dm, /por ejemplo: relojes, sofás, comedores o sillas/)
  assert.ok(dm.includes('https://x.co/c'))
  assert.ok(!dm.includes('x.co/catalogo/reloj'), 'no manda el catálogo de lo que solo sospecha')
  assert.doesNotMatch(dm, /nuestro reloj/, 'la IA no puede nombrar lo que el código no confirmó')
  assert.equal(llamadas.ia[0].lo_que_le_interesa, null)
})

test('lo que el cliente nombra manda sobre la foto: "¿tienen espejos?" en una publicación de relojes', async () => {
  const { a, llamadas } = montar({
    publicacion: { categoria: 'relojes', fuente: 'visión' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos 📩', saludo_privado: '¡Hola! Claro que sí, tenemos espejos.' },
  })
  await a.manejar(comentario('tienen espejos?'))
  assert.ok(llamadas.privadas[0].includes('x.co/catalogo/espejos'))
})

test('categoriasDeTexto: límites de palabra y lo específico primero', () => {
  assert.equal(agente.categoriasDeTexto('precio de este reloj?')[0], 'relojes')
  assert.equal(agente.categoriasDeTexto('sillas de comedor')[0], 'sillas_comedor')
  assert.equal(agente.categoriasDeTexto('pie de cama')[0], 'throw')
  assert.equal(agente.categoriasDeTexto('mesa de noche')[0], 'mesas_noche')
  assert.deepEqual(agente.categoriasDeTexto('centro comercial unicentro'), [])
  assert.deepEqual(agente.categoriasDeTexto('basado en hechos reales'), [])
})

test('describirPublicacion: mira la foto (o la primera del carrusel) y la clasifica con visión', async () => {
  const ig = require('../instagram')
  const vision = require('../vision-catalogo')
  const orig = { det: ig.getMediaDetails, car: ig.getPrimeraImagenCarrusel, des: ig.descargarImagenPublica, cla: vision.clasificarImagen }
  const pedidas = []
  agente.setInventarioParaPruebas([
    { nombre: 'RELOJ DE PARED ANGEL', subcategoria: 'relojes', precio: 880000 },
    { nombre: 'SILLA COMEDOR ROMA', subcategoria: 'sillas_comedor', precio: 300000 },
  ])
  ig.getPrimeraImagenCarrusel = async () => 'https://cdn/primera.jpg'
  ig.descargarImagenPublica = async (url) => { pedidas.push(url); return { buffer: Buffer.from('x'), contentType: 'image/jpeg' } }
  vision.clasificarImagen = async (_o, _img, cats) => {
    assert.ok(cats.some(c => c.clave === 'relojes'), 'la lista cerrada sale del inventario')
    return { es_mueble: true, categorias: ['relojes'], texto_visible: '', descripcion: 'reloj de pared dorado', muebles: mueblesEnFoto }
  }
  let mueblesEnFoto = 1
  try {
    ig.getMediaDetails = async () => ({ caption: '', media_type: 'CAROUSEL_ALBUM' })
    const pub = await agente.describirPublicacion('M-car')
    assert.equal(pub.categoria, 'relojes')
    assert.equal(pub.fuente, 'visión')
    assert.deepEqual(pedidas, ['https://cdn/primera.jpg'])

    ig.getMediaDetails = async () => ({ caption: 'Nuevo', media_type: 'VIDEO', thumbnail_url: 'https://cdn/portada.jpg' })
    await agente.describirPublicacion('M-video')
    assert.equal(pedidas[1], 'https://cdn/portada.jpg', 'del video se mira la portada')

    // Una foto de ambiente con varios muebles distintos: no decide, se le preguntará.
    mueblesEnFoto = 3
    const ambiente = await agente.describirPublicacion('M-sala')
    assert.equal(ambiente.categoria, null)
    assert.equal(ambiente.descripcion, 'reloj de pared dorado')
    mueblesEnFoto = 1

    // Caso real (2026-12-10): la visión lee el logo "DECASA" en la foto de un reloj y el
    // buscador encontraba "BOLSA DECASA TELA". La marca no es el nombre de un producto.
    agente.setInventarioParaPruebas([
      { nombre: 'RELOJ DE PARED ANGEL', subcategoria: 'relojes', precio: 880000 },
      { nombre: 'BOLSA DECASA TELA', subcategoria: 'accesorios', precio: 30000 },
    ])
    vision.clasificarImagen = async () => ({ es_mueble: true, categorias: ['relojes'], texto_visible: 'DECASA muebles', descripcion: 'reloj', muebles: 1 })
    ig.getMediaDetails = async () => ({ caption: '', media_type: 'IMAGE', media_url: 'https://cdn/r.jpg' })
    const conLogo = await agente.describirPublicacion('M-logo')
    assert.equal(conLogo.producto, null)
    assert.equal(conLogo.categoria, 'relojes')
    assert.equal(conLogo.fuente, 'visión')
    // Un nombre de verdad escrito en la foto sí cuenta.
    vision.clasificarImagen = async () => ({ es_mueble: true, categorias: ['relojes'], texto_visible: 'DECASA · Reloj Angel', descripcion: 'reloj', muebles: 1 })
    const conNombre = await agente.describirPublicacion('M-nombre')
    assert.equal(conNombre.producto, 'RELOJ DE PARED ANGEL')
    assert.equal(conNombre.fuente, 'nombre en la foto')

    // Sin foto o con error: queda solo el texto, nunca lanza.
    ig.descargarImagenPublica = async () => { throw new Error('403') }
    ig.getMediaDetails = async () => ({ caption: 'Nuevo ✨', media_type: 'IMAGE', media_url: 'https://cdn/x.jpg' })
    const sinFoto = await agente.describirPublicacion('M-err')
    assert.equal(sinFoto.categoria, null)
    assert.equal(sinFoto.caption, 'Nuevo ✨')
    // Si el texto nombra el producto, eso basta aunque la foto falle (2026-12-11).
    ig.getMediaDetails = async () => ({ caption: 'Reloj Angel', media_type: 'IMAGE', media_url: 'https://cdn/x.jpg' })
    const porTexto = await agente.describirPublicacion('M-texto')
    assert.equal(porTexto.producto, 'RELOJ DE PARED ANGEL')
    assert.equal(porTexto.categoria, 'relojes')
    assert.equal(porTexto.fuente, 'texto de la publicación')
  } finally {
    ig.getMediaDetails = orig.det; ig.getPrimeraImagenCarrusel = orig.car
    ig.descargarImagenPublica = orig.des; vision.clasificarImagen = orig.cla
  }
})

// ── Fallos y límites (2026-12-10) ─────────────────────────────────────────────

const CONSULTA = { tipo: 'consulta', respuesta_publica: '¡Hola! Ya te escribimos al interno 📩', saludo_privado: '¡Hola! Te damos la bienvenida 😊' }

test('el privado va PRIMERO; si Meta lo rechaza, en público no se dice "ya te escribimos"', async () => {
  const orden = []
  const { a, llamadas } = montar({
    caption: 'Sofá Roma', respuestaIA: CONSULTA,
    privado: async () => { orden.push('privado'); return { ok: false, reintentable: false, codigo: 10, mensaje: 'no permitido' } },
    publico: async () => { orden.push('publico'); return { ok: true } },
  })
  const r = await a.manejar(comentario('precio?'))
  assert.deepEqual(orden, ['privado', 'publico'])
  assert.equal(llamadas.privadas.length, 0)
  assert.match(llamadas.publicas[0], /[Ee]scríbenos/)
  assert.doesNotMatch(llamadas.publicas[0], /ya te escribimos/i)
  assert.equal(r.sinDm, 'escribenos')
  assert.ok(llamadas.alertas.some(x => /escribir al interno/.test(x.t)))
})

test('fallo pasajero: se reintenta sin repetir la decisión ni lo ya enviado', async () => {
  let fallar = true
  const { a, llamadas } = montar({
    caption: 'Sofá Roma', respuestaIA: CONSULTA,
    privado: async () => fallar ? { ok: false, reintentable: true, status: 503, mensaje: 'caído' } : { ok: true },
  })
  const progreso = {}
  const guardar = async (p) => Object.assign(progreso, p)
  const value = comentario('precio?')
  await assert.rejects(a.atender(value, { progreso, guardar, ultimoIntento: false }), ErrorReintentable)
  assert.equal(llamadas.publicas.length, 0, 'sin DM todavía, no se publica nada')
  assert.ok(progreso.decision, 'la decisión quedó guardada')

  fallar = false
  await a.atender(value, { progreso, guardar, ultimoIntento: false })
  assert.equal(llamadas.ia.length, 1, 'no se le volvió a preguntar al modelo')
  assert.equal(llamadas.privadas.length, 1)
  assert.equal(llamadas.publicas.length, 1)

  // Un tercer pase (p. ej. el proceso murió antes de marcarlo hecho) no repite nada.
  await a.atender(value, { progreso, guardar, ultimoIntento: false })
  assert.equal(llamadas.privadas.length, 1)
  assert.equal(llamadas.publicas.length, 1)
})

test('a quien ya atiende el equipo no se le escribe nada automático; el asesor recibe el aviso', async () => {
  const { a, llamadas } = montar({
    caption: 'Nuevo reloj Angel', respuestaIA: CONSULTA,
    extra: { loAtiendeElEquipo: async () => true },
  })
  const r = await a.manejar(comentario('precio?'))
  assert.equal(llamadas.privadas.length, 0)
  assert.match(llamadas.publicas[0], /interno|privado/)
  assert.doesNotMatch(llamadas.publicas[0], /ya te escribimos/i)
  assert.equal(r.sinDm, 'conElEquipo')
  assert.equal(llamadas.avisosEquipo.length, 1)
  assert.match(llamadas.avisosEquipo[0].publicacion, /reloj Angel/)
})

// Dueño, 2026-12-10: a quien comenta varias veces se le atiende cada vez por el interno.
test('quien comenta otra vez en la misma publicación recibe otro DM; frenos: 10 minutos y 10 al día', async () => {
  const otraVez = montar({
    caption: 'Sofá', respuestaIA: CONSULTA,
    db: { yaTieneDmEnPublicacion: async () => true, contarDmsComentarios: async ({ usuarioId, minutos }) => usuarioId && !minutos ? 2 : 0 },
  })
  await otraVez.a.manejar(comentario('info'))
  assert.equal(otraVez.llamadas.privadas.length, 1)

  const haceUnRato = montar({ caption: 'Sofá', respuestaIA: CONSULTA, db: { contarDmsComentarios: async ({ usuarioId, minutos }) => usuarioId && minutos ? 1 : 0 } })
  await haceUnRato.a.manejar(comentario('info'))
  assert.equal(haceUnRato.llamadas.privadas.length, 0)
  assert.match(haceUnRato.llamadas.publicas[0], /[Yy]a (te escribimos|seguimos)/)

  const muchosHoy = montar({ caption: 'Sofá', respuestaIA: CONSULTA, db: { contarDmsComentarios: async ({ usuarioId, minutos }) => usuarioId && !minutos ? 10 : 0 } })
  await muchosHoy.a.manejar(comentario('info'))
  assert.equal(muchosHoy.llamadas.privadas.length, 0)
})

test('tope de DMs por hora: se pide que escriban al interno y se avisa una sola vez', async () => {
  const { a, llamadas } = montar({
    caption: 'Sofá', respuestaIA: CONSULTA,
    db: { contarDmsComentarios: async ({ usuarioId }) => usuarioId ? 0 : 60 },
  })
  await a.manejar(comentario('precio'))
  await a.manejar(comentario('precio'))
  assert.equal(llamadas.privadas.length, 0)
  assert.match(llamadas.publicas[0], /[Ee]scríbenos/)
  assert.equal(llamadas.alertas.filter(x => /Tope/.test(x.t)).length, 1)
})

test('sorteo: participar etiquetando no se responde; una pregunta de verdad sí', async () => {
  const { a, llamadas } = montar({ caption: '🎁 ¡GRAN SORTEO! Etiqueta a 3 amigos', respuestaIA: CONSULTA })
  const r = await a.manejar(comentario('Participo @ana @juan @pedro'))
  assert.equal(r.motivo, 'participación en sorteo')
  assert.equal(llamadas.ia.length, 0, 'ni siquiera se le pregunta al modelo')

  await a.manejar(comentario('y cuánto vale el sofá?'))
  assert.equal(llamadas.ia[0].es_sorteo, true)
  assert.equal(llamadas.privadas.length, 1)
})

test('spam: una persona con demasiados comentarios hoy ya no pasa por el modelo', async () => {
  const { a, llamadas } = montar({ respuestaIA: CONSULTA, db: { contarComentariosUsuario: async () => 11 } })
  const r = await a.manejar(comentario('precio'))
  assert.equal(r.motivo, 'demasiados comentarios hoy')
  assert.equal(llamadas.ia.length, 0)
})

test('la cuenta propia se reconoce también por el @usuario', async () => {
  const { a, llamadas } = montar({ respuestaIA: CONSULTA, extra: { cuentaPropiaUsuario: () => '@muebles_decasa' } })
  const r = await a.manejar({ id: 'p1', text: '¡Gracias por comentar!', from: { id: 'OTRO-ID', username: 'muebles_decasa' }, media: { id: 'M1' } })
  assert.equal(r.motivo, 'comentario propio')
  assert.equal(llamadas.ia.length, 0)
})

test('el texto de la publicación le gana a la visión (una foto de ambiente puede engañar)', async () => {
  const { a, llamadas } = montar({
    caption: 'Nuevo reloj de pared ✨', respuestaIA: CONSULTA,
    publicacion: { categoria: 'sofas', fuente: 'visión', descripcion: 'sala con sofá gris y reloj' },
  })
  await a.manejar(comentario('precio'))
  assert.ok(llamadas.privadas[0].includes('x.co/catalogo/reloj'))
})

test('si el cliente dice "relojes" se le manda el catálogo de relojes', async () => {
  const { a, llamadas } = montar({ respuestaIA: CONSULTA, publicacion: { categoria: 'sillas_comedor', fuente: 'visión' } })
  await a.manejar(comentario('precio de los relojes?'))
  assert.ok(llamadas.privadas[0].includes('x.co/catalogo/reloj'))
})

test('bandeja: recibir guarda con retraso, no duplica y avisa del insulto una sola vez', async () => {
  const cola = new Map()
  const db = {
    encolarComentario: async ({ commentId, retrasoSeg }) => {
      if (cola.has(commentId)) return false
      cola.set(commentId, { retrasoSeg }); return true
    },
    terminarComentario: async () => {},
  }
  const { a, llamadas } = montar({ respuestaIA: CONSULTA, db, extra: { retrasoSegundos: () => 45 } })
  const c = comentario('precio?')
  assert.deepEqual(await a.recibir(c), { accion: 'en bandeja' })
  assert.deepEqual(await a.recibir(c), { accion: 'nada', motivo: 'ya recibido' })
  assert.equal(cola.get(c.id).retrasoSeg, 45)
  assert.equal(llamadas.publicas.length + llamadas.privadas.length, 0, 'nada se envía en el webhook')

  const h = comentario('son unos estafadores')
  await a.recibir(h); await a.recibir(h)
  assert.equal(llamadas.alertas.length, 1)
})

test('bandeja: el worker reintenta lo pasajero y al final se rinde con alerta', async () => {
  const filas = []
  const estados = {}
  let reintentos = 0
  const db = {
    tomarComentariosListos: async () => filas.splice(0),
    guardarProgresoComentario: async () => {},
    terminarComentario: async (id, estado) => { estados[id] = estado },
    reintentarComentario: async () => { reintentos++ },
  }
  const { a, llamadas } = montar({
    caption: 'Sofá', respuestaIA: CONSULTA, db,
    privado: async () => ({ ok: false, reintentable: true, status: 500, mensaje: 'error interno' }),
  })
  const c = comentario('precio?')
  filas.push({ commentId: c.id, datos: c, progreso: {}, intentos: 0 })
  await a.procesarCola()
  assert.equal(reintentos, 1)
  assert.equal(estados[c.id], undefined)

  // Último intento: ya no se reintenta; se pide en público que escriba y se avisa.
  filas.push({ commentId: c.id, datos: c, progreso: {}, intentos: MAX_INTENTOS - 1 })
  await a.procesarCola()
  assert.equal(estados[c.id], 'hecho')
  assert.match(llamadas.publicas[0], /[Ee]scríbenos/)
  assert.ok(llamadas.alertas.some(x => /escribir al interno/.test(x.t)))
})

// ── Mejoras del 2026-12-10 (segunda tanda) ────────────────────────────────────

test('Cuadros: el comentario o el texto de la publicación lo reconocen', () => {
  assert.deepEqual(agente.categoriasDeTexto('Nuevo cuadro abstracto 🖼️'), ['cuadros'])
  assert.deepEqual(agente.categoriasDeTexto('tienen lienzos grandes?'), ['cuadros'])
  assert.equal(require('../negocio').CATEGORIAS.cuadros, 'Cuadros')
})

test('fuera de horario el DM dice cuándo le responden; en horario no dice nada', async () => {
  const cerrado = montar({ caption: 'Sofá Roma', respuestaIA: CONSULTA, extra: { proximaAtencion: () => 'mañana lunes a partir de las 8am' } })
  await cerrado.a.manejar(comentario('precio?'))
  assert.match(cerrado.llamadas.privadas[0], /fuera de horario, pero mañana lunes a partir de las 8am te respondemos/)

  const abierto = montar({ caption: 'Sofá Roma', respuestaIA: CONSULTA })
  await abierto.a.manejar(comentario('precio?'))
  assert.doesNotMatch(abierto.llamadas.privadas[0], /fuera de horario/)
})

test('el historial se guarda con el id del DM que devuelve Meta, y la publicación va con su enlace', async () => {
  const { a, llamadas } = montar({
    caption: 'Sofá Roma', respuestaIA: CONSULTA,
    publicacion: { permalink: 'https://www.instagram.com/p/ABC123/' },
    privado: async () => ({ ok: true, destinatarioId: 'DM-99' }),
  })
  await a.manejar(comentario('precio?'))
  assert.equal(llamadas.guardados[0][0], 'DM-99')
  assert.match(llamadas.guardados[0][2], /^\[Comentó en la publicación "Sofá Roma" · https:\/\/www\.instagram\.com\/p\/ABC123\/\] precio\?$/)
  assert.deepEqual(llamadas.dms, ['U1'], '"ya le escribimos" sigue por el id del comentario')
})

test('tarjeta de Redes: qué comentó, el enlace a la publicación y el catálogo enviado', () => {
  const r = agente.resumenParaElEquipo([
    { role: 'user', content: '[Comentó en la publicación "Reloj Angel" · https://www.instagram.com/p/XYZ/] precio?' },
    { role: 'assistant', content: '¡Hola! 😊\n\nTe comparto nuestro catálogo de relojes 👇\nhttps://x.co/catalogo/reloj\n\nCualquier pregunta…' },
    { role: 'user', content: 'cuánto vale el dorado?' },
  ], 'cuánto vale el dorado?')
  assert.match(r, /^Respondió por DM/, 'RedesView reconoce la tarjeta por este comienzo')
  assert.match(r, /Comentó en "Reloj Angel": "precio\?"/)
  assert.match(r, /Publicación: https:\/\/www\.instagram\.com\/p\/XYZ\//)
  assert.match(r, /Le enviamos: https:\/\/x\.co\/catalogo\/reloj/)
  assert.match(r, /Escribió: "cuánto vale el dorado\?"/)

  // Etiqueta vieja (sin enlace) y DM sin comentario siguen funcionando.
  assert.match(agente.resumenParaElEquipo([{ role: 'user', content: '[Comentó en la publicación "Comedor"] info' }], 'hola'), /Comentó en "Comedor": "info"/)
  assert.equal(agente.resumenParaElEquipo([], 'hola'), 'Escribió por DM: "hola"')
})

test('el eco del DM por un comentario no se confunde con un asesor aunque llegue con otro id', () => {
  const texto = '¡Hola! 😊 Te damos la bienvenida a DeCasa. Te comparto nuestro catálogo de sofás 👇'
  agente.registrarEnviadoPorIA(agente.ECO_COMENTARIOS, texto)
  assert.equal(agente.ecoEsDeLaIA('OTRO-ID-DEL-DM', texto), true)
  assert.equal(agente.ecoEsDeLaIA('OTRO-ID-DEL-DM', 'Hola, soy Ana del equipo, ¿en qué te ayudo?'), false)
})

// Caso real del 2026-12-10: "¿En qué podemos ayudarte hoy?" y enseguida "¿Qué fue lo que
// más te gustó…?". La pregunta la hace el sistema: la del saludo se quita.
test('si no se sabe qué le gustó, el saludo no trae su propia pregunta', async () => {
  const { a, llamadas } = montar({
    publicacion: { categoria: null },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos al interno 📩', saludo_privado: '¡Hola! Te damos la bienvenida a la tienda. ¿En qué podemos ayudarte hoy?' },
  })
  await a.manejar(comentario('precio?'))
  const dm = llamadas.privadas[0]
  assert.doesNotMatch(dm, /En qué podemos ayudarte/)
  assert.match(dm, /^¡Hola! Te damos la bienvenida a la tienda\.\n\n/)
  // La única pregunta es la del sistema, y va de última (informe 2026-12-11).
  assert.match(dm, /\n\n¿Qué fue lo que más te gustó[^\n]*$/)
  assert.equal((dm.match(/¿/g) ?? []).length, 1)
})

// Dueño, 2026-12-10: el privado recomienda, sin obligar, dejar el celular. En una queja no.
test('el privado recomienda dejar el celular (opcional), menos en una queja', async () => {
  const { a, llamadas } = montar({ caption: 'Sofá', respuestaIA: CONSULTA })
  await a.manejar(comentario('precio?'))
  // Justo antes de la pregunta final, que es lo último que lee (informe 2026-12-11).
  assert.match(llamadas.privadas[0], /dejarnos tu número de celular y un asesor te contacta \(es opcional\)\.\n\n¿[^\n]*\?[^\n]*$/)

  const queja = montar({ caption: 'Sofá', respuestaIA: { tipo: 'queja', respuesta_publica: 'Te escribimos 📩', saludo_privado: 'Lamentamos lo ocurrido, ya revisamos tu caso.' } })
  await queja.a.manejar(comentario('no me han entregado mi pedido'))
  assert.doesNotMatch(queja.llamadas.privadas[0] ?? '', /celular/)
})

// Dueño, 2026-12-10: lo que se sabe que le interesó va a su perfil (y de ahí a Clientes →
// Redes). La sospecha de la visión no.
test('el interés seguro del comentario va al perfil; la sospecha de la foto no', async () => {
  const recordados = []
  const seguro = montar({
    caption: 'Nuevo reloj de pared ✨', respuestaIA: CONSULTA,
    extra: { recordarInteres: async (u, d) => recordados.push(d) },
  })
  await seguro.a.manejar(comentario('precio'))
  assert.deepEqual(recordados, [{ categorias: ['relojes'], productos: [] }])

  const sospecha = montar({
    caption: '✨', respuestaIA: CONSULTA, publicacion: { categoria: 'relojes', fuente: 'visión' },
    extra: { recordarInteres: async (u, d) => recordados.push(d) },
  })
  await sospecha.a.manejar(comentario('precio'))
  assert.equal(recordados.length, 1)
})

// Caso real del 2026-12-11: comentó "Prexio" en el reel de la Silla Nube giratoria y le
// llegó el catálogo de comedores. Si se sabe QUÉ producto es, se le habla de ese producto.
test('producto conocido: el privado habla de ESE producto (precio del código), no manda un catálogo', async () => {
  const pedidas = []
  const { a, llamadas } = montar({
    caption: 'Silla Nube giratoria, perfecta para tu sala o comedor',
    publicacion: { categoria: 'sillas_aux', producto: 'SILLAS NUBE GIRATORIA', fuente: 'texto de la publicación' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: '¡Hola! Ya te escribimos al interno 📩', saludo_privado: '¡Hola! Te damos la bienvenida. ¿En qué podemos ayudarte hoy?' },
    extra: { fichaProducto: (n) => { pedidas.push(n); return { nombre: 'Sillas Nube Giratoria', texto: '✨ *Sillas Nube Giratoria*\n💰 $980.000.', url: 'https://x.co/c/sillas?hoja=7' } } },
  })
  await a.manejar(comentario('Prexio'))
  const dm = llamadas.privadas[0]
  assert.deepEqual(pedidas, ['SILLAS NUBE GIRATORIA'])
  assert.match(dm, /Sillas Nube Giratoria/)
  assert.match(dm, /\$980\.000/)
  assert.match(dm, /hoja=7/)
  assert.doesNotMatch(dm, /catálogo de/)
  assert.doesNotMatch(dm, /¿En qué podemos ayudarte hoy\?/, 'no dos preguntas seguidas')
  assert.match(dm, /más fotos/)
})

test('sin ficha del producto (no está en el inventario cargado) se sigue con el catálogo de su categoría', async () => {
  const { a, llamadas } = montar({
    caption: '✨',
    publicacion: { categoria: 'relojes', producto: 'RELOJ DE PARED ANGEL', fuente: 'foto del catálogo' },
    respuestaIA: CONSULTA,
    extra: { fichaProducto: () => null },
  })
  await a.manejar(comentario('precio'))
  assert.match(llamadas.privadas[0], /catálogo de relojes/)
})

// ── Informe 2026-12-11: el privado responde lo que preguntó y lo deja decidiendo ────────

// Caso real del 2026-12-11 (reel con texto de categoría): "¿En qué podemos ayudarte hoy?",
// el catálogo, "cuéntanos qué te gusta", el celular y el horario de último. Ahora: precio
// "desde" del inventario, una sola pregunta y de última.
test('categoría sin producto: precio "desde" del inventario, una sola pregunta y al final', async () => {
  const pedidas = []
  const { a, llamadas } = montar({
    caption: 'Nuestros comedores 🤎',
    respuestaIA: { tipo: 'consulta', respuesta_publica: '¡Ya te escribimos al interno! 📩', saludo_privado: '¡Hola! Te damos la bienvenida a DeCasa. ¿En qué podemos ayudarte hoy?' },
    extra: { resumenCategoria: (clave) => { pedidas.push(clave); return { desde: 1480000, enExistencia: 3 } } },
  })
  await a.manejar(comentario('Prexio'))
  const dm = llamadas.privadas[0]
  assert.deepEqual(pedidas, ['bases_comedores'])
  assert.match(dm, /En comedores tenemos opciones desde \$1\.480\.000 y 3 modelos en existencia para entrega inmediata\./)
  assert.match(dm, /https:\/\/x\.co\/c\/comedores/)
  assert.doesNotMatch(dm, /En qué podemos ayudarte/)
  assert.equal((dm.match(/¿/g) ?? []).length, 1, 'una sola pregunta')
  assert.match(dm, /\n\n¿[^\n]*\?[^\n]*$/, 'la pregunta es lo último')
})

test('sin inventario de la categoría no se inventa un precio', async () => {
  const { a, llamadas } = montar({ caption: 'Nuestros comedores 🤎', respuestaIA: CONSULTA, extra: { resumenCategoria: () => null } })
  await a.manejar(comentario('precio'))
  assert.doesNotMatch(llamadas.privadas[0], /desde \$/)
})

// Desde el 2026-12-11 Elena contesta el interno: decir "te respondemos a las 8" es falso.
test('fuera de horario, si Elena contesta el interno, no promete "te respondemos a las 8"', async () => {
  const { a, llamadas } = montar({
    caption: 'Sofá Roma', respuestaIA: CONSULTA,
    extra: { proximaAtencion: () => 'mañana lunes a partir de las 8am', elenaContestaElInterno: () => true },
  })
  await a.manejar(comentario('precio?'))
  const dm = llamadas.privadas[0]
  assert.doesNotMatch(dm, /fuera de horario, pero/)
  assert.match(dm, /te respondemos por aquí mismo/)
  assert.match(dm, /te lo confirmamos mañana lunes a partir de las 8am\./)
  assert.match(dm, /\n\n¿[^\n]*\?[^\n]*$/, 'la pregunta sigue siendo lo último')
})

test('producto conocido: la pregunta final sale de la ficha (lo que de verdad hay)', async () => {
  const { a, llamadas } = montar({
    caption: 'Cama Miami',
    publicacion: { categoria: 'camas', producto: 'CAMA MIAMI', fuente: 'texto de la publicación' },
    respuestaIA: CONSULTA,
    extra: { fichaProducto: () => ({ nombre: 'Cama Miami', texto: '✨ *Cama Miami*\n💰 Desde $2.480.000 hasta $2.980.000.', url: null, pregunta: '¿Qué medida te sirve? Así te digo el precio exacto 😊' }) },
  })
  await a.manejar(comentario('precio'))
  const dm = llamadas.privadas[0]
  assert.match(dm, /¿Qué medida te sirve\? Así te digo el precio exacto 😊$/)
  assert.doesNotMatch(dm, /colores disponibles/)
})

test('la ficha real: material, opciones y pregunta según lo que hay en la base', () => {
  agente.setInventarioParaPruebas([
    { nombre: 'SOFA CAMA TORELLO DOS PUESTOS', subcategoria: 'sofas_camas', precio: 3140000, medidas: '1.80 x 0.90', material: 'Tapizado (Tela Antifluido), Patas Flor Morado Natural', existencias: 1, variantes: [] },
    { nombre: 'CAMA MIAMI', subcategoria: 'camas', precio: 2880000, medidas: '1.60 / 1.90', material: 'Flor Morado', variantes: [
      { etiqueta: '1.90', precio: 2480000, tipo: 'Cama Miami medidas', afectaPrecio: true },
      { etiqueta: '1.60', precio: 2980000, tipo: 'Cama Miami medidas', afectaPrecio: true },
    ] },
    { nombre: 'Silla comedor Selene', subcategoria: 'sillas_comedor', precio: 780000, medidas: '45x50', material: 'Madera', variantes: [
      { etiqueta: 'Natural', precio: 780000, tipo: 'Colores selene', afectaPrecio: true },
      { etiqueta: 'cafe', precio: 780000, tipo: 'Colores selene', afectaPrecio: true },
    ] },
  ])
  const torello = agente.fichaParaComentario('SOFA CAMA TORELLO DOS PUESTOS')
  assert.ok(torello.texto.includes('📏 Medidas: 1.80 x 0.90 · Tapizado (Tela Antifluido), Patas Flor Morado Natural'))
  assert.match(torello.pregunta, /más fotos/)
  assert.doesNotMatch(torello.texto + torello.pregunta, /colores disponibles/)

  const miami = agente.fichaParaComentario('CAMA MIAMI')
  assert.equal(miami.pregunta, '¿Qué medida te sirve? Así te digo el precio exacto 😊')

  const selene = agente.fichaParaComentario('Silla comedor Selene')
  assert.match(selene.texto, /🎨 Opciones: Natural, cafe/)
  assert.match(selene.pregunta, /Cuál de las opciones te gusta más/)

  // El precio "desde" de una categoría, con las reglas de variantes, y cuántos hay en existencia.
  assert.deepEqual(agente.resumenCategoriaComentario('camas'), { desde: 2480000, enExistencia: 0 })
  assert.deepEqual(agente.resumenCategoriaComentario('sofas_camas'), { desde: 3140000, enExistencia: 1 })
  assert.equal(agente.resumenCategoriaComentario('relojes'), null)
  agente.setInventarioParaPruebas([])
})

// Caso real del 2026-12-11: "Prexio". Si la IA no responde, las reglas de respaldo tienen
// que reconocer igual la pregunta por el precio, con las faltas de ortografía de verdad.
test('reglas de respaldo: "Prexio", "presio" y "balor" son consultas', () => {
  for (const t of ['Prexio', 'presio?', 'qué balor tiene', 'Precio']) {
    assert.equal(agente.clasificarComentario(t), 'consulta', t)
  }
  assert.equal(agente.clasificarComentario('qué lindo 😍'), null)
})

// Informe 2026-12-11: en Instagram la foto llegaba antes que el texto ("mira la foto 👇").
// Ahora enviar_foto la deja en cola y sale después del texto del turno.
test('enviar_foto no manda la foto en el acto: queda en cola para después del texto', async () => {
  const ig = require('../instagram')
  const db = require('../db')
  const orig = { img: ig.sendImageMessage, ult: db.setUltimoProducto, reg: db.registrarMensajeEnviado }
  const enviadas = []
  ig.sendImageMessage = async (_p, url) => { enviadas.push(url); return 'mid-1' }
  db.setUltimoProducto = async () => {}
  db.registrarMensajeEnviado = () => {}
  agente.setInventarioParaPruebas([{ nombre: 'CAMA BALI', subcategoria: 'camas', precio: 2880000, imagen: 'https://res.cloudinary.com/bali.jpg', imagen2: 'https://res.cloudinary.com/bali2.jpg', variantes: [] }])
  try {
    const r = await agente.ejecutarTool('PSID-FOTO', 'enviar_foto', { nombre_producto: 'Cama Bali' }, {})
    assert.match(String(r), /Foto de CAMA BALI enviada/)
    assert.deepEqual(enviadas, [], 'todavía no sale')
    assert.equal(await agente.enviarFotosPendientes('PSID-FOTO'), 2)
    assert.deepEqual(enviadas, ['https://res.cloudinary.com/bali.jpg', 'https://res.cloudinary.com/bali2.jpg'])
    assert.equal(agente.fotosPendientes.has('PSID-FOTO'), false)
  } finally {
    Object.assign(ig, { sendImageMessage: orig.img })
    Object.assign(db, { setUltimoProducto: orig.ult, registrarMensajeEnviado: orig.reg })
    agente.setInventarioParaPruebas([])
  }
})

// Informe 2026-12-11: después de la última respuesta de Elena, la tarjeta del equipo dice qué
// vio (precio del código) y en qué pregunta quedó, para que el asesor no empiece de cero.
test('tarjeta tras la última respuesta de Elena: lo que vio y la pregunta pendiente', () => {
  const historial = [
    { role: 'user', content: '[Comentó en la publicación "Cama Miami"] precio' },
    { role: 'assistant', content: '¡Hola! …¿Qué medida te sirve?' },
    { role: 'user', content: 'la de 1.60 cuánto?' },
    { role: 'assistant', content: 'La de 1.60 está en $2.980.000 😊 ¿Te la separamos o prefieres que te confirmemos la entrega?' },
  ]
  const quedoEn = agente.preguntaPendiente(historial)
  assert.equal(quedoEn, '¿Te la separamos o prefieres que te confirmemos la entrega?')
  const r = agente.resumenParaElEquipo(historial, 'la de 1.60 cuánto?', { productos: ['CAMA MIAMI (desde $2.480.000)'], quedoEn })
  assert.match(r, /^Respondió por DM/, 'el comienzo que reconoce RedesView no cambia')
  assert.match(r, /Vio: CAMA MIAMI \(desde \$2\.480\.000\)/)
  assert.match(r, /Quedó en: "¿Te la separamos/)

  // Si lo último lo dijo el cliente o un asesor, no hay pregunta pendiente de Elena.
  assert.equal(agente.preguntaPendiente(historial.slice(0, 3)), null)
  assert.equal(agente.preguntaPendiente([...historial.slice(0, 3), { role: 'assistant', content: '[Asesor] ¿Te llamo?' }]), null)
})
