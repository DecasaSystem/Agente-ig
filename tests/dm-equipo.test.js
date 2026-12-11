'use strict'
// Modo solo comentarios: cuando el cliente contesta por DM, Elena no responde y al equipo
// le llega la tarjeta en Redes como si el cliente hubiera pedido un asesor. Una sola
// tarjeta por conversación abierta, aunque el cliente mande una ráfaga de mensajes.

const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

process.env.DECASA_API_URL = 'https://api.prueba'
const axios = require('axios')
const ig = require('../instagram')
const db = require('../db')
const agente = require('../index.js')

let enviados, guardados, transferidos, abierta, humano, historial, respuestasIA

beforeEach(() => {
  enviados = []; guardados = []; transferidos = []; respuestasIA = []
  abierta = false; humano = null
  historial = []
  agente._avisosAlEquipo.clear()
  axios.post = async (url, payload) => { if (url.includes('/api/redes/webhook')) enviados.push(payload); return { status: 201 } }
  ig.getUserInfo = async () => ({ nombre: 'Ana', username: 'ana.casa' })
  ig.sendTextMessage = async (...a) => { respuestasIA.push(a); return true }
  db.getOrCreateClienteByPsid = async () => 1
  db.actualizarInteraccion = async () => {}
  db.getHistorial = async () => historial
  db.guardarMensaje = async (psid, role, content) => { guardados.push({ psid, role, content }); historial.push({ role, content }) }
  db.getPerfil = async () => null
  db.getAsesorHumano = async () => humano
  db.conversacionAbiertaEnRedes = async () => abierta
  db.marcarTransferido = async (psid, v) => { transferidos.push([psid, v]) }
  db.registrarEvento = async () => {}
  db.encolarNotificacion = async () => {}
})

const esperar = () => new Promise(r => setTimeout(r, 20))

// Dueño, 2026-12-11: un DM directo no crea tarjeta; la tarjeta es para lo que llega por
// comentarios y atiende Elena (tras su última respuesta). Con Elena apagada en los DM
// (IG_RESPUESTAS_ELENA_DM=0), la respuesta al privado de un comentario sí avisa al equipo.
test('con Elena apagada en los DM, la respuesta al privado de un comentario crea la tarjeta', async () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "Comedor Bali"] precio?' })
  historial.push({ role: 'assistant', content: '¡Hola! Te damos la bienvenida…' })

  await agente.anotarDmParaElEquipo('P1', { texto: 'el de 6 puestos en cuánto sale?', elenaApagadaEnDm: true })
  await esperar()

  assert.equal(enviados.length, 1)
  const t = enviados[0]
  assert.equal(t.tipo, 'asesor')
  assert.equal(t.fuente, 'instagram')
  assert.equal(t.telefono, 'ig_P1')
  assert.match(t.resumen, /Comedor Bali/)
  assert.match(t.resumen, /6 puestos/)
  assert.match(t.contacto_url, /ig\.me\/m\/ana\.casa/)
  assert.deepEqual(transferidos, [['P1', true]])
  assert.equal(respuestasIA.length, 0, 'Elena no le contesta nada al cliente')
  assert.equal(guardados[0].content, 'el de 6 puestos en cuánto sale?')
})

test('ráfaga de mensajes de quien comentó (Elena apagada): una sola tarjeta', async () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "Sofá Roma"] info' })
  historial.push({ role: 'assistant', content: '¡Hola! Te damos la bienvenida…' })
  await Promise.all([
    agente.anotarDmParaElEquipo('P2', { texto: 'hola', elenaApagadaEnDm: true }),
    agente.anotarDmParaElEquipo('P2', { texto: 'quiero info', elenaApagadaEnDm: true }),
    agente.anotarDmParaElEquipo('P2', { texto: 'del sofá', elenaApagadaEnDm: true }),
  ])
  await esperar()
  assert.equal(enviados.length, 1)
  assert.equal(guardados.filter(g => g.psid === 'P2').length, 3, 'igual se guarda todo lo que escribió')
})

test('si ya hay tarjeta abierta o un asesor ya le escribe desde Instagram, no se crea otra', async () => {
  abierta = true
  await agente.anotarDmParaElEquipo('P3', { texto: 'hola' })
  abierta = false
  humano = { ultimoMensajeAt: new Date().toISOString() }
  await agente.anotarDmParaElEquipo('P4', { texto: 'hola' })
  await esperar()
  assert.equal(enviados.length, 0)
})

test('DM directo (no viene de un comentario): se guarda y se lee, pero NO crea tarjeta', async () => {
  await agente.anotarDmParaElEquipo('P5', { texto: null, adjuntos: [{ type: 'image' }] })
  await agente.anotarDmParaElEquipo('P5b', { texto: 'hola, cuánto vale el sofá roma?' })
  // Ni siquiera con Elena apagada: no hay comentario detrás.
  await agente.anotarDmParaElEquipo('P5c', { texto: 'buenas', elenaApagadaEnDm: true })
  await esperar()
  assert.equal(enviados.length, 0, 'ninguna tarjeta en el sistema de ventas')
  assert.deepEqual(transferidos, [], 'no se marca como transferido')
  assert.equal(respuestasIA.length, 0, 'Elena no le contesta')
  assert.match(guardados.find(g => g.psid === 'P5').content, /envió: image/)
})

test('quien comentó y ya agotó las respuestas de Elena: sus DM siguientes no crean otra tarjeta', async () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "Comedor Bali"] precio?' })
  historial.push({ role: 'assistant', content: '…' }, { role: 'user', content: 'a' }, { role: 'assistant', content: '…' })
  await agente.anotarDmParaElEquipo('P5d', { texto: 'y en efectivo?' })
  await esperar()
  assert.equal(enviados.length, 0, 'la tarjeta ya salió tras la última respuesta de Elena')
})

// Caso real del 2026-12-10: un reel sin descripción, el privado le preguntó qué le gustó y
// el cliente contestó "Cuadros". Se le manda ese catálogo en el acto y la tarjeta sale igual.
const PREGUNTA = '¡Hola! 😊 Te damos la bienvenida.\n\n¿Qué fue lo que más te gustó de la publicación? Cuéntanos, por ejemplo: sofás, comedores, sillas o relojes, y te mandamos ese catálogo con fotos y medidas 😊\n\nMientras tanto, aquí puedes ver todos nuestros catálogos 👇\nhttps://app.test/c'
function conCatalogos() {
  const e = agente._catalogos.estado
  e.visuales = [{ nombre: 'Comedores', slug: 'comedores' }]
  e.secciones = [{ categoria: 'Cuadros', productos: 3 }, { categoria: 'Espejos', productos: 12 }]
}

test('contesta "Cuadros" a la pregunta del comentario: se le manda el catálogo de cuadros', async () => {
  conCatalogos()
  historial.push({ role: 'user', content: '[Comentó en la publicación · https://www.instagram.com/reel/X/] precio' })
  historial.push({ role: 'assistant', content: PREGUNTA })

  await agente.anotarDmParaElEquipo('P6', { texto: 'Cuadros', elenaApagadaEnDm: true })
  await esperar()

  assert.equal(respuestasIA.length, 1)
  assert.match(respuestasIA[0][1], /catálogo de cuadros 👇\n\S+\/catalogo\/cuadros/)
  assert.ok(guardados.some(g => g.role === 'assistant' && /catalogo\/cuadros/.test(g.content)), 'queda en el historial (el eco no se lee como asesor)')
  assert.equal(enviados.length, 1, 'con Elena apagada, la tarjeta para el equipo sale igual')
  assert.match(enviados[0].resumen, /catalogo\/cuadros/, 'la tarjeta dice el último catálogo que se le mandó')

  // Ya no es lo último que le preguntamos: otro mensaje no vuelve a mandar nada.
  await agente.anotarDmParaElEquipo('P6', { texto: 'y espejos?' })
  assert.equal(respuestasIA.length, 1)
})

test('no manda catálogo si no nombra una categoría, si un asesor ya le escribe o si no le preguntamos', async () => {
  conCatalogos()
  historial.push({ role: 'assistant', content: PREGUNTA })
  await agente.anotarDmParaElEquipo('P7', { texto: 'el de la foto, cuánto vale?' })
  assert.equal(respuestasIA.length, 0)

  humano = { ultimoMensajeAt: new Date().toISOString() }
  await agente.anotarDmParaElEquipo('P8', { texto: 'cuadros' })
  assert.equal(respuestasIA.length, 0)

  humano = null
  historial.length = 0
  historial.push({ role: 'assistant', content: '¡Hola! Te comparto nuestro catálogo de comedores 👇 https://app.test/c/comedores' })
  await agente.anotarDmParaElEquipo('P9', { texto: 'cuadros' })
  assert.equal(respuestasIA.length, 0)
})

// Dueño, 2026-12-10: el privado le recomienda dejar su celular. Si lo deja, va a su perfil
// y viaja en la tarjeta (campo contacto) para Clientes → Redes.
test('si deja su celular en el DM, queda en el perfil (aunque sea un DM directo, sin tarjeta)', async () => {
  let perfil = null
  db.getPerfil = async () => perfil
  db.setPerfil = async (_p, nuevo) => { perfil = nuevo }
  await agente.anotarDmParaElEquipo('P10', { texto: 'claro, mi número es 300 123 4567' })
  await esperar()
  assert.equal(perfil?.telefono_contacto, '+573001234567')
  assert.equal(enviados.length, 0, 'un DM directo no crea tarjeta')

  // Si viene de un comentario y Elena está apagada, la tarjeta lleva el celular.
  historial.push({ role: 'user', content: '[Comentó en la publicación "Comedor Bali"] precio?' })
  historial.push({ role: 'assistant', content: '¡Hola!…' })
  await agente.anotarDmParaElEquipo('P10b', { texto: 'mi número es 300 123 4567', elenaApagadaEnDm: true })
  await esperar()
  assert.equal(enviados.length, 1)
  assert.equal(enviados[0].contacto?.telefono, '+573001234567')
})

test('un precio o una medida no se toman como celular', async () => {
  let perfil = null
  db.getPerfil = async () => perfil
  db.setPerfil = async (_p, nuevo) => { perfil = nuevo }
  await agente.anotarDmParaElEquipo('P11', { texto: 'me lo dejan en 1.200.000? mide 1.80' })
  assert.equal(perfil?.telefono_contacto ?? null, null)
})

// Informe 2026-12-11: "¿cuánto vale este?" + un reel compartido. Antes solo quedaba el texto
// y el asesor no sabía de cuál producto le hablaba.
test('el adjunto se anota aunque el cliente también escriba, y se dice de qué producto es', async () => {
  agente.setInventarioParaPruebas([{ nombre: 'CAMA MIAMI', subcategoria: 'camas', precio: 2880000, variantes: [] }])
  try {
    await agente.anotarDmParaElEquipo('P9', {
      texto: 'cuánto vale este?',
      adjuntos: [{ type: 'ig_reel', payload: { title: 'Nuestra Cama Miami en flor morado ✨' } }],
    })
    const guardado = guardados.find(g => g.psid === 'P9' && g.role === 'user')
    assert.equal(guardado.content, 'cuánto vale este? [el cliente envió: ig_reel · publicación de CAMA MIAMI]')
  } finally {
    agente.setInventarioParaPruebas([])
  }
})
