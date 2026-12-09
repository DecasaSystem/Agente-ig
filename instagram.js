'use strict'
require('dotenv').config()
const axios = require('axios')
const { alertar, conReintentos } = require('./alertas')

const BASE  = 'https://graph.instagram.com/v22.0'
// El token renovado (ver renovarToken e index.js → mantenerToken) manda sobre la variable.
let tokenRenovado = null
const TOKEN = () => tokenRenovado || process.env.INSTAGRAM_PAGE_ACCESS_TOKEN
function usarToken(token) { tokenRenovado = token || null }

// Enviar texto al usuario (dividir si supera 1000 chars)
async function sendTextMessage(psid, texto) {
  const chunks = splitMessage(texto, 980)
  let ok = true
  for (const chunk of chunks) {
    if (!(await _send(psid, { text: chunk }))) ok = false
  }
  return ok
}

// Enviar imagen via URL pública (Cloudinary)
async function sendImageMessage(psid, imageUrl) {
  return _send(psid, {
    attachment: {
      type: 'image',
      payload: { url: imageUrl, is_reusable: true },
    },
  })
}

// Mostrar indicador "escribiendo..."
async function sendTypingOn(psid) {
  try {
    await axios.post(`${BASE}/me/messages`, {
      recipient:     { id: psid },
      sender_action: 'typing_on',
    }, { params: { access_token: TOKEN() } })
  } catch {}
}

// Obtener nombre y username del usuario
async function getUserInfo(psid) {
  try {
    const { data } = await axios.get(`${BASE}/${psid}`, {
      params: {
        fields:       'name,username',
        access_token: TOKEN(),
      },
    })
    return { nombre: data.name ?? null, username: data.username ?? null }
  } catch (e) {
    console.error('[IG] getUserInfo error:', e.response?.data ?? e.message)
    return { nombre: null, username: null }
  }
}

// Descargar media de Meta INMEDIATAMENTE (las URLs expiran en ~1h)
async function downloadMediaToBuffer(mediaUrl) {
  const response = await axios.get(mediaUrl, {
    responseType: 'arraybuffer',
    headers: { Authorization: `Bearer ${TOKEN()}` },
    timeout: 15000,
  })
  return {
    buffer:      Buffer.from(response.data),
    contentType: response.headers['content-type'] ?? 'image/jpeg',
  }
}

// ── Interno ───────────────────────────────────────────────────────────────────

async function _send(psid, message) {
  const enviar = () => axios.post(`${BASE}/me/messages`,
    { recipient: { id: psid }, message },
    { params: { access_token: TOKEN() }, timeout: 10000 }
  )

  try {
    const res = await conReintentos(enviar, {
      intentos: 3,
      baseMs:   1500,
      contexto: `IG _send psid=${psid}`,
      // Reintentar solo lo transitorio: rate limit (613), 5xx, o red caída. No tiene
      // sentido reintentar un token expirado o falta de permisos.
      esReintentable: e => {
        const code   = e.response?.data?.error?.code
        const status = e.response?.status
        return code === 613 || (status >= 500 && status < 600) || !e.response
      },
    })
    // El id del mensaje enviado (para saber a qué foto responde el cliente después). Quien
    // solo necesita saber si salió lo usa como booleano: un string no vacío es verdadero.
    return res?.data?.message_id || true
  } catch (e) {
    const err = e.response?.data?.error
    console.error('[IG] sendMessage error:', err ?? e.message)
    // 190 = token expirado / inválido: el bot queda mudo indefinidamente hasta que se
    // renueve el token de larga duración (~60 días). Hay que enterarse ya, no descubrirlo
    // por clientes sin respuesta.
    if (err?.code === 190) {
      alertar('Token de Instagram inválido/expirado (code 190)', err.message ?? 'sin detalle')
    }
    // No relanzar: un fallo de envío no debe tumbar el manejo del mensaje. Se devuelve
    // false para que el caller pueda caer a texto plano.
    return false
  }
}

// Texto con botones de respuesta rápida. opciones = [{ title, payload }] (máx 13,
// title máx 20 chars). Devuelve true/false para permitir degradación a texto plano.
async function sendQuickReplies(psid, texto, opciones) {
  const quick_replies = (opciones ?? []).slice(0, 13).map(o => ({
    content_type: 'text',
    title:        String(o.title).substring(0, 20),
    payload:      String(o.payload).substring(0, 1000),
  }))
  if (!quick_replies.length) return sendTextMessage(psid, texto)
  // Degradación elegante real: si el envío con botones falla (payload rechazado, versión
  // de API, permisos), se manda el mismo texto sin botones. Antes se devolvía false y el
  // cliente se quedaba sin saludo — el comentario prometía el fallback, pero solo aplicaba
  // cuando no había opciones que mandar.
  if (await _send(psid, { text: String(texto).substring(0, 980), quick_replies })) return true
  console.warn('[IG] quick replies rechazadas, se envía como texto plano')
  return sendTextMessage(psid, texto)
}

// Carrusel de tarjetas (generic template). elementos = [{ title, subtitle, image_url,
// buttons: [{type:'postback',title,payload} | {type:'web_url',title,url}] }] (máx 10).
async function sendCarousel(psid, elementos) {
  const elements = (elementos ?? []).slice(0, 10).map(el => {
    const card = { title: String(el.title).substring(0, 80) }
    if (el.subtitle)  card.subtitle  = String(el.subtitle).substring(0, 80)
    if (el.image_url) card.image_url = el.image_url
    if (el.buttons?.length) {
      card.buttons = el.buttons.slice(0, 3).map(b =>
        b.type === 'web_url'
          ? { type: 'web_url',  url: b.url, title: String(b.title).substring(0, 20) }
          : { type: 'postback', title: String(b.title).substring(0, 20), payload: String(b.payload).substring(0, 1000) }
      )
    }
    return card
  })
  if (!elements.length) return false
  return _send(psid, {
    attachment: { type: 'template', payload: { template_type: 'generic', elements } },
  })
}

// Respuesta PRIVADA a un comentario: abre un DM en respuesta al comentario. Requiere
// el permiso instagram_manage_comments y la suscripción al campo 'comments' del webhook.
// Nota de Meta: solo una respuesta privada por comentario, y dentro de los 7 días.
async function sendPrivateReplyToComment(commentId, texto) {
  const enviar = () => axios.post(`${BASE}/me/messages`,
    { recipient: { comment_id: commentId }, message: { text: String(texto).substring(0, 980) } },
    { params: { access_token: TOKEN() }, timeout: 10000 }
  )
  try {
    await enviar()
    return true
  } catch (e) {
    console.error('[IG] private reply error:', e.response?.data?.error ?? e.message)
    return false
  }
}

// Respuesta PÚBLICA a un comentario: queda colgando del comentario original, a la vista
// de todo el que entre a la publicación. Distinta de sendPrivateReplyToComment, que abre
// un DM. Se usan las dos a la vez: el DM resuelve la consulta y la respuesta pública
// deja constancia de que la marca contesta.
async function replyToComment(commentId, texto) {
  try {
    await axios.post(`${BASE}/${commentId}/replies`,
      null,
      { params: { message: String(texto).substring(0, 2000), access_token: TOKEN() }, timeout: 10000 }
    )
    return true
  } catch (e) {
    console.error('[IG] reply to comment error:', e.response?.data?.error ?? e.message)
    return false
  }
}

// ── Envíos a comentarios con el resultado completo (modo solo comentarios) ────────
// Las de arriba devuelven true/false. La bandeja de comentarios necesita saber POR QUÉ
// falló: un fallo pasajero (red, límite de Meta, error interno) se reintenta; uno
// definitivo (el usuario no recibe mensajes, el comentario ya no existe, ya se le respondió
// en privado) no, y entonces la respuesta pública cambia a "escríbenos al interno".
// Códigos: https://developers.facebook.com/docs/graph-api/guides/error-handling
const CODIGOS_PASAJEROS = new Set([1, 2, 4, 17, 32, 341, 368, 613])

function resultadoDeError(e) {
  const err = e?.response?.data?.error ?? {}
  const codigo = err.code ?? null
  const status = e?.response?.status ?? null
  const sinRespuesta = !e?.response // timeout o red
  // 190 = token vencido o sin permiso: no es de este comentario, es de la cuenta. Se
  // reintenta (puede arreglarse renovando el token) y la alerta la da quien llama.
  const reintentable = sinRespuesta || status >= 500 || codigo === 190 || CODIGOS_PASAJEROS.has(codigo)
  return {
    ok: false, reintentable, codigo, subcodigo: err.error_subcode ?? null, status,
    mensaje: String(err.message ?? e?.message ?? 'error').slice(0, 200),
  }
}

async function enviarRespuestaPrivada(commentId, texto) {
  try {
    const { data } = await axios.post(`${BASE}/me/messages`,
      { recipient: { comment_id: commentId }, message: { text: String(texto).substring(0, 980) } },
      { params: { access_token: TOKEN() }, timeout: 15000 }
    )
    // recipient_id es el id con el que esa persona escribe por DM (el de los mensajes). Es
    // el que manda para guardar el historial: si el del comentario fuera otro, la tarjeta
    // de Redes perdería de qué comentario venía.
    return { ok: true, destinatarioId: data?.recipient_id ? String(data.recipient_id) : null }
  } catch (e) {
    return resultadoDeError(e)
  }
}

async function enviarRespuestaPublica(commentId, texto) {
  try {
    await axios.post(`${BASE}/${commentId}/replies`, null,
      { params: { message: String(texto).substring(0, 2000), access_token: TOKEN() }, timeout: 15000 }
    )
    return { ok: true }
  } catch (e) {
    return resultadoDeError(e)
  }
}

function splitMessage(texto, maxLen) {
  if (texto.length <= maxLen) return [texto]
  const chunks = []
  let i = 0
  while (i < texto.length) {
    let end = i + maxLen
    if (end < texto.length) {
      const corte = texto.lastIndexOf('\n', end)
      if (corte > i) end = corte + 1
    }
    chunks.push(texto.slice(i, end).trim())
    i = end
  }
  return chunks.filter(Boolean)
}

// Cuándo caduca el token de acceso, en milisegundos (o null si no se puede saber). Los
// tokens de larga duración de Meta duran ~60 días: si caduca, el agente se queda mudo y
// hoy solo nos enteramos cuando un envío falla con código 190, es decir, cuando ya hay
// clientes sin respuesta. Esto permite avisar días antes (ver core/vigilancia.js).
async function expiracionToken() {
  try {
    const { data } = await axios.get(`${BASE}/debug_token`, {
      params: { input_token: TOKEN(), access_token: TOKEN() },
      timeout: 10000,
    })
    const expira = data?.data?.expires_at
    // 0 significa "no caduca" (tokens de sistema): no hay nada que avisar.
    return expira ? expira * 1000 : null
  } catch (e) {
    console.warn('[IG] no se pudo comprobar la caducidad del token:', e.response?.data?.error?.message ?? e.message)
    return null
  }
}

// Renueva el token de larga duración por otros 60 días (Instagram API con inicio de sesión
// de Instagram: graph.instagram.com/refresh_access_token). Meta solo lo permite con un
// token de más de 24 h que no haya caducado. Devuelve { token, expira } (ms) o lanza.
async function renovarToken() {
  const { data } = await axios.get('https://graph.instagram.com/refresh_access_token', {
    params: { grant_type: 'ig_refresh_token', access_token: TOKEN() },
    timeout: 15000,
  })
  if (!data?.access_token) throw new Error('Meta no devolvió un token')
  return { token: data.access_token, expira: data.expires_in ? Date.now() + data.expires_in * 1000 : null }
}

// Obtener caption/detalles de un post o historia por su media ID
async function getMediaDetails(mediaId) {
  try {
    const { data } = await axios.get(`${BASE}/${mediaId}`, {
      params: {
        fields:       'caption,media_type,media_url,thumbnail_url,permalink',
        access_token: TOKEN(),
      },
    })
    return data
  } catch (e) {
    console.error('[IG] getMediaDetails error:', e.response?.data?.error?.message ?? e.message)
    return null
  }
}

// Primera foto de un carrusel: en un CAROUSEL_ALBUM la publicación no siempre trae
// media_url propia, la traen sus elementos. Devuelve la URL o null.
async function getPrimeraImagenCarrusel(mediaId) {
  try {
    const { data } = await axios.get(`${BASE}/${mediaId}/children`, {
      params: { fields: 'media_type,media_url,thumbnail_url', access_token: TOKEN() },
      timeout: 10000,
    })
    const hijo = (data?.data ?? [])[0]
    if (!hijo) return null
    return hijo.media_type === 'VIDEO' ? (hijo.thumbnail_url ?? null) : (hijo.media_url ?? hijo.thumbnail_url ?? null)
  } catch (e) {
    console.warn('[IG] no se pudo leer el carrusel:', e.response?.data?.error?.message ?? e.message)
    return null
  }
}

// Descarga una imagen de la CDN de Instagram (media_url / thumbnail_url, que ya vienen
// firmadas). Sin el token en la cabecera: no hace falta y no debe viajar a otro host.
async function descargarImagenPublica(url) {
  const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 15000, maxContentLength: 8 * 1024 * 1024 })
  return { buffer: Buffer.from(r.data), contentType: r.headers['content-type'] ?? 'image/jpeg' }
}

// Nuestras historias publicadas ahora (solo duran 24 h). Las archiva index.js
// (archivarHistorias) para poder responder cuando un cliente contesta una ya vencida.
// Lanza si la API falla: quien llama decide si avisar.
async function getHistoriasActivas() {
  const { data } = await axios.get(`${BASE}/me/stories`, {
    params: {
      fields:       'id,media_type,media_url,thumbnail_url,caption,timestamp',
      access_token: TOKEN(),
    },
  })
  return data?.data ?? []
}

module.exports = {
  sendTextMessage, sendImageMessage, sendTypingOn, getUserInfo,
  downloadMediaToBuffer, getMediaDetails, getPrimeraImagenCarrusel, descargarImagenPublica, getHistoriasActivas, expiracionToken,
  renovarToken, usarToken,
  sendQuickReplies, sendCarousel, sendPrivateReplyToComment, replyToComment,
  enviarRespuestaPrivada, enviarRespuestaPublica, resultadoDeError,
}
