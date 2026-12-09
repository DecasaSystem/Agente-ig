'use strict'
require('dotenv').config()

// Módulo aparte (y no dentro de index.js) para que instagram.js pueda alertar sin
// crear una dependencia circular: index.js ya requiere instagram.js.

// Evita inundar Telegram cuando algo falla en bucle: la misma alerta, como mucho una
// vez cada 10 minutos.
const ultimaAlerta = new Map()
const SILENCIO_MS = 10 * 60 * 1000

function alertar(titulo, detalle) {
  console.error(`[ALERTA] ${titulo}:`, detalle)

  const ahora = Date.now()
  if (ahora - (ultimaAlerta.get(titulo) ?? 0) < SILENCIO_MS) return
  ultimaAlerta.set(titulo, ahora)

  const token  = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) return // sin credenciales, queda solo en los logs

  let etiqueta = 'agente Instagram'
  try { const n = require('./negocio'); etiqueta = `${n.nombreAsesora} Instagram` } catch { /* sin config aún */ }
  const texto = `🚨 <b>${titulo} — ${etiqueta}</b>\n<code>${String(detalle).substring(0, 400)}</code>`
  fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ chat_id: chatId, text: texto, parse_mode: 'HTML' }),
  }).catch(() => {})
}

// Aviso que no es un problema (el resumen de los lunes, "ya volvió a responder"): sin la
// sirena ni el formato de código de las alertas, y sin el silencio de 10 minutos.
function informar(titulo, texto) {
  console.log(`[INFO] ${titulo}:`, texto)
  const token  = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) return

  let etiqueta = 'agente Instagram'
  try { const n = require('./negocio'); etiqueta = `${n.nombreAsesora} Instagram` } catch { /* sin config aún */ }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ chat_id: chatId, text: `📊 <b>${esc(titulo)} — ${esc(etiqueta)}</b>\n${esc(String(texto).substring(0, 1500))}`, parse_mode: 'HTML' }),
  }).catch(() => {})
}

// Espera con backoff exponencial y jitter. Reintenta solo si `esReintentable` lo dice.
async function conReintentos(fn, { intentos = 3, baseMs = 1000, esReintentable = () => true, contexto = '' } = {}) {
  let ultimoError
  for (let i = 0; i < intentos; i++) {
    try {
      return await fn()
    } catch (e) {
      ultimoError = e
      if (i === intentos - 1 || !esReintentable(e)) throw e
      const espera = baseMs * (2 ** i) + Math.floor(Math.random() * 300)
      console.warn(`[retry] ${contexto} intento ${i + 1}/${intentos} falló (${e.message}); reintentando en ${espera}ms`)
      await new Promise(r => setTimeout(r, espera))
    }
  }
  throw ultimoError
}

module.exports = { alertar, informar, conReintentos }
