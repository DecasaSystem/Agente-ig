'use strict'
// Lector del chat (dueño, 2026-12-10): Elena lee los DM que atiende el equipo y llena la
// ficha del cliente, sin escribirle. Lo importante es que NO guarde lo que el modelo se
// invente: cada dato se comprueba contra lo que escribió el cliente.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { crearLectorChat } = require('../lector-chat')
const contacto = require('../contacto')

const negocio = {
  nombreEmpresa: 'DeCasa',
  CATEGORIAS: { bases_comedores: 'Comedores', sofas: 'Sofás', cuadros: 'Cuadros', relojes: 'Relojes' },
}
const INVENTARIO = ['COMEDOR BALI 6 PUESTOS', 'RELOJ DE PARED ANGEL']

function montar(historial, respuestaModelo) {
  const perfiles = []
  const sincronizados = []
  const pedidos = []
  const lector = crearLectorChat({
    openai: { chat: { completions: { create: async (p) => { pedidos.push(p); return { choices: [{ message: { content: JSON.stringify(respuestaModelo) } }] } } } } },
    db: { getHistorial: async () => historial },
    negocio, contacto,
    buscarProducto: (n) => {
      const hit = INVENTARIO.find(p => p.toLowerCase().includes(String(n).toLowerCase().split(' ').slice(0, 2).join(' ')))
      return hit ? { nombre: hit } : null
    },
    actualizarPerfil: async (psid, cambios) => { perfiles.push(cambios) },
    sincronizar: async (psid) => { sincronizados.push(psid) },
    log: { log() {}, warn() {} },
  })
  return { lector, perfiles, sincronizados, pedidos }
}

const VACIO = { nombre: null, telefono: null, ciudad: null, presupuesto: null, espacio: null, categorias: [], productos: [], preferencias: [], interes: null }

test('saca nombre, celular, ciudad, presupuesto, categoría y producto de la conversación con el asesor', async () => {
  const historial = [
    { role: 'user', content: '[Comentó en la publicación "Comedor Bali"] precio?' },
    { role: 'assistant', content: '¡Hola! 😊 Te damos la bienvenida…' },
    { role: 'user', content: 'Hola, me interesa el comedor bali de 6 puestos para Armenia' },
    { role: 'assistant', content: '[Asesor] ¡Claro! ¿Con quién tengo el gusto?' },
    { role: 'user', content: 'Laura, mi cel es 300 123 4567. Tengo hasta 3 millones' },
  ]
  const { lector, perfiles, sincronizados, pedidos } = montar(historial, {
    ...VACIO, nombre: 'Laura', telefono: '300 123 4567', ciudad: 'Armenia', presupuesto: 3000000,
    categorias: ['bases_comedores'], productos: ['comedor bali'], interes: 'Busca el comedor Bali de 6 puestos para Armenia, hasta 3 millones',
  })
  const cambios = await lector.leer('P1')
  assert.deepEqual(cambios, {
    nombre: 'Laura', telefono_contacto: '+573001234567', ciudad: 'Armenia', presupuesto: 3000000,
    categorias_interes: ['bases_comedores'], productos_interes: ['COMEDOR BALI 6 PUESTOS'],
    interes: 'Busca el comedor Bali de 6 puestos para Armenia, hasta 3 millones',
  })
  assert.equal(perfiles.length, 1)
  assert.deepEqual(sincronizados, ['P1'])
  // El modelo ve quién dijo qué.
  assert.match(pedidos[0].messages[1].content, /ASESOR: ¡Claro! ¿Con quién tengo el gusto\?/)
  assert.match(pedidos[0].messages[1].content, /CLIENTE \(comentario en una publicación\): precio\?/)
})

test('no guarda lo que el cliente no escribió: celular de la tienda, nombre del asesor, categorías y productos que no existen', async () => {
  const historial = [
    { role: 'user', content: 'cuánto vale el sofá?' },
    { role: 'assistant', content: '[Asesor] Hola, soy Carlos. Escríbenos al 310 555 1234 y te contamos' },
    { role: 'user', content: 'ok gracias' },
  ]
  const { lector, perfiles, sincronizados } = montar(historial, {
    ...VACIO, nombre: 'Carlos', telefono: '310 555 1234', ciudad: 'Bogotá', categorias: ['sofas', 'naves_espaciales'], productos: ['sofá galáctico'],
  })
  const cambios = await lector.leer('P2')
  assert.deepEqual(cambios, { categorias_interes: ['sofas'] })
  assert.deepEqual(perfiles, [{ categorias_interes: ['sofas'] }])
  assert.deepEqual(sincronizados, ['P2'])
})

test('un mueble no es un nombre, y un presupuesto absurdo no se guarda', async () => {
  const historial = [{ role: 'user', content: 'Sofá' }, { role: 'user', content: 'tengo 500 pesos' }]
  const { lector } = montar(historial, { ...VACIO, nombre: 'Sofá', presupuesto: 500 })
  assert.deepEqual(await lector.leer('P3'), {})
})

test('si no hay nada que guardar no toca el perfil ni la ficha', async () => {
  const { lector, perfiles, sincronizados } = montar([{ role: 'user', content: 'hola' }], VACIO)
  await lector.leer('P4')
  assert.equal(perfiles.length, 0)
  assert.equal(sincronizados.length, 0)
})

test('una ráfaga de mensajes es una sola lectura, y hay tope por día', async () => {
  let lecturas = 0
  const lector = crearLectorChat({
    openai: { chat: { completions: { create: async () => { lecturas++; return { choices: [{ message: { content: JSON.stringify(VACIO) } }] } } } } },
    db: { getHistorial: async () => [{ role: 'user', content: 'hola' }] },
    negocio, contacto, actualizarPerfil: async () => {}, log: { log() {}, warn() {} },
    esperaMs: 10, maxLecturasDia: 2,
  })
  lector.programar('P5'); lector.programar('P5'); lector.programar('P5')
  await new Promise(r => setTimeout(r, 40))
  assert.equal(lecturas, 1)
  await lector.leer('P5'); await lector.leer('P5')
  assert.equal(lecturas, 2, 'la tercera del día ya no llama al modelo')
})

// Caso real del 2026-12-11: el cliente preguntó por un sofá cama, el asesor le dio el precio
// ($3.140.000) y la ficha quedó con ese precio como "presupuesto". El cliente nunca lo dijo.
test('el precio que dio el asesor no es el presupuesto del cliente', async () => {
  const historial = [
    { role: 'user', content: '[Comentó en la publicación "Sofá cama Torello"] precio' },
    { role: 'assistant', content: '[Asesor] Hola! El sofá cama Torello tiene un valor de $3.140.000' },
    { role: 'user', content: 'ok y lo tienen en gris?' },
  ]
  const { lector } = montar(historial, { ...VACIO, presupuesto: 3140000, espacio: 'sala pequeña', preferencias: ['color beige', 'gris'] })
  const cambios = await lector.leer('P5')
  assert.equal(cambios.presupuesto, undefined)
  assert.equal(cambios.espacio, undefined, 'nunca habló de su sala')
  assert.deepEqual(cambios.preferencias, ['gris'])
})

test('el presupuesto sí se guarda cuando lo dice el cliente, como lo diga', async () => {
  for (const [frase, cifra] of [['tengo como 2,5 palos', 2500000], ['mi presupuesto es 1.800.000', 1800000], ['hasta 900 mil', 900000]]) {
    const { lector } = montar([{ role: 'user', content: frase }], { ...VACIO, presupuesto: cifra })
    assert.equal((await lector.leer('P6')).presupuesto, cifra, frase)
  }
})
