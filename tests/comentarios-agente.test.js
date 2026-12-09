'use strict'
// Modo "solo comentarios" (comentarios-agente.js): la IA responde el comentario, le
// escribe al interno a quien pregunta y se calla. Todo simulado: sin red ni base de datos.

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { crearAgenteComentarios, textoSeguro, sinMenciones } = require('../comentarios-agente')
const agente = require('../index.js')

function montar({ respuestaIA, fallaIA = false, ultimoDm = null, caption = '', publicacion = null } = {}) {
  const llamadas = { publicas: [], privadas: [], alertas: [], guardados: [], dms: [], ia: [] }
  const respondidos = new Set()
  const openai = {
    chat: { completions: { create: async (body) => {
      llamadas.ia.push(JSON.parse(body.messages[1].content))
      if (fallaIA) throw new Error('timeout')
      return { choices: [{ message: { content: JSON.stringify(respuestaIA) } }] }
    } } },
  }
  const ig = {
    replyToComment: async (id, texto) => { llamadas.publicas.push(texto); return true },
    sendPrivateReplyToComment: async (id, texto) => { llamadas.privadas.push(texto); return true },
    getMediaDetails: async () => ({ caption }),
  }
  const db = {
    registrarComentario: async (id) => { if (respondidos.has(id)) return false; respondidos.add(id); return true },
    getUltimoDmComentario: async () => ultimoDm,
    registrarDmComentario: async (u) => { llamadas.dms.push(u) },
    guardarMensaje: async (...a) => { llamadas.guardados.push(a) },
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
  assert.doesNotMatch(llamadas.privadas[0], /silla|interesado/)
  assert.ok(llamadas.privadas[0].includes('x.co/catalogo/reloj'))

  const otro = montar({
    publicacion: { categoria: 'relojes', fuente: 'visión' },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos 📩', saludo_privado: '¡Hola! Bienvenido, qué lindo que te guste el reloj.' },
  })
  await otro.a.manejar(comentario('precio?'))
  assert.doesNotMatch(otro.llamadas.privadas[0], /Bienvenido/)
})

test('sin información de la publicación: no manda un catálogo cualquiera, le pregunta', async () => {
  const { a, llamadas } = montar({
    publicacion: { categoria: null },
    respuestaIA: { tipo: 'consulta', respuesta_publica: 'Te escribimos al interno 📩', saludo_privado: '¡Hola! Te damos la bienvenida a DeCasa 😊' },
  })
  await a.manejar(comentario('precio?'))
  assert.doesNotMatch(llamadas.privadas[0], /https?:/)
  assert.ok(llamadas.privadas[0].includes('¿Qué fue lo que más te gustó de la publicación?'))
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
    return { es_mueble: true, categorias: ['relojes'], texto_visible: '', descripcion: 'reloj de pared dorado' }
  }
  try {
    ig.getMediaDetails = async () => ({ caption: '', media_type: 'CAROUSEL_ALBUM' })
    const pub = await agente.describirPublicacion('M-car')
    assert.equal(pub.categoria, 'relojes')
    assert.equal(pub.fuente, 'visión')
    assert.deepEqual(pedidas, ['https://cdn/primera.jpg'])

    ig.getMediaDetails = async () => ({ caption: 'Nuevo', media_type: 'VIDEO', thumbnail_url: 'https://cdn/portada.jpg' })
    await agente.describirPublicacion('M-video')
    assert.equal(pedidas[1], 'https://cdn/portada.jpg', 'del video se mira la portada')

    // Sin foto o con error: queda solo el texto, nunca lanza.
    ig.descargarImagenPublica = async () => { throw new Error('403') }
    ig.getMediaDetails = async () => ({ caption: 'Reloj Angel', media_type: 'IMAGE', media_url: 'https://cdn/x.jpg' })
    const sinFoto = await agente.describirPublicacion('M-err')
    assert.equal(sinFoto.categoria, null)
    assert.equal(sinFoto.caption, 'Reloj Angel')
  } finally {
    ig.getMediaDetails = orig.det; ig.getPrimeraImagenCarrusel = orig.car
    ig.descargarImagenPublica = orig.des; vision.clasificarImagen = orig.cla
  }
})
