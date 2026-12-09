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

test('el cliente responde al DM del comentario: tarjeta de asesor con lo que comentó y lo que escribió', async () => {
  historial.push({ role: 'user', content: '[Comentó en la publicación "Comedor Bali"] precio?' })
  historial.push({ role: 'assistant', content: '¡Hola! Te damos la bienvenida…' })

  await agente.anotarDmParaElEquipo('P1', { texto: 'el de 6 puestos en cuánto sale?' })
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

test('ráfaga de mensajes: una sola tarjeta', async () => {
  await Promise.all([
    agente.anotarDmParaElEquipo('P2', { texto: 'hola' }),
    agente.anotarDmParaElEquipo('P2', { texto: 'quiero info' }),
    agente.anotarDmParaElEquipo('P2', { texto: 'del sofá' }),
  ])
  await esperar()
  assert.equal(enviados.length, 1)
  assert.equal(guardados.length, 3, 'igual se guarda todo lo que escribió')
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

test('DM que no viene de un comentario: tarjeta con lo que escribió', async () => {
  await agente.anotarDmParaElEquipo('P5', { texto: null, adjuntos: [{ type: 'image' }] })
  await esperar()
  assert.equal(enviados.length, 1)
  assert.match(enviados[0].resumen, /envió: image/)
})
