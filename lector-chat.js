'use strict'
// Lector del chat: Elena LEE la conversación por DM que atiende el equipo y llena la ficha
// del cliente en Clientes → Redes (sistema de ventas). No le escribe nada al cliente ni
// crea tarjetas (dueño, 2026-12-10: "Elena lee el chat pero no escribe, solo ve la info
// que pueda guardar y en qué está interesado").
//
// En modo "solo comentarios" Elena no conversa, así que no aprendía nada: las fichas de
// Instagram quedaban con el nombre y el @usuario, sin celular, sin ciudad y sin lo que
// busca, aunque se lo hubiera contado al asesor.
//
// Cómo:
//   1. Cada mensaje del cliente programa una lectura a los ESPERA_MS: una ráfaga de
//      mensajes es una sola lectura.
//   2. Se leen los últimos mensajes (del cliente y del asesor: si el asesor pregunta
//      "¿cómo te llamas?" y el cliente contesta "Laura", el nombre es Laura) y un modelo
//      barato devuelve los datos en JSON.
//   3. El CÓDIGO decide qué se guarda. El modelo puede equivocarse o inventar, así que:
//      - el celular tiene que ser un celular válido y estar escrito por el CLIENTE (no
//        el de la tienda ni el del asesor);
//      - el nombre y la ciudad tienen que aparecer en lo que escribió el cliente;
//      - las categorías, de la lista del negocio;
//      - los productos, del inventario de verdad;
//      - el presupuesto, en pesos y en un rango razonable.
//   4. Lo que pasa se funde con el perfil (lo nuevo manda, lo vacío no borra) y se manda a
//      la ficha.

const ESPERA_MS = 3 * 60 * 1000
const MAX_LECTURAS_DIA = 12
const MENSAJES = 16

const normalizar = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const soloDigitos = (s) => String(s ?? '').replace(/\D/g, '')

// Las cifras de plata que escribió el cliente: "3.140.000", "3140000", "3 millones",
// "2,5 palos", "800 mil", "800k". Con eso se comprueba que un presupuesto lo dijo él y no
// es el precio que le dio el asesor (caso real del 2026-12-11: la ficha guardó como
// presupuesto los $3.140.000 del sofá cama que preguntó).
function cifrasDeDinero(texto) {
  const t = normalizar(texto)
  const cifras = []
  const num = (x) => Number(String(x).replace(',', '.'))
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(millones|millon|mill|palos?|m)\b/g)) cifras.push(num(m[1]) * 1e6)
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(mil|k)\b/g)) cifras.push(num(m[1]) * 1e3)
  for (const m of t.matchAll(/\d{1,3}(?:[.,]\d{3})+|\d{5,}/g)) cifras.push(Number(m[0].replace(/[.,]/g, '')))
  return cifras.filter(n => Number.isFinite(n) && n > 0)
}
// Que el cliente hable de lo que tiene para gastar, no solo de un precio.
const HABLA_DE_PRESUPUESTO = /(presupuesto|tengo|cuento con|dispongo|alcanza|maximo|hasta|no mas de|menos de|gastar|invertir|pagar|me sale|por ahi|aprox)/

// Palabras con contenido (4+ letras) de un dato, para ver si el cliente las escribió.
const palabras = (s) => normalizar(s).split(/[^a-z0-9ñ]+/).filter(w => w.length >= 4)

function crearLectorChat({
  openai,
  modelo = 'gpt-4o-mini',
  db,
  negocio,
  contacto,
  buscarProducto = () => null,
  actualizarPerfil,
  sincronizar = async () => false,
  evento = () => {},
  log = console,
  esperaMs = ESPERA_MS,
  maxLecturasDia = MAX_LECTURAS_DIA,
  ahora = () => Date.now(),
} = {}) {
  const pendientes = new Map() // psid -> timer
  const lecturasHoy = new Map() // psid -> { dia, n }

  const categorias = () => Object.keys(negocio?.CATEGORIAS ?? {})

  function programar(psid) {
    if (!psid) return
    clearTimeout(pendientes.get(psid))
    const t = setTimeout(() => {
      pendientes.delete(psid)
      leer(psid).catch(e => log.warn?.(`[lector] ${psid}: ${e.message}`))
    }, esperaMs)
    t.unref?.()
    pendientes.set(psid, t)
  }

  function puedeLeer(psid) {
    const dia = new Date(ahora()).toISOString().slice(0, 10)
    const c = lecturasHoy.get(psid)
    if (!c || c.dia !== dia) { lecturasHoy.set(psid, { dia, n: 1 }); return true }
    if (c.n >= maxLecturasDia) return false
    c.n++
    return true
  }

  // El historial como lo leería una persona: quién dijo qué.
  function transcripcion(historial) {
    return historial.map(m => {
      const t = String(m.content ?? '')
      if (m.role === 'user') return t.startsWith('[Comentó') ? `CLIENTE (comentario en una publicación): ${t.replace(/^\[[^\]]*\]\s*/, '')}` : `CLIENTE: ${t}`
      if (t.startsWith('[Asesor]')) return `ASESOR: ${t.replace(/^\[Asesor\]\s*/, '')}`
      return `TIENDA (mensaje automático): ${t}`
    }).join('\n').slice(-6000)
  }

  async function extraer(historial) {
    const lista = categorias()
    const r = await openai.chat.completions.create({
      model: modelo,
      temperature: 0,
      max_tokens: 400,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'datos_cliente',
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['nombre', 'telefono', 'ciudad', 'presupuesto', 'espacio', 'categorias', 'productos', 'preferencias', 'interes'],
            properties: {
              nombre: { type: ['string', 'null'] },
              telefono: { type: ['string', 'null'] },
              ciudad: { type: ['string', 'null'] },
              presupuesto: { type: ['number', 'null'] },
              espacio: { type: ['string', 'null'] },
              categorias: { type: 'array', items: { type: 'string', enum: lista.length ? lista : ['ninguna'] } },
              productos: { type: 'array', items: { type: 'string' } },
              preferencias: { type: 'array', items: { type: 'string' } },
              interes: { type: ['string', 'null'] },
            },
          },
        },
      },
      messages: [
        {
          role: 'system',
          content: [
            `Lees una conversación de Instagram entre un CLIENTE y una tienda de muebles (${negocio?.nombreEmpresa ?? 'la tienda'}). No respondes al cliente: solo sacas los datos del CLIENTE para su ficha.`,
            'Reglas:',
            '- Solo lo que el CLIENTE dijo de sí mismo o confirmó. Nunca datos de la tienda ni del asesor (sus teléfonos, direcciones o nombres).',
            '- nombre: solo si el cliente dice cómo se llama o contesta cuando se lo preguntan. Si no, null.',
            '- telefono: el celular que el cliente escribió para que lo contacten, tal cual. Si no, null.',
            '- ciudad: la ciudad donde está o adonde sería la entrega, si la dice. Si no, null.',
            '- presupuesto: en pesos colombianos, como número ("3 millones" = 3000000). Si no lo dice, null.',
            '- espacio: para dónde es (sala, habitación principal, apartamento pequeño…). Si no, null.',
            '- categorias: de la lista, las que el cliente busca o preguntó. Vacío si no se sabe.',
            '- productos: nombres de productos concretos que el cliente mencionó o pidió (como los escribió).',
            '- preferencias: gustos concretos (colores, materiales, medidas, "tiene mascotas"), máximo 5.',
            '- interes: una frase corta de lo que busca, en tercera persona ("Busca un comedor de 6 puestos para Armenia, hasta 3 millones"). null si no se sabe.',
            '- Si algo no está claro, null o vacío. No adivines.',
          ].join('\n'),
        },
        { role: 'user', content: transcripcion(historial) },
      ],
    })
    return JSON.parse(r.choices?.[0]?.message?.content ?? '{}')
  }

  // Lo que dijo el cliente (para comprobar que el dato salió de él).
  const textoDelCliente = (historial) => historial.filter(m => m.role === 'user').map(m => String(m.content ?? '')).join('\n')

  function validar(datos, historial) {
    const delCliente = textoDelCliente(historial)
    const clienteNorm = normalizar(delCliente)
    const clienteDigitos = soloDigitos(delCliente)
    const aparece = (s) => s && clienteNorm.includes(normalizar(s).trim())
    const cambios = {}

    const tel = contacto.normalizarTelefono(datos.telefono)
    if (tel && clienteDigitos.includes(tel.replace(/^\+57/, '').replace(/^\+/, ''))) cambios.telefono_contacto = tel

    const nombre = contacto.limpiarNombre?.(datos.nombre) ?? (contacto.nombreValido(datos.nombre) ? String(datos.nombre).trim() : null)
    // Que no sea la tienda ni un mueble ("Sofá" no es un nombre aunque lo haya escrito).
    const noSonNombres = new Set([negocio?.nombreEmpresa, ...Object.keys(negocio?.CATEGORIAS ?? {}), ...Object.values(negocio?.CATEGORIAS ?? {})]
      .filter(Boolean).flatMap(x => normalizar(x).split(/[^a-z]+/)).filter(w => w.length >= 3))
    const esMueble = (n) => normalizar(n).split(/\s+/).some(w => noSonNombres.has(w) || noSonNombres.has(w.replace(/e?s$/, '')) || noSonNombres.has(`${w}s`))
    if (nombre && aparece(nombre) && !esMueble(nombre)) cambios.nombre = nombre

    const ciudad = String(datos.ciudad ?? '').trim()
    if (ciudad && ciudad.length <= 60 && aparece(ciudad)) cambios.ciudad = ciudad

    // El presupuesto se guarda solo si el cliente escribió esa cifra (±5 %) y habló de lo que
    // puede gastar: el precio que le dio el asesor no es su presupuesto.
    const presupuesto = Number(datos.presupuesto)
    const loDijo = HABLA_DE_PRESUPUESTO.test(clienteNorm) &&
      cifrasDeDinero(delCliente).some(n => Math.abs(n - presupuesto) <= presupuesto * 0.05)
    if (presupuesto >= 50000 && presupuesto <= 200000000 && loDijo) cambios.presupuesto = Math.round(presupuesto)

    // Espacio y preferencias: al menos una palabra suya tiene que estar en lo que escribió.
    const escribio = (s) => palabras(s).some(w => clienteNorm.includes(w))
    const espacio = String(datos.espacio ?? '').trim()
    if (espacio && espacio.length <= 80 && escribio(espacio)) cambios.espacio = espacio

    const validas = new Set(categorias())
    const cats = [...new Set((datos.categorias ?? []).filter(c => validas.has(c)))]
    if (cats.length) cambios.categorias_interes = cats

    const productos = [...new Set((datos.productos ?? []).map(p => buscarProducto(p)?.nombre).filter(Boolean))]
    if (productos.length) cambios.productos_interes = productos

    const prefs = (datos.preferencias ?? []).map(p => String(p).trim()).filter(p => p && p.length <= 60 && escribio(p)).slice(0, 5)
    if (prefs.length) cambios.preferencias = prefs

    const interes = String(datos.interes ?? '').trim()
    if (interes && interes.length <= 300) cambios.interes = interes

    return cambios
  }

  async function leer(psid) {
    if (!puedeLeer(psid)) return null
    const historial = await db.getHistorial(psid, MENSAJES)
    if (!historial.some(m => m.role === 'user')) return null
    const datos = await extraer(historial)
    const cambios = validar(datos, historial)
    if (!Object.keys(cambios).length) return {}
    await actualizarPerfil(psid, cambios)
    evento(psid, 'lector_chat', Object.keys(cambios).join(','))
    log.log?.(`[lector] ${psid}: ${Object.keys(cambios).join(', ')}`)
    await sincronizar(psid)
    return cambios
  }

  return { programar, leer, validar, transcripcion, _pendientes: pendientes }
}

module.exports = { crearLectorChat, ESPERA_MS }
