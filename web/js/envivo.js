// Panel en vivo de solo lectura (GitHub Pages): escucha por MQTT sobre wss lo que
// el puente reenvía a un broker público (ver pitwall/reenvio.py) y llama a los
// mismos callbacks que el WebSocket del puente: alAbrir, alMensaje, alVuelta...
//
// Cualquiera puede publicar en un broker público, así que todo lo que llega se
// comprueba aquí y lo que no tiene la forma esperada se descarta sin pintarlo.
// El navegador nunca publica y no tiene credenciales.

export const BROKER_URL = 'wss://broker.hivemq.com:8884/mqtt';
export const TOPIC = 'motorbits/pitwall/26964da6ddcb138b';  // = RELAY_TOPIC en el .env del puente

const HOSTS_PUENTE = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BYTES = 256 * 1024;
const ESPERA_RELOJ_MS = 6000;   // la foto retenida espera como mucho esto a saber el desfase
const MUESTRAS_RELOJ = 10;
const PENDIENTES_MAX = 200;
export const GITHUB_SOLO_LECTURA = Object.freeze({ activo: false, repo: null, motivo: 'Panel de solo lectura.' });

/** ¿La página está fuera del puente (o se pide con ?envivo)? */
export function esModoLectura(loc) {
  if (new URLSearchParams(loc.search).has('envivo')) return true;
  return !HOSTS_PUENTE.has(loc.hostname);
}

// ---------------------------------------------------------------- forma de los datos

const esObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const esNum = (x) => typeof x === 'number' && Number.isFinite(x);
const esNumONull = (x) => x === null || esNum(x);
const esEnt = (x) => Number.isInteger(x);
const esTexto = (x, max = 2000) => typeof x === 'string' && x.length <= max;
const esTextoONull = (x, max) => x === null || esTexto(x, max);
const lista = (x, max, ok) => Array.isArray(x) && x.length <= max && x.every(ok);

// Las mismas reglas de tipos que schema/messages.schema.json
const ACCIONES = new Set(['START_LAP', 'END_LAP', 'OBSTACLE_DETECTED', 'LINE_LOST', 'PING',
  'INIT_LINE_SEARCH', 'STOP_LINE_SEARCH', 'LINE_FOUND', 'VISIBLE_LINE']);
const CAMPOS_MSG = { team_name: esTexto, id: esTexto, action: esTexto, time: esEnt, distance: esEnt, value: esNum };

function msgValido(m) {
  if (!esObj(m)) return false;
  for (const [k, v] of Object.entries(m)) {
    if (!Object.hasOwn(CAMPOS_MSG, k) || !CAMPOS_MSG[k](v)) return false;
  }
  return m.team_name === 'MotorBits' && m.id === '12' && ACCIONES.has(m.action);
}

const esMetaVuelta = (v) => esObj(v) && esTexto(v.id, 100) && esEnt(v.num)
  && esNumONull(v.kp) && esNumONull(v.kd) && esTexto(v.origen, 20);

export function esSobre(s) {
  return esObj(s) && s.tipo === 'mensaje' && esEnt(s.n) && s.n > 0 && esNum(s.recibido_en)
    && esTexto(s.topic, 200) && esTexto(s.raw, 4000) && typeof s.valido === 'boolean'
    && lista(s.errores, 50, (e) => esTexto(e, 500))
    && (s.valido ? s.errores.length === 0 && msgValido(s.msg) : (s.msg === null || esObj(s.msg)))
    && (s.vuelta === undefined || esMetaVuelta(s.vuelta));
}

const ESTADOS_MQTT = new Set(['conectando', 'conectado', 'desconectado']);
export function esEstado(e) {
  return esObj(e) && e.tipo === 'estado' && ESTADOS_MQTT.has(e.mqtt)
    && esTextoONull(e.topic, 200) && esTextoONull(e.error, 500);
}

const NUM_O_NULL = ['kp', 'kd', 'tiempo', 'parada', 'fin', 'buscando', 'tolerancia', 'peor_busqueda',
  'visible', 'obstaculo'];
const ENTEROS = ['num', 'perdidas', 'pings_recibidos', 'pings_esperados', 'mensajes', 'invalidos'];
const esBusqueda = (b) => esObj(b) && esNumONull(b.ini) && esNumONull(b.dur) && esNumONull(b.total);
const esAviso = (a) => esObj(a) && esTexto(a.nivel, 20) && esNum(a.hora) && esTexto(a.titulo, 300)
  && esTexto(a.texto, 1000);
// el enlace se pinta en un href: solo Issues de GitHub, nunca javascript: u otros esquemas
const esIssue = (i) => i === null || (esObj(i) && esTexto(i.url, 300) && i.url.startsWith('https://github.com/')
  && esEnt(i.numero) && esNum(i.fecha));

export function esResumen(v) {
  return esObj(v) && esTexto(v.id, 100) && esTexto(v.estado, 30) && esTexto(v.fecha, 20)
    && esTexto(v.origen, 20) && esNum(v.inicio)
    && NUM_O_NULL.every((k) => esNumONull(v[k])) && ENTEROS.every((k) => esEnt(v[k]))
    && lista(v.busquedas, 500, esBusqueda) && lista(v.pings_perdidos, 500, esNum)
    && lista(v.avisos, 200, esAviso) && esIssue(v.issue ?? null);
}

const esPd = (d) => esObj(d) && esNumONull(d.kp) && esNumONull(d.kd);

/** La foto …/hola con solo lo que tiene buena forma; null si ni el estado es válido. */
export function limpiarHola(d) {
  if (!esObj(d) || d.tipo !== 'hola' || !esEstado(d.estado)) return null;
  if (!Array.isArray(d.historial) || !Array.isArray(d.vueltas)) return null;
  return {
    tipo: 'hola',
    estado: { ...d.estado, broker: null },
    historial: d.historial.filter(esSobre),
    vueltas: d.vueltas.filter(esResumen),
    pd: esPd(d.pd) ? { kp: d.pd.kp, kd: d.pd.kd } : null,
    github: GITHUB_SOLO_LECTURA,
    sesion: esTexto(d.sesion, 40) ? d.sesion : null,
  };
}

// ---------------------------------------------------------------- reloj

// desfase = reloj del navegador − reloj del puente (+ latencia, siempre ≥ 0):
// el mínimo de las últimas muestras es la mejor estimación.
export function crearReloj() {
  const muestras = [];
  return {
    anotar(enviadoEn, ahora = Date.now()) {
      if (!esNum(enviadoEn)) return;
      muestras.push(ahora - enviadoEn);
      if (muestras.length > MUESTRAS_RELOJ) muestras.shift();
    },
    listo: () => muestras.length > 0,
    desfase: () => (muestras.length ? Math.min(...muestras) : 0),
  };
}

export const corregirSobre = (s, d) => (d ? { ...s, recibido_en: s.recibido_en + d } : s);

export function corregirVuelta(v, d) {
  if (!d) return v;
  return {
    ...v,
    inicio: v.inicio + d,
    avisos: v.avisos.map((a) => ({ ...a, hora: a.hora + d })),
    issue: v.issue ? { ...v.issue, fecha: v.issue.fecha + d } : v.issue,
  };
}

// ---------------------------------------------------------------- receptor

/**
 * Convierte lo que llega por MQTT en llamadas a los callbacks del panel.
 * recibir(sub, texto, retenido): sub es lo que va tras TOPIC/ (hola, ws, reloj, puente).
 * eventos.fotoAplicada() avisa para dejar de recibir fotos (ahorra datos);
 * eventos.pedirFoto() para volver a pedirla (el puente se ha reiniciado).
 * Cada arranque del puente tiene su «sesion»: no se mezclan fotos ni numeración de otra.
 */
export function crearReceptor(callbacks, { reloj = crearReloj(), eventos = {}, temporizador = setTimeout,
  cancelar = clearTimeout } = {}) {
  let abierto = false;
  let vivo = null;          // ¿el puente está online? (…/puente)
  let ultimoN = 0;
  let sesionViva = null;    // la del último mensaje en directo
  let sesionFoto = null;    // la de la foto aplicada
  let fotoEnEspera = null;
  let espera = null;
  let pendientes = [];      // …/ws que llegan mientras la foto espera al reloj

  // una foto retenida de un arranque anterior del puente no vale
  const caducada = (h) => sesionViva !== null && h.sesion !== sesionViva;

  function aplicarFoto(h) {
    if (espera) cancelar(espera);
    espera = null;
    fotoEnEspera = null;
    if (caducada(h)) return;  // seguimos suscritos: llegará la buena
    sesionFoto = h.sesion;
    const d = reloj.desfase();
    ultimoN = h.historial.reduce((m, s) => Math.max(m, s.n), 0);
    callbacks.alAbrir({
      ...h,
      historial: h.historial.map((s) => corregirSobre(s, d)),
      vueltas: h.vueltas.map((v) => corregirVuelta(v, d)),
    });
    abierto = true;
    if (vivo === false) callbacks.alCerrar();
    eventos.fotoAplicada?.();
    const atrasados = pendientes;
    pendientes = [];
    atrasados.forEach(ws);
  }

  function ws(d) {
    if (!esObj(d)) return;
    if (!abierto) {
      if (fotoEnEspera && pendientes.length < PENDIENTES_MAX) pendientes.push(d);
      return;
    }
    const desfase = reloj.desfase();
    if (d.tipo === 'mensaje') {
      if (!esSobre(d)) return;  // mal formado: no se pinta
      if (d.sesion === sesionFoto) {
        if (d.n <= ultimoN) return;  // repetido: ya venía en la foto
        ultimoN = d.n;
      }
      callbacks.alMensaje(corregirSobre(d, desfase));
    } else if (d.tipo === 'estado') {
      if (esEstado(d)) callbacks.alEstado({ ...d, broker: null });
    } else if (d.tipo === 'vuelta') {
      if (esResumen(d.vuelta)) callbacks.alVuelta(corregirVuelta(d.vuelta, desfase));
    } else if (d.tipo === 'pd') {
      if (esPd(d)) callbacks.alPd({ kp: d.kp, kd: d.kd });
    }
  }

  return {
    recibir(sub, texto, retenido = false, ahora = Date.now()) {
      if (typeof texto !== 'string' || texto.length > MAX_BYTES) return;
      if (sub === 'puente') {
        if (texto === 'offline') {
          vivo = false;
          if (abierto) callbacks.alCerrar();
        } else if (texto === 'online') {
          vivo = true;
          // en directo (no retenido) = el puente acaba de (re)conectarse: su numeración
          // puede empezar de nuevo, así que hace falta su foto nueva
          if (!retenido) eventos.pedirFoto?.();
        }
        return;
      }
      let d;
      try {
        d = JSON.parse(texto);
      } catch {
        return;
      }
      if (!esObj(d)) return;
      if (!retenido) {
        reloj.anotar(d.enviado_en, ahora);
        if (esTexto(d.sesion, 40) && d.sesion !== sesionViva) {
          sesionViva = d.sesion;
          if (abierto && sesionFoto !== sesionViva) eventos.pedirFoto?.();
        }
      }
      if (sub === 'reloj') {
        if (fotoEnEspera && reloj.listo()) aplicarFoto(fotoEnEspera);
      } else if (sub === 'hola') {
        const h = limpiarHola(d);
        if (!h || caducada(h)) return;
        if (retenido && !reloj.listo()) {
          fotoEnEspera = h;
          if (!espera) espera = temporizador(() => fotoEnEspera && aplicarFoto(fotoEnEspera), ESPERA_RELOJ_MS);
        } else {
          aplicarFoto(h);
        }
      } else if (sub === 'ws') {
        ws(d);
        if (fotoEnEspera && reloj.listo()) aplicarFoto(fotoEnEspera);
      }
    },
    desconectado() {
      abierto = false;
      callbacks.alCerrar();
    },
  };
}

// ---------------------------------------------------------------- conexión

export async function conectarEnVivo(callbacks) {
  let mqtt;
  try {
    mqtt = await import('mqtt');  // importmap de index.html: versión fija y con hash (SRI)
  } catch (e) {
    console.error('No se pudo cargar mqtt.js', e);
    callbacks.alEstado({ tipo: 'estado', mqtt: 'desconectado', broker: null, topic: null,
      error: 'No se pudo cargar mqtt.js.' });
    return;
  }

  const HOLA = `${TOPIC}/hola`;
  const cliente = mqtt.connect(BROKER_URL, {
    clientId: `pitwall-lector-${Math.random().toString(16).slice(2, 10)}`,
    clean: true,
    reconnectPeriod: 4000,
    connectTimeout: 10000,
  });
  const receptor = crearReceptor(callbacks, {
    eventos: {
      fotoAplicada: () => cliente.unsubscribe(HOLA),   // las siguientes llegan por …/ws
      pedirFoto: () => cliente.subscribe(HOLA, { qos: 1 }),  // suscribirse de nuevo reenvía la retenida
    },
  });

  cliente.on('connect', () => {
    cliente.subscribe([`${TOPIC}/puente`, `${TOPIC}/reloj`, `${TOPIC}/ws`, HOLA], { qos: 1 });
  });
  cliente.on('message', (topic, payload, paquete) => {
    if (!topic.startsWith(`${TOPIC}/`)) return;
    receptor.recibir(topic.slice(TOPIC.length + 1), payload.toString(), Boolean(paquete && paquete.retain));
  });
  cliente.on('close', () => receptor.desconectado());
}
