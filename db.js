'use strict'
require('dotenv').config()
const mysql = require('mysql2/promise')
const negocio = require('./negocio')
const { leerCatalogos } = require('./catalogos')

const pool = mysql.createPool({
  host:               process.env.DB_HOST,
  user:               process.env.DB_USER     || process.env.DB_USERNAME,
  password:           process.env.DB_PASSWORD,
  database:           process.env.DB_NAME     || process.env.DB_DATABASE,
  port:               parseInt(process.env.DB_PORT ?? '3306'),
  ssl:                { rejectUnauthorized: false },
  waitForConnections: true,
  connectionLimit:    5,
})

// Prefijo para no colisionar con teléfonos de Agentews
const igTel = psid => `ig_${psid}`

// Cambios de esquema NUEVOS. Cada uno se aplica una sola vez y queda registrado con su fecha
// (ver core/migraciones.js). Lo que ya existía abajo se queda como está: es idempotente.
const MIGRACIONES = [
  // Gasto en el modelo por cliente y día, para el tope de gasto (igual que wa_gasto_diario
  // del agente de WhatsApp). Los ids llevan "ig-" porque la tabla de migraciones es la
  // misma para los dos agentes (comparten base de datos).
  {
    id: 'ig-2026-10-08-gasto-diario',
    descripcion: 'tabla ig_gasto_diario para el tope de gasto por cliente',
    sql: `CREATE TABLE IF NOT EXISTS ig_gasto_diario (
      telefono       VARCHAR(50) NOT NULL,
      dia            DATE NOT NULL,
      usd            DECIMAL(10,5) DEFAULT 0,
      tokens_entrada BIGINT DEFAULT 0,
      tokens_salida  BIGINT DEFAULT 0,
      turnos         INT DEFAULT 0,
      PRIMARY KEY (telefono, dia)
    )`,
  },
  // Copia de nuestras historias mientras están publicadas. Instagram solo deja ver una
  // historia 24 h: un cliente que responde a una ya vencida (caso real del 2026-10-29)
  // dejaba a Elena sin saber qué producto mostraba. Se guarda una imagen reducida (~50 KB)
  // y el texto; se borran a los 30 días (purgarHistorias).
  {
    id: 'ig-2026-10-29-historias',
    descripcion: 'tabla ig_historias: copia de las historias propias para responder cuando ya vencieron',
    sql: `CREATE TABLE IF NOT EXISTS ig_historias (
      story_id     VARCHAR(40) PRIMARY KEY,
      media_type   VARCHAR(20),
      caption      TEXT,
      imagen       MEDIUMBLOB,
      mime         VARCHAR(40),
      publicada_en DATETIME NULL,
      guardada_en  DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_publicada (publicada_en)
    )`,
  },
  // Lo que le mandamos a cada cliente (foto, carrusel o texto), por el mid de Instagram.
  // Cuando el cliente desliza y "responde" a una de esas fotos, el webhook solo trae el
  // mid (reply_to.mid): sin esto Elena no sabía de qué comedor le hablaban (caso real del
  // 2026-10-29, "Nos gustó este comedor y..." respondiendo a una foto del asesor). Guarda
  // lo de la IA (con el producto) y lo del asesor (por los ecos). Se borra a los 30 días.
  {
    id: 'ig-2026-10-29-mensajes-enviados',
    descripcion: 'tabla ig_mensajes_enviados: qué foto o texto era cada mensaje nuestro, para entender las respuestas',
    sql: `CREATE TABLE IF NOT EXISTS ig_mensajes_enviados (
      mid         VARCHAR(255) PRIMARY KEY,
      psid        VARCHAR(64) NOT NULL,
      producto    VARCHAR(600) NULL,
      imagen_url  TEXT NULL,
      texto       VARCHAR(600) NULL,
      creado      DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_creado (creado)
    )`,
  },
  // El token de Instagram renovado (caduca a los 60 días y el agente se queda mudo). Render
  // no deja cambiar la variable desde el propio servicio, así que el renovado vive aquí.
  // `origen` es el hash del token de la variable con que se empezó: si alguien pone uno
  // nuevo en Render, manda ese y no el guardado.
  {
    id: 'ig-2026-10-29-token',
    descripcion: 'tabla ig_token: el token de Instagram renovado automáticamente',
    sql: `CREATE TABLE IF NOT EXISTS ig_token (
      id         TINYINT PRIMARY KEY,
      token      TEXT NOT NULL,
      origen     CHAR(64) NOT NULL,
      expira     DATETIME NULL,
      renovado   DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
  },
  // A quién ya le escribimos por privado a raíz de un comentario (modo "solo comentarios",
  // 2026-12-09). Si la misma persona comenta en otra publicación al poco tiempo, no se le da
  // la bienvenida otra vez como si fuera nueva. usuario_id = el id de Instagram del que
  // comentó (el mismo con que llega después al DM).
  {
    id: 'ig-2026-12-09-comentarios-dm',
    descripcion: 'tabla ig_comentarios_dm: a quién se le escribió al interno por un comentario',
    sql: `CREATE TABLE IF NOT EXISTS ig_comentarios_dm (
      usuario_id VARCHAR(64) PRIMARY KEY,
      ultimo     DATETIME NOT NULL,
      veces      INT DEFAULT 1
    )`,
  },
  // Bandeja de comentarios: cada comentario con su estado y lo que ya se envió, para no
  // perder ninguno si el proceso se reinicia y para reintentar lo que falle (ver
  // encolarComentario). Reemplaza a ig_comentarios_respondidos en el modo solo comentarios.
  {
    id: 'ig-2026-12-10-comentarios-cola',
    descripcion: 'tabla ig_comentarios_cola: bandeja durable de comentarios con reintentos y límites',
    sql: `CREATE TABLE IF NOT EXISTS ig_comentarios_cola (
      comment_id  VARCHAR(180) PRIMARY KEY,
      usuario_id  VARCHAR(64) NULL,
      media_id    VARCHAR(64) NULL,
      datos       TEXT NOT NULL,
      progreso    TEXT NULL,
      estado      VARCHAR(12) NOT NULL DEFAULT 'pendiente',
      motivo      VARCHAR(200) NULL,
      intentos    INT NOT NULL DEFAULT 0,
      dm_enviado  TINYINT NOT NULL DEFAULT 0,
      proximo     DATETIME NOT NULL,
      creado      DATETIME DEFAULT CURRENT_TIMESTAMP,
      actualizado DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_estado (estado, proximo),
      INDEX idx_usuario (usuario_id, creado),
      INDEX idx_media (media_id, usuario_id)
    )`,
  },
]

async function runMigrations() {
  try {
    // clientes_wa y estado_usuario son tablas compartidas con el agente de WhatsApp.
    // NO están en las migraciones de Laravel (decasa-api), así que el agente IG debe
    // poder crearlas por sí mismo: no puede depender de que el agente WA arranque primero.
    // telefono VARCHAR(50): los PSID de Instagram (ig_<17-18 dígitos>) no caben en VARCHAR(20).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clientes_wa (
        id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        telefono         VARCHAR(50) UNIQUE NOT NULL,
        nombre           VARCHAR(100),
        created_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_interaction DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `)
    // Si la tabla ya existía (creada por el agente WA con VARCHAR(20)), ampliarla.
    try {
      await pool.query(`ALTER TABLE clientes_wa MODIFY telefono VARCHAR(50) NOT NULL`)
    } catch (e) { /* ya es VARCHAR(50) o sin permisos — ignorar */ }

    // Esquema COMPLETO idéntico al del agente WhatsApp: así, arranque quien arranque
    // primero, el CREATE IF NOT EXISTS del otro es un no-op y nunca faltan columnas.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS estado_usuario (
        usuario_id                     BIGINT UNSIGNED PRIMARY KEY,
        categoria_actual               VARCHAR(50),
        producto_pendiente             JSON,
        carrito                        JSON,
        transferido                    BOOLEAN DEFAULT FALSE,
        greeting_sent                  BOOLEAN DEFAULT FALSE,
        tiene_pedido                   BOOLEAN DEFAULT FALSE,
        ultimo_producto                JSON,
        agendando_cita                 BOOLEAN DEFAULT FALSE,
        paso_agenda                    INT DEFAULT 0,
        datos_agenda                   JSON,
        transferencia_medida_pendiente JSON,
        candidatos_pendientes          JSON,
        subtipo_pendiente              JSON,
        comparacion_pendiente          JSON,
        comparacion_productos          JSON,
        presupuesto                    VARCHAR(100),
        ultimos_mostrados              JSON,
        FOREIGN KEY (usuario_id) REFERENCES clientes_wa(id) ON DELETE CASCADE
      )
    `)
    // La tabla es compartida con el agente de WhatsApp; si ya existía sin esta columna,
    // añadirla (para recordar los últimos productos mostrados y resolver "esa/la 2ª").
    try { await pool.query('ALTER TABLE estado_usuario ADD COLUMN ultimos_mostrados JSON') } catch { /* ya existe */ }
    // Marca de "un asesor humano está escribiendo ahora mismo", detectado por los ecos de
    // Instagram sin pasar por el panel (ver marcarAsesorHumano).
    try { await pool.query('ALTER TABLE estado_usuario ADD COLUMN asesor_humano JSON') } catch { /* ya existe */ }
    // Memoria del cliente: lo que se recuerda de él entre conversaciones y el resumen de lo
    // hablado cuando la conversación se hace larga.
    try { await pool.query('ALTER TABLE estado_usuario ADD COLUMN perfil JSON') } catch { /* ya existe */ }
    try { await pool.query('ALTER TABLE estado_usuario ADD COLUMN resumen_conversacion JSON') } catch { /* ya existe */ }

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ig_conversaciones (
        id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        instagram_psid VARCHAR(50) NOT NULL,
        role           ENUM('user','assistant') NOT NULL,
        content        TEXT NOT NULL,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_psid_created (instagram_psid, created_at)
      )
    `)

    // Cache de perceptual hash (dHash) de las fotos de productos.productos, para
    // poder identificar por comparación de imagen cuando un cliente reenvía/captura
    // una foto que ya está en nuestro propio catálogo. No pertenece a Laravel: es
    // solo un índice derivado que este agente reconstruye por su cuenta.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS producto_imagen_hash (
        producto_nombre VARCHAR(150) PRIMARY KEY,
        imagen_url      VARCHAR(500) NOT NULL,
        hash            CHAR(16) NOT NULL,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `)

    // pedidos y citas_agentes también son compartidas con el agente de WhatsApp (las
    // crea su init-db.js). Igual que con clientes_wa, este agente debe poder crearlas
    // por sí mismo: no puede asumir que el agente WA arrancó primero.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pedidos (
        id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        usuario_id BIGINT UNSIGNED NOT NULL,
        producto   VARCHAR(255) NOT NULL,
        precio     VARCHAR(50) NOT NULL,
        cantidad   INT DEFAULT 1,
        estado     ENUM('confirmado','entregado','cancelado') DEFAULT 'confirmado',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (usuario_id) REFERENCES clientes_wa(id) ON DELETE CASCADE
      )
    `)

    await pool.query(`
      CREATE TABLE IF NOT EXISTS citas_agentes (
        id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        usuario_id BIGINT UNSIGNED NOT NULL,
        telefono   VARCHAR(50) NOT NULL,
        nombre     VARCHAR(100),
        dia        VARCHAR(60),
        hora       VARCHAR(20),
        razon      TEXT,
        ubicacion  INT,
        estado     ENUM('pendiente','confirmada','cancelada') DEFAULT 'pendiente',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (usuario_id) REFERENCES clientes_wa(id) ON DELETE CASCADE
      )
    `)
    // Si la tabla ya existía (creada por el agente WA), ampliarla: un `ig_<psid>` no
    // cabe en VARCHAR(20), y una fecha completa ("miércoles 18 de junio de 2026")
    // tampoco cabe en el dia VARCHAR(20) original.
    try { await pool.query('ALTER TABLE citas_agentes MODIFY telefono VARCHAR(50) NOT NULL') } catch { /* ya está */ }
    try { await pool.query('ALTER TABLE citas_agentes MODIFY dia VARCHAR(60)') } catch { /* ya está */ }
    // `fecha` DATE: versión estructurada de `dia`, para ordenar y detectar duplicados.
    try { await pool.query('ALTER TABLE citas_agentes ADD COLUMN fecha DATE NULL AFTER dia, ADD INDEX idx_tel_fecha (telefono, fecha)') } catch { /* ya está */ }

    // Deduplicación durable de eventos de Meta. Antes vivía solo en un Set en memoria:
    // tras cada redeploy de Render (frecuentes) un reintento de Meta podía re-procesar
    // un mensaje ya contestado, y con más de una instancia no funcionaba en absoluto.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ig_mids_procesados (
        mid        VARCHAR(180) PRIMARY KEY,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_created (created_at)
      )
    `)

    // Eventos para métricas de negocio (conversaciones, transferencias, citas,
    // pedidos, productos vistos, consultas sin resolver). Tabla propia del agente.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ig_eventos (
        id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        psid       VARCHAR(50),
        tipo       VARCHAR(40) NOT NULL,
        detalle    VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_tipo_created (tipo, created_at)
      )
    `)

    // Comentarios ya respondidos (respuesta privada al DM). Meta permite una sola
    // respuesta privada por comentario; esto garantiza no intentarlo dos veces aunque
    // el webhook reentregue el evento.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ig_comentarios_respondidos (
        comment_id VARCHAR(180) PRIMARY KEY,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_created (created_at)
      )
    `)

    // Cola durable de notificaciones al sistema de ventas. Si el POST a Redes falla,
    // el pedido/cita ya está en BD, pero la tarjeta del asesor no existía y nadie la
    // reintentaba: había que crearla a mano.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ig_notificaciones_pendientes (
        id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        psid          VARCHAR(50) NOT NULL,
        tipo          VARCHAR(30) NOT NULL,
        payload       JSON NOT NULL,
        intentos      INT DEFAULT 0,
        ultimo_error  TEXT,
        proximo_envio DATETIME NOT NULL,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_proximo (proximo_envio)
      )
    `)

    // Seguimientos: mensajes que el agente envía por iniciativa propia (recordatorio de
    // cita, carrito abandonado). La clave única (psid, tipo, referencia) garantiza que un
    // mismo seguimiento no se envíe dos veces aunque se programe de más.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ig_seguimientos (
        id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        psid            VARCHAR(50) NOT NULL,
        tipo            VARCHAR(40) NOT NULL,
        referencia      VARCHAR(60) NULL,
        datos           JSON,
        programado_para DATETIME NOT NULL,
        estado          ENUM('pendiente','enviado','descartado') DEFAULT 'pendiente',
        posposiciones   INT DEFAULT 0,
        motivo          VARCHAR(120),
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_seguimiento (psid, tipo, referencia),
        INDEX idx_pendientes (estado, programado_para)
      )
    `)

    // Migraciones con registro de versión: lo de arriba es idempotente y se queda como
    // está, pero los cambios NUEVOS van en MIGRACIONES, para saber en qué versión está cada
    // despliegue. Ver core/migraciones.js.
    const migraciones = require('./migraciones')
    await migraciones.aplicar(pool, MIGRACIONES)
    const version = await migraciones.estado(pool)
    console.log(`[migraciones] ${version.total} aplicada(s)${version.ultima ? ` · última: ${version.ultima.id}` : ''}`)

    console.log('[db] migraciones OK')
  } catch (e) {
    console.error('[db] migración error:', e.message)
  }
}

// ── Clientes ──────────────────────────────────────────────────────────────────

async function getOrCreateClienteByPsid(psid, username, nombre) {
  const tel = igTel(psid)
  const [rows] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ? LIMIT 1', [tel]
  )
  if (rows.length) return rows[0].id

  const [res] = await pool.query(
    'INSERT INTO clientes_wa (telefono, nombre, last_interaction) VALUES (?,?,NOW())',
    [tel, nombre ?? username ?? psid]
  )
  return res.insertId
}

async function actualizarInteraccion(psid) {
  await pool.query(
    'UPDATE clientes_wa SET last_interaction = NOW() WHERE telefono = ?', [igTel(psid)]
  )
}

// Minutos desde el último mensaje del cliente. Sirve para avisarle al modelo de que
// vuelve tras un rato y debe retomar en vez de seguir como si nada.
async function minutosDesdeUltimaInteraccion(psid) {
  try {
    const [rows] = await pool.query(
      'SELECT TIMESTAMPDIFF(MINUTE, last_interaction, NOW()) AS min FROM clientes_wa WHERE telefono = ?',
      [igTel(psid)]
    )
    const min = rows[0]?.min
    return Number.isFinite(min) ? min : null
  } catch {
    return null
  }
}

// ── Estado del usuario ────────────────────────────────────────────────────────

async function getEstado(psid) {
  const [rows] = await pool.query(
    `SELECT eu.* FROM estado_usuario eu
     JOIN clientes_wa c ON c.id = eu.usuario_id
     WHERE c.telefono = ? LIMIT 1`,
    [igTel(psid)]
  )
  return rows[0] ?? null
}

async function setEstado(psid, campos) {
  const clienteId = await _clienteId(psid)
  if (!clienteId) return

  const [existing] = await pool.query(
    'SELECT 1 FROM estado_usuario WHERE usuario_id = ?', [clienteId]
  )

  const keys   = Object.keys(campos)
  const values = Object.values(campos).map(v =>
    typeof v === 'object' && v !== null ? JSON.stringify(v) : v
  )

  if (existing.length) {
    const sets = keys.map(k => `${k} = ?`).join(', ')
    await pool.query(
      `UPDATE estado_usuario SET ${sets} WHERE usuario_id = ?`,
      [...values, clienteId]
    )
  } else {
    const cols = ['usuario_id', ...keys].join(', ')
    const phs  = ['?', ...keys.map(() => '?')].join(', ')
    await pool.query(
      `INSERT INTO estado_usuario (${cols}) VALUES (${phs})`,
      [clienteId, ...values]
    )
  }
}

async function getUltimoProducto(psid) {
  const estado = await getEstado(psid)
  if (!estado?.ultimo_producto) return null
  try { return JSON.parse(estado.ultimo_producto) } catch { return null }
}

async function setUltimoProducto(psid, data) {
  await setEstado(psid, { ultimo_producto: JSON.stringify(data) })
}

// Lista de los últimos productos que el bot le mostró al cliente (carrusel, foto o
// resultados de búsqueda), para poder resolver referencias como "esa", "la segunda",
// "la de $X" en el mensaje siguiente.
async function setUltimosMostrados(psid, productos) {
  await setEstado(psid, { ultimos_mostrados: JSON.stringify({ ts: Date.now(), productos }) })
}

async function getUltimosMostrados(psid, maxMinutos = 15) {
  const estado = await getEstado(psid)
  if (!estado?.ultimos_mostrados) return null
  try {
    const raw = estado.ultimos_mostrados
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!v?.ts || Date.now() - v.ts > maxMinutos * 60 * 1000) return null
    return Array.isArray(v.productos) ? v.productos : null
  } catch { return null }
}

async function limpiarEstado(psid) {
  const clienteId = await _clienteId(psid)
  if (!clienteId) return
  await pool.query('DELETE FROM estado_usuario WHERE usuario_id = ?', [clienteId])
}

// true si un asesor tiene este chat TOMADO desde el panel de Redes: hay una tarjeta en
// estado 'tomada' en conversaciones_wa (tabla del sistema de ventas; los bots y
// decasa-api comparten la misma base de datos, ver RedesController::silenciarBot).
// Si la tabla no existe (BD de desarrollo) se asume que no y el bot sigue como antes.
async function tomadaPorAsesor(psid) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM conversaciones_wa WHERE telefono = ? AND estado = 'tomada' LIMIT 1`,
      [igTel(psid)]
    )
    return rows.length > 0
  } catch (e) {
    console.warn('[db] no se pudo consultar conversaciones_wa:', e.message)
    return false
  }
}

// true si este cliente ya tiene una solicitud de asesor sin atender en el panel (tarjeta
// 'pendiente' de tipo asesor/personalización de los últimos 3 días — el margen cubre un
// fin de semana). Sirve para no crear una tarjeta nueva cada vez que el cliente vuelve a
// pedir asesor fuera de horario mientras sigue hablando con la IA.
async function solicitudAsesorPendiente(psid) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM conversaciones_wa
       WHERE telefono = ? AND estado = 'pendiente' AND tipo IN ('asesor', 'personalizacion')
         AND created_at > NOW() - INTERVAL 3 DAY
       LIMIT 1`,
      [igTel(psid)]
    )
    return rows.length > 0
  } catch (e) {
    console.warn('[db] no se pudo consultar conversaciones_wa:', e.message)
    return false
  }
}

// Modo solo comentarios: ¿el equipo ya tiene a este cliente en el panel de Redes? Una
// tarjeta pendiente (sin importar el tipo) de los últimos 3 días o una tomada sin terminar
// de los últimos 7. Así una ráfaga de mensajes del cliente no llena el panel de tarjetas:
// se crea otra solo cuando el asesor pulsó "Terminar" y el cliente vuelve a escribir.
// Ante un error de la base se responde true: mejor una tarjeta de menos que diez de más
// (el asesor igual ve el chat en Instagram).
async function conversacionAbiertaEnRedes(psid) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM conversaciones_wa
       WHERE telefono = ? AND archivada_at IS NULL
         AND ((estado = 'pendiente' AND created_at > NOW() - INTERVAL 3 DAY)
           OR (estado = 'tomada'    AND created_at > NOW() - INTERVAL 7 DAY))
       LIMIT 1`,
      [igTel(psid)]
    )
    return rows.length > 0
  } catch (e) {
    console.warn('[db] no se pudo consultar conversaciones_wa:', e.message)
    return true
  }
}

// true si un asesor humano está atendiendo el chat AHORA MISMO: transferido y con la
// tarjeta tomada en el panel. Se consulta justo antes de que la IA envíe algo, porque
// el asesor puede pulsar "Tomar" mientras la IA todavía está generando la respuesta.
async function asesorAtendiendo(psid) {
  const estado = await getEstado(psid)
  if (!estado?.transferido) return false
  return tomadaPorAsesor(psid)
}

// true mientras el cliente sigue "transferido a asesor" (la IA no debe intervenir).
//
// Hay dos situaciones distintas:
// - El asesor TOMÓ el chat en el panel de Redes: la IA se queda callada hasta que él
//   pulse "Terminar", sin ningún timeout. Antes se liberaba sola tras 6 h sin mensajes
//   del cliente — medidas desde el ÚLTIMO mensaje del cliente, que "Tomar" no toca —
//   así que bastaba con tomar una solicitud de la noche anterior para que, al primer
//   mensaje del cliente, la IA se soltara y se metiera en la conversación del asesor.
// - Solo se pidió asesor (la IA se silenció con solicitar_asesor) pero nadie ha tomado
//   la tarjeta: se mantiene la red de seguridad de 6 h de inactividad del cliente, para
//   que no se quede hablando solo si nadie lo atiende.
// - Se DETECTÓ que un asesor humano está escribiendo (ve marcarAsesorHumano): la IA se
//   calla en el acto, sin que nadie toque el panel. Vuelve a atender cuando el asesor
//   lleva `minutosSilencioAsesor` sin escribir — si sigue activo, la IA no se mete.
async function debeEsperarAsesor(psid, timeoutMinutos = 360) {
  const [rows] = await pool.query(
    `SELECT eu.transferido, TIMESTAMPDIFF(MINUTE, c.last_interaction, NOW()) AS minutos_inactivo
     FROM estado_usuario eu JOIN clientes_wa c ON c.id = eu.usuario_id
     WHERE c.telefono = ? LIMIT 1`,
    [igTel(psid)]
  )
  const row = rows[0]
  if (!row?.transferido) return false
  if (await tomadaPorAsesor(psid)) return true

  // Silenciada por detección automática: el reloj corre desde el ÚLTIMO mensaje del
  // asesor, no desde el del cliente. Mientras el asesor siga contestando, la IA calla
  // aunque el cliente escriba cada minuto.
  const humano = await getAsesorHumano(psid)
  if (humano?.ultimoMensajeAt) {
    const minutosDesdeAsesor = (Date.now() - Number(humano.ultimoMensajeAt)) / 60000
    if (minutosDesdeAsesor < negocio.minutosSilencioAsesor) return true
    await liberarAsesorHumano(psid)
    console.log(`[asesor-humano] ${psid}: el asesor lleva ${Math.round(minutosDesdeAsesor)} min sin escribir — la IA retoma`)
    return false
  }

  if (row.minutos_inactivo >= timeoutMinutos) {
    await setEstado(psid, { transferido: false })
    return false
  }
  return true
}

// Silencia (o reactiva) a la IA para este cliente. Lo llama la herramienta
// solicitar_asesor; el panel de Redes hace lo mismo por SQL directo al pulsar
// Tomar/Terminar (ver RedesController::silenciarBot en decasa-api).
async function marcarTransferido(psid, transferido = true) {
  await setEstado(psid, { transferido })
}

// ── Asesor humano detectado automáticamente ───────────────────────────────────

// Cuando llega un eco de un mensaje que la IA no envió, lo escribió una persona desde la
// cuenta de Instagram del negocio. Se silencia a la IA en el acto (sin esperar a que
// nadie pulse "Tomar" en el panel) y se guarda cuándo escribió, para saber cuándo puede
// retomar. `detectadoAt` es el primer mensaje de esta intervención; `ultimoMensajeAt` se
// refresca con cada mensaje suyo.
async function marcarAsesorHumano(psid) {
  const previo = await getAsesorHumano(psid)
  const ahora = Date.now()
  await setEstado(psid, {
    transferido: true,
    asesor_humano: JSON.stringify({ detectadoAt: previo?.detectadoAt ?? ahora, ultimoMensajeAt: ahora }),
  })
  return !previo // true si es el primer mensaje del asesor en esta intervención
}

async function getAsesorHumano(psid) {
  const estado = await getEstado(psid)
  if (!estado?.asesor_humano) return null
  try {
    const v = typeof estado.asesor_humano === 'string' ? JSON.parse(estado.asesor_humano) : estado.asesor_humano
    return v?.ultimoMensajeAt ? v : null
  } catch { return null }
}

// La IA vuelve a atender: se quita el silencio y la marca de intervención.
async function liberarAsesorHumano(psid) {
  await setEstado(psid, { transferido: false, asesor_humano: null })
}

// ── Historial de conversación ─────────────────────────────────────────────────

// Se ordena por id, no por created_at: created_at es un TIMESTAMP con resolución de
// un segundo, así que la pregunta del cliente y la respuesta de la IA suelen caer en
// el mismo segundo y MySQL puede devolverlas invertidas — el modelo terminaba leyendo
// una conversación donde contestó antes de que le preguntaran.
async function getHistorial(psid, limite = 12) {
  const [rows] = await pool.query(
    `SELECT role, content FROM ig_conversaciones
     WHERE instagram_psid = ?
     ORDER BY id DESC LIMIT ?`,
    [psid, limite]
  )
  return rows.reverse()
}

async function guardarMensaje(psid, role, content) {
  await pool.query(
    'INSERT INTO ig_conversaciones (instagram_psid, role, content) VALUES (?, ?, ?)',
    [psid, role, typeof content === 'object' ? JSON.stringify(content) : content]
  )
}

async function limpiarHistorialAntiguo(dias = 90) {
  const [res] = await pool.query(
    'DELETE FROM ig_conversaciones WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)',
    [dias]
  )
  console.log(`[db] limpieza historial: ${res.affectedRows} registros eliminados (>${dias} días)`)
}

// ── Configuración / Catálogos ─────────────────────────────────────────────────

// ── Gasto en el modelo (tope diario por cliente) ─────────────────────────────

async function registrarGasto(psid, usd, tokensEntrada = 0, tokensSalida = 0) {
  try {
    await pool.query(
      `INSERT INTO ig_gasto_diario (telefono, dia, usd, tokens_entrada, tokens_salida, turnos)
       VALUES (?, CURDATE(), ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         usd = usd + VALUES(usd),
         tokens_entrada = tokens_entrada + VALUES(tokens_entrada),
         tokens_salida  = tokens_salida + VALUES(tokens_salida),
         turnos = turnos + 1`,
      [igTel(psid), Number(usd) || 0, tokensEntrada, tokensSalida]
    )
  } catch (e) {
    console.warn('[gasto] no se pudo registrar:', e.message)
  }
}

async function getGastoHoy(psid) {
  try {
    const [rows] = await pool.query(
      'SELECT usd, turnos FROM ig_gasto_diario WHERE telefono = ? AND dia = CURDATE()',
      [igTel(psid)]
    )
    return { usd: Number(rows[0]?.usd ?? 0), turnos: Number(rows[0]?.turnos ?? 0) }
  } catch (e) {
    // Ante un fallo de lectura se asume que no ha gastado: es peor dejar de atender a un
    // cliente legítimo por un problema de base de datos.
    console.warn('[gasto] no se pudo leer:', e.message)
    return { usd: 0, turnos: 0 }
  }
}

// Pedidos que confirmó el cliente en las últimas horas (eventos 'pedido'): sirve para el
// tope de pedidos por día (negocio.json → operacion.maxPedidosDiarios).
async function contarPedidosRecientes(psid, horas = 24) {
  try {
    const [rows] = await pool.query(
      "SELECT COUNT(*) AS n FROM ig_eventos WHERE psid = ? AND tipo = 'pedido' AND created_at > NOW() - INTERVAL ? HOUR",
      [psid, horas]
    )
    return Number(rows[0]?.n ?? 0)
  } catch (e) {
    // Ante la duda no se bloquea una venta.
    console.warn('[pedidos] no se pudieron contar:', e.message)
    return 0
  }
}

async function limpiarGastoAntiguo(dias = 60) {
  await pool.query('DELETE FROM ig_gasto_diario WHERE dia < CURDATE() - INTERVAL ? DAY', [dias])
}

// Primero `herramientas` (donde se editan desde el 2026-09-13) y si no, `configuracion`:
// ver catalogos.js. Devuelve { fuente, catalogos } con las claves sin el prefijo.
async function getCatalogos() {
  return leerCatalogos(pool)
}

// La promoción del 20% (sofás/comedores) venció el 6 de julio de 2026. Se eliminan sus
// catálogos de la configuración en cada arranque para que no vuelvan a aparecer (ni en
// el bot ni en el panel de herramientas del asesor), aunque una versión vieja los
// hubiera sembrado antes.
async function eliminarCatalogosDescuento() {
  try {
    const [res] = await pool.query(
      "DELETE FROM configuracion WHERE clave IN ('catalogo_descuento_sofas', 'catalogo_descuento_comedores')"
    )
    if (res.affectedRows) console.log(`[db] catálogos de descuento eliminados (${res.affectedRows})`)
  } catch (e) {
    console.error('[db] error eliminando catálogos de descuento:', e.message)
  }
}

// ── Inventario ────────────────────────────────────────────────────────────────

// Traduce las categorías crudas de la BD oficial (productos.categoria) a las
// claves canónicas que usan el system prompt y las tools. Sin este mapa, el
// filtro por categoría de buscar_productos devuelve 0 resultados. Sale de
// negocio.json → mapaCategoriasBD, igual que en WhatsApp: antes era una copia a mano
// que se había quedado sin Puff, Reloj ni las categorías nuevas.
const CATEGORIA_KEY_MAP = negocio.mapaCategoriasBD

function normalizarCategoria(cat) {
  return CATEGORIA_KEY_MAP[cat] ?? cat
}

// ── Copia de nuestras historias (ver la migración ig-2026-10-29-historias) ────────────

async function historiasGuardadas(ids) {
  if (!ids.length) return new Set()
  const [rows] = await pool.query('SELECT story_id FROM ig_historias WHERE story_id IN (?)', [ids])
  return new Set(rows.map(r => String(r.story_id)))
}

async function guardarHistoria({ storyId, mediaType, caption, imagen, mime, publicadaEn }) {
  await pool.query(
    `INSERT IGNORE INTO ig_historias (story_id, media_type, caption, imagen, mime, publicada_en)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [String(storyId), mediaType ?? null, caption ?? null, imagen ?? null, mime ?? null, publicadaEn ?? null]
  )
}

// La copia de una historia por su id, o null. Nunca lanza: sin copia se sigue como antes.
async function getHistoria(storyId) {
  try {
    const [rows] = await pool.query(
      'SELECT story_id, media_type, caption, imagen, mime FROM ig_historias WHERE story_id = ?',
      [String(storyId)]
    )
    return rows[0] ?? null
  } catch (e) {
    console.warn('[historias] no se pudo leer la copia:', e.message)
    return null
  }
}

// ── Mensajes nuestros (ver la migración ig-2026-10-29-mensajes-enviados) ──────────────

// Llega dos veces por cada foto de la IA: al enviarla (con el producto y la foto del
// catálogo) y por su eco (con la copia de Meta). Lo que trae producto manda; si no, se
// conserva lo primero que se supo. Nunca lanza: perder esto solo quita contexto.
async function registrarMensajeEnviado({ mid, psid, producto = null, imagenUrl = null, texto = null }) {
  if (!mid || !psid) return
  try {
    await pool.query(
      `INSERT INTO ig_mensajes_enviados (mid, psid, producto, imagen_url, texto) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         imagen_url = IF(VALUES(producto) IS NOT NULL, VALUES(imagen_url), COALESCE(imagen_url, VALUES(imagen_url))),
         producto   = COALESCE(VALUES(producto), producto),
         texto      = COALESCE(texto, VALUES(texto))`,
      [String(mid), String(psid), producto?.substring(0, 600) ?? null, imagenUrl ?? null, texto?.substring(0, 600) ?? null]
    )
  } catch (e) {
    console.warn('[mensajes-enviados] no se pudo registrar:', e.message)
  }
}

// El mensaje nuestro con ese mid, solo si se le mandó a ESE cliente (un mid ajeno no
// debe revelar lo que se le envió a otro). null si no está.
async function getMensajeEnviado(mid, psid) {
  try {
    const [rows] = await pool.query(
      'SELECT producto, imagen_url, texto FROM ig_mensajes_enviados WHERE mid = ? AND psid = ?',
      [String(mid), String(psid)]
    )
    return rows[0] ?? null
  } catch (e) {
    console.warn('[mensajes-enviados] no se pudo leer:', e.message)
    return null
  }
}

// ── Token de Instagram renovado (ver la migración ig-2026-10-29-token) ────────────────

// { token, origen, expira, renovado } o null. Nunca lanza: sin esto se usa la variable.
async function getTokenGuardado() {
  try {
    const [rows] = await pool.query('SELECT token, origen, expira, renovado FROM ig_token WHERE id = 1')
    return rows[0] ?? null
  } catch (e) {
    console.warn('[token] no se pudo leer el token guardado:', e.message)
    return null
  }
}

async function guardarToken({ token, origen, expira }) {
  await pool.query(
    `INSERT INTO ig_token (id, token, origen, expira, renovado) VALUES (1, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE token = VALUES(token), origen = VALUES(origen), expira = VALUES(expira), renovado = NOW()`,
    [token, origen, expira ?? null]
  )
}

async function purgarMensajesEnviados(dias = 30) {
  const [r] = await pool.query('DELETE FROM ig_mensajes_enviados WHERE creado < NOW() - INTERVAL ? DAY', [dias])
  return r?.affectedRows ?? 0
}

async function purgarHistorias(dias = 30) {
  const [r] = await pool.query('DELETE FROM ig_historias WHERE guardada_en < NOW() - INTERVAL ? DAY', [dias])
  return r?.affectedRows ?? 0
}

// Unidades LIBRES por tienda: disponible − reservada, la misma cuenta que usa el sistema
// de ventas (CotizacionController, DevolucionController). Antes se miraba solo
// cantidad_disponible y el agente decía "hay en tienda" de piezas que ya estaban
// apartadas para la orden de otro cliente. Se sigue llamando cantidad_disponible para
// no cambiar a quien lo usa.
async function consultarStock(nombreProducto) {
  const like = `%${nombreProducto}%`
  const [rows] = await pool.query(
    `SELECT t.nombre AS tienda, t.es_fabrica,
            (i.cantidad_disponible - COALESCE(i.cantidad_reservada, 0)) AS cantidad_disponible
     FROM inventario i
     JOIN productos p ON i.producto_id = p.id
     JOIN tiendas t   ON i.tienda_id   = t.id
     WHERE p.nombre LIKE ? AND p.activo = 1 AND t.activa = 1
       AND i.cantidad_disponible - COALESCE(i.cantidad_reservada, 0) > 0
     ORDER BY t.es_fabrica ASC, t.nombre ASC`,
    [like]
  )
  return rows
}

// Unidades libres por producto (disponible − reservada) sumando las sedes activas, la
// misma cuenta de consultarStock. La usa la regla del descuento: el 5 % por efectivo o
// transferencia solo aplica a lo que hay en existencia (dueño, 2026-10-20). Si la consulta
// falla se devuelve null y el agente no ofrece la cifra con descuento.
// Promociones del sistema de ventas (Inventario → Promociones) que están encendidas y no
// han terminado, agrupadas por producto, con los nombres de sus tiendas activas. La fecha
// de hoy se mira al usarlas (core/promociones.js), no aquí. Si la tabla no existe (la
// migración no ha corrido) o la consulta falla, no hay promociones: se vende a precio de
// lista, como hace Nueva orden cuando no puede leerlas.
// Qué rebaja cada una sale de `promocion_productos` (varios productos por promoción desde
// 2026-10-28); antes se leían las columnas viejas y solo se veía el primer producto.
// Desde 2026-12-10 también a qué aplica cada una (existencia, pieza con cupo, todo, fabricar).
async function getPromocionesPorProducto() {
  const P = require('./promociones')
  try {
    let rows
    try {
      [rows] = await pool.query(P.sqlPromociones(true))
    } catch (e) {
      if (e.code !== 'ER_BAD_FIELD_ERROR') throw e
      // Base sin las columnas de alcance todavía: como antes (solo existencia).
      ;[rows] = await pool.query(P.sqlPromociones(false))
    }
    let objetivos = null
    if (rows.length) {
      try {
        [objetivos] = await pool.query(
          `SELECT promocion_id, producto_id, config_id, variante_id, sin_versiones
           FROM promocion_productos WHERE promocion_id IN (?) ORDER BY id`,
          [rows.map(r => r.id)]
        )
      } catch (e) {
        console.warn('[inventario] sin promocion_productos: cada promoción con su primer producto:', e.message)
      }
    }
    return require('./promociones').repartirPorProducto(rows, objetivos)
  } catch (e) {
    console.warn('[inventario] no se pudieron leer las promociones:', e.message)
    return new Map()
  }
}

async function getExistenciasPorProducto() {
  try {
    const [rows] = await pool.query(
      `SELECT i.producto_id,
              SUM(GREATEST(i.cantidad_disponible - COALESCE(i.cantidad_reservada, 0), 0)) AS libres
       FROM inventario i
       JOIN tiendas t ON i.tienda_id = t.id
       WHERE t.activa = 1
       GROUP BY i.producto_id`
    )
    return new Map(rows.map(r => [r.producto_id, Number(r.libres) || 0]))
  } catch (e) {
    console.warn('[inventario] no se pudieron leer las existencias:', e.message)
    return null
  }
}

async function getInventario() {
  let rows
  try {
    [rows] = await pool.query(
      `SELECT id, nombre, precio_base AS precio, foto_url AS imagen, foto_url_2 AS imagen2, medidas, material, categoria AS subcategoria,
              descripcion, piezas_por_juego AS piezasPorJuego, precio_pieza AS precioPieza
       FROM productos WHERE activo = 1 ORDER BY categoria, nombre`
    )
  } catch {
    [rows] = await pool.query(
      `SELECT nombre, precio, imagen, medidas, material, subcategoria
       FROM productos WHERE activo IS NULL OR activo = 1 ORDER BY subcategoria, nombre`
    )
  }
  const variantes = await getVariantesPorProducto()
  const existencias = await getExistenciasPorProducto()
  const promociones = await getPromocionesPorProducto()
  return rows.map(r => ({
    ...r,
    subcategoria: normalizarCategoria(r.subcategoria),
    variantes: variantes.get(r.id) ?? [],
    // null = no se sabe (ver getExistenciasPorProducto); 0 = se fabrica sobre pedido.
    existencias: existencias && r.id != null ? (existencias.get(r.id) ?? 0) : null,
    promociones: promociones.get(r.id) ?? [],
  }))
}

// Un mismo producto puede venderse en varias medidas/acabados con PRECIOS DISTINTOS.
// Sin esto el agente cotizaba siempre el precio_base: para el COLCHON SOPHIA decía
// $760.000 cuando la medida de 1.40 vale $960.000, comprometiendo un precio por debajo
// del real, y para la CAMA CHOCOLATINA cotizaba $500.000 de más.
//
// Hay dos mecanismos en la base de datos, sin solaparse entre sí:
//
//   1. producto_variante_configs — el actual (45 productos). Enlaza producto con un
//      tipo de variante ("Cama Miami medidas", "Puestos") y sus opciones ("1.60",
//      "4 pts"). OJO con el nombre de la columna: `precio_adicional` NO es un
//      incremento sobre el precio base, es el PRECIO ABSOLUTO de esa variante; cuando
//      vale 0 se usa el precio_base. Así lo calcula el sistema de ventas en
//      NuevaOrdenView.vue (`precioAdicional > 0 ? precioAdicional : precio_base`), y
//      por eso hay opciones más baratas que el precio base.
//
//   2. producto_variantes — la tabla anterior (solo los 3 colchones para precios), con
//      la medida y su precio absoluto en `precio_variante`. Esa misma tabla guarda
//      además variantes de TELA sin precio (marca/color), que aquí se ignoran porque
//      no cambian cuánto cuesta el producto.
//
// `afecta_precio = 0` marca variantes cosméticas (p.ej. color del mantel): son opciones
// reales que conviene ofrecer, pero todas cuestan lo mismo.
async function getVariantesPorProducto() {
  const mapa = new Map()
  try {
    const [rows] = await pool.query(`
      SELECT cfg.producto_id                                   AS producto_id,
             o.nombre                                          AS etiqueta,
             CASE WHEN cfg.precio_adicional > 0
                  THEN cfg.precio_adicional
                  ELSE p.precio_base END                       AS precio,
             tv.nombre                                         AS tipo,
             tv.afecta_precio                                  AS afecta_precio,
             CASE WHEN cfg.precio_adicional > 0 THEN 1 ELSE 0 END AS precio_propio,
             cfg.id                                            AS config_id,
             NULL                                              AS variante_id
      FROM producto_variante_configs cfg
      JOIN productos p              ON p.id  = cfg.producto_id AND p.activo = 1
      JOIN tipos_variante tv        ON tv.id = cfg.tipo_variante_id AND tv.activo = 1
      JOIN tipo_variante_opciones o ON o.id  = cfg.opcion_id   AND o.activo = 1

      UNION ALL

      SELECT v.producto_id, v.medida, v.precio_variante, 'Medidas', 1, 1, NULL, v.id
      FROM producto_variantes v
      JOIN productos p ON p.id = v.producto_id AND p.activo = 1
      WHERE v.activo = 1
        AND v.precio_variante IS NOT NULL
        AND v.medida IS NOT NULL
    `)

    for (const r of rows) {
      if (!mapa.has(r.producto_id)) mapa.set(r.producto_id, [])
      mapa.get(r.producto_id).push({
        etiqueta: String(r.etiqueta ?? '').trim(),
        precio:   Number(r.precio ?? 0),
        tipo:     r.tipo ?? 'Opciones',
        afectaPrecio: Number(r.afecta_precio ?? 0) === 1,
        // precio_adicional > 0: esta opción tiene precio propio (ver precio-variantes.js).
        precioPropio: Number(r.precio_propio ?? 1) === 1,
        // A qué apunta una promoción de esta opción o tela (core/promociones.js).
        configId:   r.config_id ?? null,
        varianteId: r.variante_id ?? null,
      })
    }

    // De menor a mayor precio: al cliente se le muestra "desde X" y así la lista queda
    // en el orden en que la va a leer.
    for (const lista of mapa.values()) lista.sort((a, b) => a.precio - b.precio)

    // Piezas del juego por OPCIÓN (migración piezas_por_juego_por_opcion, 2026-10-08): una
    // opción puede ser "juego de 6" aunque el producto sea de 4. Va en una consulta
    // APARTE a propósito: si la columna no existe todavía, la de arriba —la de los
    // precios— no puede caerse con ella.
    try {
      const [piezas] = await pool.query(`
        SELECT cfg.producto_id, o.nombre AS etiqueta, cfg.piezas_por_juego AS piezas
        FROM producto_variante_configs cfg
        JOIN tipo_variante_opciones o ON o.id = cfg.opcion_id
        WHERE cfg.piezas_por_juego > 1
      `)
      for (const p of piezas) {
        const v = (mapa.get(p.producto_id) ?? []).find(x => x.etiqueta === String(p.etiqueta ?? '').trim())
        if (v) v.piezasPorJuego = Number(p.piezas)
      }
    } catch {
      // Sin la columna: cada opción usa las piezas del producto.
    }
  } catch (e) {
    // Si las tablas de variantes no existen (BD antigua), se sigue con precio único.
    console.warn('[variantes] no se pudieron cargar:', e.message)
  }
  return mapa
}

// ── Pedidos y citas ───────────────────────────────────────────────────────────

// La notificación al sistema de ventas (POST /api/redes/webhook) puede fallar. Antes
// estos dos eran la ÚNICA constancia de un pedido o una cita: si el POST fallaba, el
// cliente veía "¡Pedido confirmado!" y no quedaba registro en ningún lado. Ahora se
// escribe primero en la BD y la notificación es un aviso, no el sistema de registro.

async function guardarPedido(psid, items) {
  const clienteId = await _clienteId(psid)
  if (!clienteId) return false
  for (const item of items) {
    await pool.query(
      'INSERT INTO pedidos (usuario_id, producto, precio, cantidad) VALUES (?,?,?,?)',
      [clienteId, item.producto, String(item.precio), item.cantidad || 1]
    )
  }
  return true
}

async function guardarCita(psid, datos) {
  const clienteId = await _clienteId(psid)
  if (!clienteId) return false
  // `fecha` (DATE) es la versión estructurada de `dia` (texto): permite ordenar,
  // detectar duplicados y que el panel de ventas la trate como fecha real.
  const [res] = await pool.query(
    `INSERT INTO citas_agentes (usuario_id, telefono, nombre, dia, fecha, hora, razon, ubicacion)
     VALUES (?,?,?,?,?,?,?,?)`,
    [clienteId, igTel(psid), datos.nombre, datos.dia, datos.fecha ?? null, datos.hora, datos.motivo ?? null, datos.ubicacion]
  )
  // El id viaja en el aviso al sistema de ventas (datos_cita.cita_agente_id): es lo que
  // enlaza esta cita con la del módulo Citas, para cancelarla después sin adivinar.
  return res.insertId || true
}

// Citas del cliente que siguen en pie (no canceladas) de hoy en adelante. Sin esto no
// había forma de cancelar ni de mover una cita desde la conversación.
async function getCitasVigentes(psid) {
  try {
    const [rows] = await pool.query(
      `SELECT id, nombre, dia, fecha, hora, ubicacion, razon, estado
       FROM citas_agentes
       WHERE telefono = ? AND estado <> 'cancelada'
         AND (fecha IS NULL OR fecha >= CURDATE())
       ORDER BY fecha IS NULL, fecha ASC, hora ASC`,
      [igTel(psid)]
    )
    return rows
  } catch (e) {
    console.warn('[db] no se pudieron leer las citas vigentes:', e.message)
    return []
  }
}

// Marca una cita como cancelada. El id se valida contra el psid: nadie puede cancelar la
// cita de otro cliente.
async function cancelarCita(psid, citaId) {
  const [res] = await pool.query(
    "UPDATE citas_agentes SET estado = 'cancelada' WHERE id = ? AND telefono = ? AND estado <> 'cancelada'",
    [citaId, igTel(psid)]
  )
  return res.affectedRows > 0
}

// true si el cliente ya tiene una cita sin cancelar para esa fecha (ISO yyyy-mm-dd).
async function existeCitaPendiente(psid, fechaIso) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM citas_agentes
       WHERE telefono = ? AND fecha = ? AND estado <> 'cancelada' LIMIT 1`,
      [igTel(psid), fechaIso]
    )
    return rows.length > 0
  } catch (e) {
    console.warn('[db] no se pudo comprobar cita duplicada:', e.message)
    return false
  }
}

// ── Deduplicación de eventos de Meta ─────────────────────────────────────────

// Devuelve true si el mid es nuevo (hay que procesarlo), false si ya se procesó.
// Ante un fallo de BD preferimos procesar (arriesgar un duplicado) antes que perder
// el mensaje del cliente en silencio.
async function registrarMid(mid) {
  try {
    await pool.query('INSERT INTO ig_mids_procesados (mid) VALUES (?)', [mid])
    return true
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return false
    console.error('[db] registrarMid falló, se procesa igual:', e.message)
    return true
  }
}

// ── Memoria del cliente (perfil y resumen) ────────────────────────────────────

function parseJSON(valor) {
  if (!valor) return null
  if (typeof valor === 'object') return valor
  try { return JSON.parse(valor) } catch { return null }
}

async function getPerfil(psid) {
  const estado = await getEstado(psid)
  return parseJSON(estado?.perfil)
}

async function setPerfil(psid, perfil) {
  await setEstado(psid, { perfil: JSON.stringify(perfil) })
}

async function getResumenConversacion(psid) {
  const estado = await getEstado(psid)
  return parseJSON(estado?.resumen_conversacion)
}

async function setResumenConversacion(psid, resumen) {
  await setEstado(psid, { resumen_conversacion: JSON.stringify(resumen) })
}

// ── Seguimientos (mensajes por iniciativa del agente) ─────────────────────────

// Programa un seguimiento. Uno solo por (cliente, tipo, referencia): si ya había uno
// pendiente, se ACTUALIZA con los datos y la hora nuevos en vez de crear otro. Así el
// carrito abandonado habla del último producto que agregó, no del primero (antes se
// conservaba el viejo). Si el anterior ya se envió o se descartó, este lo reemplaza.
// La referencia nunca debe ser NULL para los de "uno por cliente" (carrito, interés): en
// MySQL dos NULL no chocan en un índice único y cada llamada creaba una fila nueva.
async function programarSeguimiento({ destinatario, tipo, referencia = null, cuando, datos = {} }) {
  const [res] = await pool.query(
    `INSERT INTO ig_seguimientos (psid, tipo, referencia, datos, programado_para, estado, posposiciones)
     VALUES (?, ?, ?, ?, ?, 'pendiente', 0)
     ON DUPLICATE KEY UPDATE
       posposiciones   = IF(estado = 'pendiente', posposiciones, 0),
       datos           = VALUES(datos),
       programado_para = VALUES(programado_para),
       estado          = 'pendiente'`,
    [String(destinatario), tipo, referencia, JSON.stringify(datos), new Date(cuando)]
  )
  return res.affectedRows > 0
}

async function getSeguimientosPendientes(limite = 20) {
  const [rows] = await pool.query(
    `SELECT id, psid AS destinatario, tipo, referencia, datos, posposiciones
     FROM ig_seguimientos
     WHERE estado = 'pendiente' AND programado_para <= NOW()
     ORDER BY programado_para ASC LIMIT ?`,
    [limite]
  )
  return rows
}

async function marcarSeguimiento(id, estado, motivo = null) {
  await pool.query(
    'UPDATE ig_seguimientos SET estado = ?, motivo = ? WHERE id = ?',
    [estado, motivo ? String(motivo).substring(0, 120) : null, id]
  )
}

async function posponerSeguimiento(id, minutos) {
  await pool.query(
    `UPDATE ig_seguimientos
     SET programado_para = DATE_ADD(NOW(), INTERVAL ? MINUTE), posposiciones = posposiciones + 1
     WHERE id = ?`,
    [minutos, id]
  )
}

async function cancelarSeguimientos({ destinatario, tipo = null, referencia = null }) {
  const condiciones = ['psid = ?', "estado = 'pendiente'"]
  const valores = [String(destinatario)]
  if (tipo)       { condiciones.push('tipo = ?');       valores.push(tipo) }
  if (referencia) { condiciones.push('referencia = ?'); valores.push(String(referencia)) }
  const [res] = await pool.query(
    `UPDATE ig_seguimientos SET estado = 'descartado', motivo = 'cancelado' WHERE ${condiciones.join(' AND ')}`,
    valores
  )
  return res.affectedRows
}

// ── Señales de vida (las usa core/vigilancia.js) ──────────────────────────────

// Conversaciones iniciadas en las últimas N horas. Si esto es 0 en pleno horario de
// atención, algo se rompió sin avisar (webhook desuscrito, token caducado...).
async function contarConversacionesRecientes(horas = 2) {
  const [rows] = await pool.query(
    "SELECT COUNT(*) AS n FROM ig_eventos WHERE tipo = 'conversacion' AND created_at >= NOW() - INTERVAL ? HOUR",
    [horas]
  )
  return rows[0]?.n ?? 0
}

// Último mensaje de un CLIENTE: un DM o un comentario. En modo "solo comentarios" casi
// todo lo que llega son comentarios, así que contar solo los DM daría falsas alarmas.
async function ultimaActividadClientes() {
  const [[dm]] = await pool.query("SELECT MAX(created_at) AS t FROM ig_conversaciones WHERE role = 'user'")
  const [[com]] = await pool.query('SELECT MAX(creado) AS t FROM ig_comentarios_cola')
  const fechas = [dm.t, com.t].filter(Boolean).map(f => new Date(f))
  return fechas.length ? new Date(Math.max(...fechas)) : null
}

// Líneas del resumen de los lunes (últimos 7 días).
async function resumenSemana() {
  const e = await getEmbudoComentarios(7)
  const [[dm]] = await pool.query(
    "SELECT COUNT(DISTINCT instagram_psid) AS n FROM ig_conversaciones WHERE role = 'user' AND content NOT LIKE '[Comentó%' AND created_at > NOW() - INTERVAL 7 DAY")
  const [[t]] = await pool.query(
    "SELECT COUNT(*) AS n, SUM(estado = 'pendiente') AS sin_tomar FROM conversaciones_wa WHERE telefono LIKE 'ig\\_%' AND created_at > NOW() - INTERVAL 7 DAY")
  const n = v => Number(v ?? 0)
  return [
    `Comentarios recibidos: ${e.recibidos} · respondidos: ${e.respondidos} · con mensaje privado: ${e.con_dm}`,
    `Contestaron el mensaje privado: ${e.contestaron_el_dm}${e.fallidos ? ` · fallaron: ${e.fallidos}` : ''}`,
    `Personas que escribieron por DM: ${n(dm.n)}`,
    `Tarjetas enviadas a Redes: ${n(t.n)}${n(t.sin_tomar) ? ` (${n(t.sin_tomar)} siguen sin tomar)` : ''}`,
  ]
}

// Notificaciones al sistema de ventas que llevan varios intentos sin entregarse: son
// pedidos, citas y solicitudes de asesor que el equipo no está viendo.
async function contarNotificacionesAtascadas(minIntentos = 3) {
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS n FROM ig_notificaciones_pendientes WHERE intentos >= ?',
    [minIntentos]
  )
  return rows[0]?.n ?? 0
}

async function limpiarMidsAntiguos(dias = 2) {
  const [res] = await pool.query(
    'DELETE FROM ig_mids_procesados WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)', [dias]
  )
  if (res.affectedRows) console.log(`[db] limpieza mids: ${res.affectedRows} eliminados`)
}

// ── Métricas ──────────────────────────────────────────────────────────────────

async function registrarEvento(psid, tipo, detalle = null) {
  await pool.query(
    'INSERT INTO ig_eventos (psid, tipo, detalle) VALUES (?, ?, ?)',
    [psid ?? null, tipo, detalle ? String(detalle).substring(0, 255) : null]
  )
}

async function getMetricas(dias = 30) {
  const [totales] = await pool.query(
    `SELECT tipo, COUNT(*) AS n FROM ig_eventos
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY tipo`,
    [dias]
  )
  const [topProductos] = await pool.query(
    `SELECT detalle AS nombre, COUNT(*) AS veces FROM ig_eventos
     WHERE tipo = 'producto_visto' AND detalle IS NOT NULL
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY detalle ORDER BY veces DESC LIMIT 10`,
    [dias]
  )
  const [topBusquedas] = await pool.query(
    `SELECT detalle AS termino, COUNT(*) AS veces FROM ig_eventos
     WHERE tipo = 'busqueda' AND detalle IS NOT NULL
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY detalle ORDER BY veces DESC LIMIT 10`,
    [dias]
  )
  const [clientes] = await pool.query(
    `SELECT COUNT(DISTINCT psid) AS n FROM ig_eventos
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dias]
  )

  const totalesObj = {}
  for (const r of totales) totalesObj[r.tipo] = r.n
  const conversaciones = totalesObj.conversacion ?? 0
  const pedidos        = totalesObj.pedido ?? 0

  return {
    dias,
    clientes_unicos: clientes[0].n,
    totales: totalesObj,
    tasa_conversion: conversaciones ? +(pedidos / conversaciones * 100).toFixed(1) : 0,
    top_productos: topProductos,
    top_busquedas: topBusquedas,
    comentarios: await getEmbudoComentarios(dias).catch(e => ({ error: e.message })),
  }
}

// Embudo de los comentarios (modo solo comentarios): cuántos llegaron, cuántos se
// respondieron, a cuántos se les escribió al interno, cuántos contestaron ese DM y cuántos
// terminaron en tarjeta de Redes. La venta en sí vive en el sistema de ventas (las órdenes
// no guardan de qué tarjeta vienen), así que aquí el embudo llega hasta la tarjeta.
// "Contestaron" se mide por el id del comentario; si Meta usara otro id para el DM (ver
// el evento comentario_id_distinto), ese cliente no se cuenta aquí.
async function getEmbudoComentarios(dias = 30) {
  const [[t]] = await pool.query(
    `SELECT COUNT(*) AS recibidos,
            SUM(estado = 'hecho')    AS respondidos,
            SUM(dm_enviado = 1)      AS con_dm,
            SUM(estado = 'fallido')  AS fallidos,
            SUM(estado IN ('pendiente', 'procesando')) AS en_bandeja
     FROM ig_comentarios_cola WHERE creado > NOW() - INTERVAL ? DAY`, [dias]
  )
  const [[c]] = await pool.query(
    `SELECT COUNT(DISTINCT q.usuario_id) AS contestaron
     FROM ig_comentarios_cola q
     WHERE q.dm_enviado = 1 AND q.creado > NOW() - INTERVAL ? DAY
       AND EXISTS (SELECT 1 FROM ig_conversaciones m
                   WHERE m.instagram_psid = q.usuario_id AND m.role = 'user'
                     AND m.created_at > q.creado AND m.content NOT LIKE '[Comentó%')`, [dias]
  )
  const [[tarjetas]] = await pool.query(
    `SELECT COUNT(DISTINCT psid) AS n FROM ig_eventos
     WHERE tipo = 'transferencia' AND detalle LIKE 'dm (modo solo comentarios)%'
       AND created_at > NOW() - INTERVAL ? DAY`, [dias]
  ).catch(() => [[{ n: null }]])
  const [omitidos] = await pool.query(
    `SELECT motivo, COUNT(*) AS n FROM ig_comentarios_cola
     WHERE estado = 'omitido' AND creado > NOW() - INTERVAL ? DAY
     GROUP BY motivo ORDER BY n DESC LIMIT 10`, [dias]
  )
  const [[desc]] = await pool.query(
    `SELECT COUNT(*) AS n FROM ig_eventos
     WHERE tipo = 'comentario_texto_descartado' AND created_at > NOW() - INTERVAL ? DAY`, [dias]
  ).catch(() => [[{ n: null }]])
  const num = v => Number(v ?? 0)
  const conDm = num(t.con_dm)
  return {
    recibidos: num(t.recibidos),
    respondidos: num(t.respondidos),
    con_dm: conDm,
    contestaron_el_dm: num(c.contestaron),
    tasa_respuesta_dm: conDm ? +(num(c.contestaron) / conDm * 100).toFixed(1) : 0,
    tarjetas_en_redes: tarjetas.n,
    fallidos: num(t.fallidos),
    en_bandeja: num(t.en_bandeja),
    omitidos_por_motivo: omitidos.map(o => ({ motivo: o.motivo ?? '—', n: num(o.n) })),
    textos_ia_descartados: desc.n,
  }
}

// true si el comentario es nuevo (hay que responderlo), false si ya se respondió.
async function registrarComentario(commentId) {
  try {
    await pool.query('INSERT INTO ig_comentarios_respondidos (comment_id) VALUES (?)', [commentId])
    return true
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return false
    console.error('[db] registrarComentario falló:', e.message)
    return false // ante la duda, NO responder de nuevo (evita spam público)
  }
}

// ── Bandeja de comentarios (modo solo comentarios) ────────────────────────────
// El webhook guarda aquí cada comentario y un worker lo atiende después (con un retraso
// humano). Antes se marcaba "respondido" ANTES de enviar nada y a Meta ya se le había
// contestado 200: si Render reiniciaba o fallaba un envío en medio, el comentario quedaba
// sin respuesta para siempre. Aquí cada paso queda anotado (progreso) y lo que falla se
// reintenta. Las filas también sirven para los límites (un DM por persona y publicación,
// tope diario y por hora).

// true si el comentario es nuevo; false si ya estaba (Meta reentrega eventos).
async function encolarComentario({ commentId, usuarioId, mediaId, datos, retrasoSeg = 0 }) {
  const [r] = await pool.query(
    `INSERT IGNORE INTO ig_comentarios_cola (comment_id, usuario_id, media_id, datos, proximo)
     VALUES (?, ?, ?, ?, NOW() + INTERVAL ? SECOND)`,
    [commentId, usuarioId, mediaId, JSON.stringify(datos), Math.max(0, Math.round(retrasoSeg))]
  )
  return r.affectedRows === 1
}

// Los que ya toca atender, reservados para este proceso. Un "procesando" de hace más de 5
// minutos es de un proceso que murió a mitad de camino (redeploy): vuelve a la fila.
async function tomarComentariosListos(limite = 5) {
  await pool.query(
    `UPDATE ig_comentarios_cola SET estado = 'pendiente'
     WHERE estado = 'procesando' AND actualizado < NOW() - INTERVAL 5 MINUTE`
  )
  const [filas] = await pool.query(
    `SELECT comment_id, datos, progreso, intentos FROM ig_comentarios_cola
     WHERE estado = 'pendiente' AND proximo <= NOW() ORDER BY proximo LIMIT ?`,
    [limite]
  )
  const tomadas = []
  for (const f of filas) {
    const [r] = await pool.query(
      `UPDATE ig_comentarios_cola SET estado = 'procesando' WHERE comment_id = ? AND estado = 'pendiente'`,
      [f.comment_id]
    )
    if (r.affectedRows !== 1) continue
    const leer = v => { try { return typeof v === 'string' ? JSON.parse(v) : (v ?? null) } catch { return null } }
    tomadas.push({ commentId: f.comment_id, datos: leer(f.datos), progreso: leer(f.progreso) ?? {}, intentos: f.intentos })
  }
  return tomadas
}

async function guardarProgresoComentario(commentId, progreso, { dmEnviado = false } = {}) {
  await pool.query(
    `UPDATE ig_comentarios_cola SET progreso = ?${dmEnviado ? ', dm_enviado = 1' : ''} WHERE comment_id = ?`,
    [JSON.stringify(progreso), commentId]
  )
}

// estado: 'hecho' | 'omitido' | 'fallido'
async function terminarComentario(commentId, estado, motivo = null) {
  await pool.query(
    `UPDATE ig_comentarios_cola SET estado = ?, motivo = ? WHERE comment_id = ?`,
    [estado, motivo ? String(motivo).slice(0, 200) : null, commentId]
  )
}

async function reintentarComentario(commentId, segundos, motivo = null) {
  await pool.query(
    `UPDATE ig_comentarios_cola
     SET estado = 'pendiente', intentos = intentos + 1, proximo = NOW() + INTERVAL ? SECOND, motivo = ?
     WHERE comment_id = ?`,
    [Math.max(1, Math.round(segundos)), motivo ? String(motivo).slice(0, 200) : null, commentId]
  )
}

// Para los límites. Cuentan lo que de verdad pasó (dm_enviado), no lo que se intentó.
// `minutos` (si viene) manda sobre `horas`: "¿le escribimos hace menos de 10 minutos?".
async function contarDmsComentarios({ usuarioId = null, horas = 24, minutos = null } = {}) {
  const [cantidad, unidad] = minutos ? [Math.round(minutos), 'MINUTE'] : [horas, 'HOUR']
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS n FROM ig_comentarios_cola
     WHERE dm_enviado = 1 AND creado > NOW() - INTERVAL ? ${unidad}${usuarioId ? ' AND usuario_id = ?' : ''}`,
    usuarioId ? [cantidad, usuarioId] : [cantidad]
  )
  return Number(rows[0]?.n ?? 0)
}

async function yaTieneDmEnPublicacion(usuarioId, mediaId) {
  if (!usuarioId || !mediaId) return false
  const [rows] = await pool.query(
    `SELECT 1 FROM ig_comentarios_cola
     WHERE usuario_id = ? AND media_id = ? AND dm_enviado = 1 AND creado > NOW() - INTERVAL 30 DAY LIMIT 1`,
    [usuarioId, mediaId]
  )
  return rows.length > 0
}

// Cuántos comentarios suyos se atendieron en las últimas horas (contra el spam: cada uno
// cuesta una llamada al modelo).
async function contarComentariosUsuario(usuarioId, horas = 24) {
  if (!usuarioId) return 0
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS n FROM ig_comentarios_cola
     WHERE usuario_id = ? AND estado IN ('hecho', 'procesando') AND creado > NOW() - INTERVAL ? HOUR`,
    [usuarioId, horas]
  )
  return Number(rows[0]?.n ?? 0)
}

async function purgarComentarios(dias = 60) {
  await pool.query('DELETE FROM ig_comentarios_cola WHERE creado < NOW() - INTERVAL ? DAY', [dias])
  await pool.query('DELETE FROM ig_comentarios_respondidos WHERE created_at < NOW() - INTERVAL ? DAY', [dias])
}

// Cuándo se le escribió por última vez al interno a raíz de un comentario (o null).
async function getUltimoDmComentario(usuarioId) {
  const [rows] = await pool.query('SELECT ultimo FROM ig_comentarios_dm WHERE usuario_id = ?', [usuarioId])
  return rows[0]?.ultimo ?? null
}

async function registrarDmComentario(usuarioId) {
  await pool.query(
    `INSERT INTO ig_comentarios_dm (usuario_id, ultimo) VALUES (?, NOW())
     ON DUPLICATE KEY UPDATE ultimo = NOW(), veces = veces + 1`,
    [usuarioId]
  )
}

// Últimas citas del cliente, para que la IA pueda responder "¿a qué hora quedó mi
// visita?" aunque el historial de conversación ya se haya limpiado por inactividad.
async function getCitasRecientes(psid, limite = 3) {
  try {
    const [rows] = await pool.query(
      `SELECT id, nombre, dia, hora, ubicacion, razon, estado
       FROM citas_agentes WHERE telefono = ? ORDER BY created_at DESC LIMIT ?`,
      [igTel(psid), limite]
    )
    return rows
  } catch (e) {
    console.warn('[db] no se pudieron leer las citas:', e.message)
    return []
  }
}

// ── Cola de notificaciones pendientes ────────────────────────────────────────

async function encolarNotificacion(psid, tipo, payload, retrasoSegundos = 60) {
  await pool.query(
    `INSERT INTO ig_notificaciones_pendientes (psid, tipo, payload, proximo_envio)
     VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))`,
    [psid, tipo, JSON.stringify(payload), retrasoSegundos]
  )
}

async function getNotificacionesPendientes(limite = 10) {
  const [rows] = await pool.query(
    `SELECT id, psid, tipo, payload, intentos FROM ig_notificaciones_pendientes
     WHERE proximo_envio <= NOW() ORDER BY proximo_envio ASC LIMIT ?`,
    [limite]
  )
  return rows.map(r => ({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload }))
}

async function eliminarNotificacion(id) {
  await pool.query('DELETE FROM ig_notificaciones_pendientes WHERE id = ?', [id])
}

// Backoff exponencial entre reintentos: 2, 4, 8, 16... minutos.
async function reprogramarNotificacion(id, intentos, error) {
  const minutos = Math.min(2 ** intentos, 120)
  await pool.query(
    `UPDATE ig_notificaciones_pendientes
     SET intentos = ?, ultimo_error = ?, proximo_envio = DATE_ADD(NOW(), INTERVAL ? MINUTE)
     WHERE id = ?`,
    [intentos, String(error).substring(0, 500), minutos, id]
  )
}

// ── Hash de imágenes de productos ────────────────────────────────────────────

async function getHashesProductos() {
  const [rows] = await pool.query(
    'SELECT producto_nombre, imagen_url, hash FROM producto_imagen_hash'
  )
  return rows
}

async function upsertHashProducto(nombre, imagenUrl, hash) {
  await pool.query(
    `INSERT INTO producto_imagen_hash (producto_nombre, imagen_url, hash) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE imagen_url = VALUES(imagen_url), hash = VALUES(hash)`,
    [nombre, imagenUrl, hash]
  )
}

// ── Interno ───────────────────────────────────────────────────────────────────

async function _clienteId(psid) {
  const [rows] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ? LIMIT 1', [igTel(psid)]
  )
  return rows[0]?.id ?? null
}

module.exports = {
  runMigrations,
  getOrCreateClienteByPsid,
  actualizarInteraccion,
  minutosDesdeUltimaInteraccion,
  getEstado,
  setEstado,
  getUltimoProducto,
  setUltimoProducto,
  setUltimosMostrados,
  getUltimosMostrados,
  limpiarEstado,
  debeEsperarAsesor,
  tomadaPorAsesor,
  solicitudAsesorPendiente,
  conversacionAbiertaEnRedes,
  asesorAtendiendo,
  marcarTransferido,
  marcarAsesorHumano,
  getAsesorHumano,
  liberarAsesorHumano,
  guardarPedido,
  guardarCita,
  existeCitaPendiente,
  getCitasVigentes,
  cancelarCita,
  getCitasRecientes,
  registrarMid,
  limpiarMidsAntiguos,
  getPerfil,
  setPerfil,
  getResumenConversacion,
  setResumenConversacion,
  programarSeguimiento,
  getSeguimientosPendientes,
  marcarSeguimiento,
  posponerSeguimiento,
  cancelarSeguimientos,
  ultimaActividadClientes,
  resumenSemana,
  contarConversacionesRecientes,
  contarNotificacionesAtascadas,
  registrarComentario,
  getUltimoDmComentario,
  registrarDmComentario,
  encolarComentario, tomarComentariosListos, guardarProgresoComentario, terminarComentario,
  reintentarComentario, contarDmsComentarios, yaTieneDmEnPublicacion, contarComentariosUsuario,
  purgarComentarios, getEmbudoComentarios,
  registrarEvento,
  getMetricas,
  encolarNotificacion,
  getNotificacionesPendientes,
  eliminarNotificacion,
  reprogramarNotificacion,
  getHistorial,
  guardarMensaje,
  limpiarHistorialAntiguo,
  getInventario,
  getCatalogos,
  pool,
  registrarGasto, getGastoHoy, limpiarGastoAntiguo, contarPedidosRecientes,
  eliminarCatalogosDescuento,
  consultarStock,
  historiasGuardadas, guardarHistoria, getHistoria, purgarHistorias,
  registrarMensajeEnviado, getMensajeEnviado, purgarMensajesEnviados,
  getTokenGuardado, guardarToken,
  getHashesProductos,
  upsertHashProducto,
}
