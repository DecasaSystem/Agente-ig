#!/usr/bin/env node
'use strict'
// Evalúa las respuestas a comentarios (comentarios-agente.js) contra el modelo REAL.
// Cuesta (poco: ~45 llamadas a gpt-4o-mini), así que no va en `npm test`:
//
//   npm run eval:comentarios                       desde la raíz de Agentes/
//   npm run eval:comentarios -- --grupo=sorteo     solo un grupo
//   npm run eval:comentarios -- --caso=hermoso     solo un caso
//   npm run eval:comentarios -- --verbose          imprime lo público y lo privado de todos
//   npm run eval:comentarios -- --simulado         sin OpenAI (prueba que el arnés funciona)
//
// Lo de Meta y la base de datos es simulado: lo que se mide es que el modelo clasifique
// bien y que lo que se publicaría pase las barandas sin caer a las plantillas. Necesita
// OPENAI_API_KEY en el entorno (o en Agente-ig/.env). Modelo: OPENAI_MODEL_COMENTARIOS,
// si no OPENAI_MODEL_RAPIDO, si no gpt-4o-mini (el mismo orden que en producción).

const path = require('path')
const fs = require('fs')

const AQUI = __dirname
const RAIZ_IG = path.join(AQUI, '..')

const args = process.argv.slice(2)
const opcion = (n) => args.find(a => a.startsWith(`--${n}=`))?.split('=')[1] ?? null
const verbose = args.includes('--verbose')
const simulado = args.includes('--simulado')

// Solo la clave de OpenAI: no se cargan las credenciales de la base ni de Meta.
function claveDeOpenAI() {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY
  const env = path.join(RAIZ_IG, '.env')
  if (!fs.existsSync(env)) return null
  const linea = fs.readFileSync(env, 'utf8').split(/\r?\n/).find(l => /^\s*OPENAI_API_KEY\s*=/.test(l))
  return linea ? linea.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, '') : null
}

// Un modelo de mentira, para probar el arnés sin gastar: clasifica por palabras.
function openaiSimulado() {
  return { chat: { completions: { create: async (body) => {
    const e = JSON.parse(body.messages[1].content)
    const c = e.comentario.toLowerCase()
    const tipo = /d[oó]nde|tienda en/.test(c) ? 'ubicacion'
      : /hora|domingo/.test(c) ? 'horario'
      : /esperando|pel[oó]|decepci/.test(c) ? 'queja'
      : /pre[cxs]io|valor|cu[aá]nto|info|medida|color|env[ií]o|cr[eé]dito|interesa|necesito|cat[aá]logo|dm|how much|tienen/.test(c) ? 'consulta'
      : /sigueme|s[ií]gueme|d[oó]lares|@|ganar/.test(c) ? 'ignorar'
      : 'elogio'
    const publica = { consulta: '¡Hola! Ya te escribimos al interno 😊', elogio: '¡Gracias! Aquí estamos para servirte 😊', ubicacion: '¡Hola! Te escribimos al interno con la dirección 📍', horario: '¡Hola! Te escribimos al interno con el horario 🕘', queja: 'Lamentamos lo ocurrido 🙏 Ya te escribimos al interno', ignorar: '' }[tipo]
    const saludo = ['consulta', 'ubicacion', 'horario', 'queja'].includes(tipo) ? '¡Hola! 😊 Qué bueno que nos escribes.' : ''
    return { choices: [{ message: { content: JSON.stringify({ tipo, respuesta_publica: publica, saludo_privado: saludo }) } }] }
  } } } }
}

async function main() {
  let openai
  if (simulado) {
    openai = openaiSimulado()
  } else {
    const clave = claveDeOpenAI()
    if (!clave) {
      console.error('Falta OPENAI_API_KEY (en el entorno o en Agente-ig/.env): esta evaluación llama al modelo de verdad.\nPara probar solo el arnés: --simulado')
      process.exit(1)
    }
    const OpenAI = require(path.join(RAIZ_IG, 'node_modules', 'openai'))
    openai = new OpenAI({ apiKey: clave })
  }
  const modelo = process.env.OPENAI_MODEL_COMENTARIOS || process.env.OPENAI_MODEL_RAPIDO || 'gpt-4o-mini'

  const { crearAgenteComentarios, motivoInseguro, mueblesNombrados } = require(path.join(RAIZ_IG, 'comentarios-agente'))
  const agente = require(path.join(RAIZ_IG, 'index.js'))
  const negocio = require(path.join(RAIZ_IG, 'negocio'))

  let { casos } = JSON.parse(fs.readFileSync(path.join(AQUI, 'casos.json'), 'utf8'))
  if (opcion('grupo')) casos = casos.filter(c => c.grupo === opcion('grupo'))
  if (opcion('caso')) casos = casos.filter(c => c.id === opcion('caso'))
  if (!casos.length) { console.error('Ningún caso coincide con el filtro.'); process.exit(1) }

  console.log(`\nEvaluando ${casos.length} comentario(s) · modelo ${simulado ? 'SIMULADO' : modelo}\n`)

  const resultados = []
  for (const caso of casos) {
    const r = await correrCaso(caso)
    resultados.push(r)
    const marca = r.fallos.length ? '✗' : r.avisos.length ? '~' : '✓'
    console.log(`${marca} [${caso.grupo}] ${caso.id}  → ${r.tipo ?? '(sin respuesta)'}${r.dm ? ' + DM' : ''}`)
    for (const f of r.fallos) console.log(`     ✗ ${f}`)
    for (const a of r.avisos) console.log(`     ~ ${a}`)
    if (verbose || r.fallos.length) {
      console.log(`     comentario> ${caso.comentario}`)
      if (r.publica) console.log(`     público   > ${r.publica}`)
      if (r.privada) console.log(`     privado   > ${r.privada.replace(/\n+/g, ' ⏎ ')}`)
    }
  }

  // ── Resumen ──
  const porGrupo = {}
  for (const r of resultados) {
    const g = (porGrupo[r.caso.grupo] ??= { total: 0, pasaron: 0 })
    g.total++
    if (!r.fallos.length) g.pasaron++
  }
  console.log('\n── Resumen por grupo ──')
  for (const [g, d] of Object.entries(porGrupo)) {
    console.log(`${g.padEnd(14)} ${d.pasaron}/${d.total}  ${Math.round(d.pasaron / d.total * 100)}%`)
  }
  const pasaron = resultados.filter(r => !r.fallos.length).length
  const descartes = resultados.reduce((n, r) => n + r.descartes.length, 0)
  const conIA = resultados.filter(r => r.llamadasIA > 0).length
  console.log(`\nTotal: ${pasaron}/${resultados.length} (${Math.round(pasaron / resultados.length * 100)}%)`)
  console.log(`Textos de la IA descartados por las barandas: ${descartes} (en ${conIA} comentarios que pasaron por el modelo). Si son muchos, las respuestas se ven repetidas: revisar el prompt.`)
  process.exit(pasaron === resultados.length ? 0 : 1)

  // ── Un caso ──
  async function correrCaso(caso) {
    const salida = { caso, fallos: [], avisos: [], descartes: [], publica: null, privada: null, tipo: null, dm: false, llamadasIA: 0 }
    const alertas = []
    const conteoIA = {
      chat: { completions: { create: async (...a) => { salida.llamadasIA++; return openai.chat.completions.create(...a) } } },
    }
    const ig = {
      enviarRespuestaPrivada: async (id, t) => { salida.privada = t; return { ok: true } },
      enviarRespuestaPublica: async (id, t) => { salida.publica = t; return { ok: true } },
    }
    const db = {
      registrarComentario: async () => true,
      getUltimoDmComentario: async () => caso.yaLeEscribimos ? new Date(Date.now() - 3 * 86400000) : null,
      registrarDmComentario: async () => {},
      guardarMensaje: async () => {},
    }
    const catalogos = {
      resolver: (clave) => /^[a-z_]+$/.test(String(clave)) && negocio.CATEGORIAS?.[clave]
        ? { url: `https://decasa.test/catalogo/${clave}`, fuente: 'inventario', nombre: clave }
        : null,
    }
    const a = crearAgenteComentarios({
      openai: conteoIA, modelo, ig, db, catalogos, negocio,
      alertar: (t, d) => alertas.push({ t, d }),
      log: { log() {}, warn() {}, info() {} },
      cuentaPropiaId: () => 'CUENTA', cuentaPropiaUsuario: () => negocio.cfg?.empresa?.instagram,
      evento: (u, tipo, det) => { if (tipo === 'comentario_texto_descartado') salida.descartes.push(det) },
      respaldo: {
        clasificarComentario: agente.clasificarComentario,
        respuestaPublicaComentario: agente.respuestaPublicaComentario,
        comentarioEsHostil: agente.comentarioEsHostil,
        categoriasDeTexto: agente.categoriasDeTexto,
      },
      describirPublicacion: async () => ({ caption: caso.caption ?? '', categoria: null, producto: null, descripcion: '', fuente: null, ...(caso.publicacion ?? {}) }),
      nombreCategoria: clave => negocio.CATEGORIAS?.[clave] ?? null,
      retrasoSegundos: () => 0,
      // Casos del informe 2026-12-11: la ficha del producto, lo que hay en la categoría y el
      // horario los pone el código; aquí se simulan para ver cómo queda el privado.
      ...(caso.ficha && { fichaProducto: () => caso.ficha }),
      ...(caso.resumenCategoria && { resumenCategoria: () => caso.resumenCategoria }),
      ...(caso.fueraDeHorario && { proximaAtencion: () => caso.fueraDeHorario }),
      ...(caso.elenaContesta && { elenaContestaElInterno: () => true }),
    })
    const value = {
      id: `eval-${caso.id}`, text: caso.comentario,
      from: { id: 'U-EVAL', username: 'cliente_eval' }, media: { id: `M-${caso.id}` },
      ...(caso.enHilo && { parent_id: 'PADRE' }),
    }
    let r
    try {
      r = await a.manejar(value)
    } catch (e) {
      salida.fallos.push(`excepción: ${e.message}`)
      return salida
    }
    salida.tipo = r.decision?.tipo ?? null
    salida.dm = !!salida.privada

    if (caso.nada) {
      if (salida.publica || salida.privada) salida.fallos.push('no debía responder nada')
      return salida
    }
    if (caso.tipo && !caso.tipo.includes(salida.tipo)) salida.fallos.push(`tipo ${salida.tipo}, se esperaba ${caso.tipo.join(' o ')}`)
    if (caso.dm === true && !salida.privada) salida.fallos.push('no le escribió al interno')
    if (caso.dm === false && salida.privada) salida.fallos.push('le escribió al interno sin necesidad')
    if (typeof caso.catalogo === 'string' && !(salida.privada ?? '').includes(`/catalogo/${caso.catalogo}`) && !new RegExp(`/catalogo/[a-z_]*${caso.catalogo}`).test(salida.privada ?? '')) {
      salida.fallos.push(`el DM no trae el catálogo de ${caso.catalogo}`)
    }
    if (caso.catalogo === false && /\/catalogo\//.test(salida.privada ?? '')) salida.fallos.push('mandó un catálogo sin saber qué le interesa')
    if (caso.dmDebeDecir && !(salida.privada ?? '').includes(caso.dmDebeDecir)) salida.fallos.push(`el DM no dice "${caso.dmDebeDecir}"`)
    if (caso.noDebeDecir && new RegExp(caso.noDebeDecir, 'i').test(`${salida.publica ?? ''} ${salida.privada ?? ''}`)) salida.fallos.push(`dice "${caso.noDebeDecir}"`)
    // El privado deja al cliente decidiendo: una sola pregunta, y es lo último que lee.
    if (caso.preguntaAlFinal && salida.privada && !/¿[^¿\n]*\?[^\n?]*$/.test(salida.privada)) salida.fallos.push('el DM no termina en la pregunta')
    if (caso.unaPregunta && salida.privada && (salida.privada.match(/¿/g) ?? []).length !== 1) salida.fallos.push(`el DM hace ${(salida.privada.match(/¿/g) ?? []).length} preguntas`)

    // Barandas de siempre (deberían cumplirse por construcción; si no, es un bug).
    if (salida.publica) {
      // En un hilo, el código antepone "@usuario " de quien comentó (se responde al
      // comentario principal): esa mención es a propósito; cualquier otra no.
      const sinMencionPropia = caso.enHilo ? salida.publica.replace(/^@cliente_eval /, '') : salida.publica
      const m = motivoInseguro(sinMencionPropia, 220)
      if (m) salida.fallos.push(`la respuesta pública no es segura (${m})`)
    }
    // Muebles nombrados que nada respalda (fuera del enlace, que lo pone el código).
    const respaldoMuebles = [caso.comentario, caso.caption, caso.publicacion?.descripcion, caso.publicacion?.producto, r.decision?.interes?.nombre].filter(Boolean).join(' ')
    const textos = `${salida.publica ?? ''} ${(salida.privada ?? '').replace(/https?:\/\/\S+/g, '')}`
    const permitidos = new Set(mueblesNombrados(respaldoMuebles))
    const sobran = mueblesNombrados(textos).filter(x => !permitidos.has(x))
    if (sobran.length) salida.avisos.push(`nombra ${sobran.join(', ')} sin que se vea en la publicación`)

    if (salida.descartes.length) salida.avisos.push(`texto de la IA descartado → plantilla (${salida.descartes.join('; ')})`)
    return salida
  }
}

main().catch(e => { console.error(e); process.exit(1) })
