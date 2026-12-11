'use strict'
// Dueño, 2026-12-11: "no quiero un bot de respuestas automáticas". Cuando alguien que
// COMENTÓ contesta el privado, le responde la Elena de siempre (herramientas, precios,
// fotos…) hasta 3 veces; su última respuesta deja al cliente decidiendo y ahí sale la
// tarjeta para el equipo. Quien escribe al interno sin haber comentado es del equipo.

const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')

process.env.DECASA_API_URL = 'https://api.prueba'
const axios = require('axios')
const ig = require('../instagram')
const db = require('../db')
const agente = require('../index.js')

let historial, humano, abierta, tarjetas, enviados, transferido, pedidosIA

beforeEach(() => {
  historial = []; humano = null; abierta = false; tarjetas = []; enviados = []; transferido = false; pedidosIA = []
  agente._avisosAlEquipo.clear()
  axios.post = async (url, payload) => { if (url.includes('/api/redes/webhook')) tarjetas.push(payload); return { status: 201 } }
  ig.getUserInfo = async () => ({ nombre: 'Ana', username: 'ana.casa' })
  ig.sendTextMessage = async (psid, t) => { enviados.push(t); return true }
  ig.sendTypingOn = async () => {}
  Object.assign(db, {
    getHistorial: async (_p, n = 12) => historial.slice(-n),
    guardarMensaje: async (_p, role, content) => { historial.push({ role, content }) },
    getAsesorHumano: async () => humano,
    conversacionAbiertaEnRedes: async () => abierta || transferido,
    getOrCreateClienteByPsid: async () => 1,
    actualizarInteraccion: async () => {},
    minutosDesdeUltimaInteraccion: async () => 1,
    debeEsperarAsesor: async () => transferido,
    tomadaPorAsesor: async () => false,
    asesorAtendiendo: async () => false,
    marcarTransferido: async (_p, v) => { transferido = v },
    getEstado: async () => ({ transferido }),
    getUltimosMostrados: async () => null,
    getPerfil: async () => null,
    setPerfil: async () => {},
    getResumen: async () => null,
    getResumenConversacion: async () => null,
    contarMensajes: async () => historial.length,
    getGastoHoy: async () => ({ usd: 0 }),
    sumarGasto: async () => {},
    registrarGasto: async () => {},
    registrarEvento: async () => {},
    encolarNotificacion: async () => {},
    solicitudAsesorPendiente: async () => false,
  })
  agente._openai.chat.completions.create = async (p) => {
    pedidosIA.push(p)
    return { choices: [{ message: { role: 'assistant', content: 'La Silla Nube giratoria está en $980.000 😍 ¿La quieres en gris o en beige?' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } }
  }
})

const conComentario = () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "SILLAS NUBE GIRATORIA"] Prexio' })
  historial.push({ role: 'assistant', content: '¡Hola! Te damos la bienvenida…' })
}

test('quien comentó: Elena tiene 3 respuestas; después, o si el equipo ya le escribió, es del equipo', async () => {
  conComentario()
  assert.deepEqual(await agente.turnoDeElenaEnDm('P1'), { numero: 1, maximo: 3, producto: null })
  historial.push({ role: 'user', content: 'en cuánto sale?' }, { role: 'assistant', content: '…' })
  historial.push({ role: 'user', content: 'y en gris?' }, { role: 'assistant', content: '…' })
  assert.deepEqual(await agente.turnoDeElenaEnDm('P1'), { numero: 3, maximo: 3, producto: null })
  historial.push({ role: 'user', content: 'ok' }, { role: 'assistant', content: '…' })
  assert.equal(await agente.turnoDeElenaEnDm('P1'), null, 'ya usó sus 3')

  // Un comentario nuevo le da otras 3.
  conComentario()
  assert.deepEqual(await agente.turnoDeElenaEnDm('P1'), { numero: 1, maximo: 3, producto: null })
  // Pero si alguien del equipo ya le escribió después del comentario, no.
  historial.push({ role: 'assistant', content: '[Asesor] Hola Ana, te ayudo' })
  assert.equal(await agente.turnoDeElenaEnDm('P1'), null)
})

test('sin comentario (escribió directo al interno), con la conversación tomada o con IG_RESPUESTAS_ELENA_DM=0, no contesta Elena', async () => {
  historial.push({ role: 'user', content: 'hola, tienen comedores?' })
  assert.equal(await agente.turnoDeElenaEnDm('P2'), null)
  historial = []; conComentario(); abierta = true
  assert.equal(await agente.turnoDeElenaEnDm('P2'), null)
  abierta = false
  assert.equal(await agente.turnoDeElenaEnDm('P2', { maximo: 0 }), null)
})

test('la nota del turno: sin nombre ni "soy un bot", información real, y la última deja al cliente decidiendo', () => {
  const primera = agente.notaTurnoComentario({ numero: 1, maximo: 3 })
  assert.match(primera, /NO te presentes con ningún nombre/)
  assert.match(primera, /esta es la 1/)
  assert.doesNotMatch(primera, /ÚLTIMA/)
  const ultima = agente.notaTurnoComentario({ numero: 3, maximo: 3 })
  assert.match(ultima, /ÚLTIMA/)
  assert.match(ultima, /decisión concreta/)
})

test('turno completo: la Elena de siempre responde con la nota; en la tercera respuesta sale la tarjeta y se calla', async () => {
  conComentario()
  for (const [i, texto] of ['en cuánto sale?', 'y qué colores hay?', 'me gusta la gris'].entries()) {
    const turno = await agente.turnoDeElenaEnDm('P3')
    assert.deepEqual(turno, { numero: i + 1, maximo: 3, producto: null })
    agente._turnosElenaDm.set('P3', turno)
    await agente._handleMessage('P3', texto, null, false, null, null)
    await new Promise(r => setTimeout(r, 20))
    const sistema = pedidosIA.at(-1).messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    assert.match(sistema, new RegExp(`esta es la ${i + 1}`))
    assert.equal(enviados.length, i + 1, 'contestó ella')
    assert.equal(tarjetas.length, i === 2 ? 1 : 0, 'la tarjeta sale solo tras la última')
  }
  assert.equal(transferido, true)
  assert.match(tarjetas[0].resumen ?? JSON.stringify(tarjetas[0]), /Nube|colores|gris/i)
  assert.equal(await agente.turnoDeElenaEnDm('P3'), null, 'ya la tiene el equipo')
})

// Caso real del 2026-12-11: privado de la Silla de Barra Cleo → "Mi número es 321… y sí
// quisiera más fotos". Instagram mandó el celular también como adjunto, el código lo tomó
// por "algo que no pudimos ver" y le ordenó a Elena "NO adivines, pídele una captura": ella
// le preguntó qué mueble había visto. Con texto, el adjunto no se impone a la conversación.
test('un adjunto que llega con el texto no le borra a Elena de qué producto se hablaba', async () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "Silla DE BARRA CLEO"] Precio?' })
  historial.push({ role: 'assistant', content: 'Hola, te damos la bienvenida a la tienda.\n\n✨ Silla De Barra Cleo\n💰 $480.000.\n\n¿Quieres que te mande más fotos para que lo veas de cerca? 😊' })
  for (const adjunto of [{ type: 'fallback', payload: {} }, { type: 'phone_number', payload: { title: '321 7723086' } }]) {
    pedidosIA.length = 0
    await agente._handleMessage('P-CLEO', 'Mi número es 3217723086 y si quisiera más fotos', [adjunto], false, null, null)
    await new Promise(r => setTimeout(r, 20))
    const alModelo = pedidosIA[0].messages.at(-1).content
    assert.doesNotMatch(String(alModelo), /NO adivines|pídele con amabilidad una captura|compartió algo de Instagram/, adjunto.type)
    assert.match(String(alModelo), /quisiera más fotos/)
    // El privado con la ficha sigue en lo que ve el modelo.
    assert.ok(pedidosIA[0].messages.some(m => m.role === 'assistant' && /Silla De Barra Cleo/.test(m.content)))
  }
})

test('mensaje "no soportado" con texto: no se le dice a Elena que el cliente mandó una foto', async () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "Silla DE BARRA CLEO"] Precio?' })
  historial.push({ role: 'assistant', content: '✨ Silla De Barra Cleo 💰 $480.000. ¿Quieres más fotos? 😊' })
  await agente._handleMessage('P-CLEO2', 'si, mándame más fotos', null, false, null, null, true)
  await new Promise(r => setTimeout(r, 20))
  const alModelo = String(pedidosIA.at(-1).messages.at(-1).content)
  assert.doesNotMatch(alModelo, /envió una FOTO/)
  assert.match(alModelo, /mándame más fotos/)
})

test('el turno le dice a Elena de qué producto del inventario es la publicación que comentó', async () => {
  agente.setInventarioParaPruebas([
    { nombre: 'SILLA DE BARRA CLEO', subcategoria: 'sillas_barra', precio: 480000, imagen: 'https://res.cloudinary.com/cleo.jpg', variantes: [] },
    { nombre: 'SILLA DE BARRA ROMA', subcategoria: 'sillas_barra', precio: 520000, variantes: [] },
  ])
  try {
    historial.push({ role: 'user', content: '[Comentó en la publicación "Silla DE BARRA CLEO" · https://www.instagram.com/p/X/] Precio?' })
    historial.push({ role: 'assistant', content: '✨ Silla De Barra Cleo 💰 $480.000.' })
    const turno = await agente.turnoDeElenaEnDm('P-CLEO3')
    assert.equal(turno.producto, 'SILLA DE BARRA CLEO')
    const nota = agente.notaTurnoComentario(turno)
    assert.match(nota, /es del producto "SILLA DE BARRA CLEO"/)
    assert.match(nota, /no le preguntes cuál mueble vio/)
    // Sin producto identificado, la nota no inventa uno.
    assert.doesNotMatch(agente.notaTurnoComentario({ numero: 1, maximo: 3, producto: null }), /es del producto/)
  } finally {
    agente.setInventarioParaPruebas([])
  }
})
