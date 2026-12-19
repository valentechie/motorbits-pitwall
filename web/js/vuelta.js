// Lógica del panel, sin DOM: de la lista de sobres que manda el puente saca las
// vueltas, sus búsquedas, los PING perdidos y los avisos. Se prueba con node --test.
//
// Un sobre es { n, recibido_en (ms epoch), topic, raw, valido, errores, msg }.
//
// Los tiempos de una vuelta (t) van en segundos del RELOJ DEL COCHE desde START_LAP.
// Los PING y el END_LAP traen su time: son anclas (hora de recepción -> time).
// Los demás mensajes se colocan interpolando entre anclas. Con el coche real la
// pendiente es ≈ 1 y esto solo quita el retraso de red; con el simulador acelerado
// (--velocidad 4) la vuelta se ve igual que a velocidad real.

import { PING_PERIOD_MS, LINE_TOLERANCE_MS, MAX_TIME_MS } from './config.js';

// Reglas propias del panel (no son constantes del coche)
export const GRACIA_VISIBLE_MS = 2000;            // tras END_LAP se espera VISIBLE_LINE este tiempo
export const MARGEN_PING_MS = 1000;               // un PING se da por perdido 1 s después de su hora
export const SILENCIO_MS = 3 * PING_PERIOD_MS;    // vuelta en curso sin ningún mensaje: el coche calla
const MARGEN_MAX_TIME_MS = 500;                   // holgura antes de decir que se agotó MAX_TIME

const TOL = LINE_TOLERANCE_MS / 1000;
const MAX_TIME = MAX_TIME_MS / 1000;
const PING = PING_PERIOD_MS / 1000;

// ---------------------------------------------------------------- reparto en vueltas

function nuevaVuelta(sobre, num) {
  const info = sobre.vuelta || {};  // lo añade el puente al START_LAP: id, num del día, kp, kd, origen
  return {
    num: info.num ?? num,
    id: info.id ?? null,
    kp: info.kp ?? null,
    kd: info.kd ?? null,
    origen: info.origen ?? null,
    inicio: sobre.recibido_en,      // ms epoch
    sobres: [],
    invalidos: [],
    pings: [],                      // { t, time, sobre }
    perdidas: [],                   // { lost, ini, fin, found } en s (null si no llegó)
    obstaculo: null,                // { t, distance }
    end: null,                      // sobre del END_LAP
    tiempo: null,                   // s, del campo time del END_LAP
    visible: null,                  // % del VISIBLE_LINE
    interrumpida: false,            // llegó otro START_LAP sin END_LAP
  };
}

function anadir(v, s) {
  v.sobres.push(s);
  if (!s.valido) {
    v.invalidos.push(s);
    return;
  }
  const m = s.msg;
  const t = s.recibido_en;  // se pasa al reloj del coche en completar()
  const ultima = v.perdidas[v.perdidas.length - 1];
  switch (m.action) {
    case 'PING':
      v.pings.push({ recibido: t, time: m.time, sobre: s });
      break;
    case 'LINE_LOST':
      v.perdidas.push({ lost: t, ini: null, fin: null, found: null });
      break;
    case 'INIT_LINE_SEARCH':
      if (ultima && ultima.ini === null) ultima.ini = t;
      else v.perdidas.push({ lost: null, ini: t, fin: null, found: null });
      break;
    case 'STOP_LINE_SEARCH':
      if (ultima && ultima.ini !== null && ultima.fin === null) ultima.fin = t;
      break;
    case 'LINE_FOUND':
      if (ultima && ultima.found === null) ultima.found = t;
      break;
    case 'OBSTACLE_DETECTED':
      v.obstaculo = { recibido: t, distance: m.distance };
      break;
    case 'END_LAP':
      v.end = s;
      v.tiempo = m.time / 1000;
      break;
    case 'VISIBLE_LINE':
      v.visible = m.value;
      break;
  }
}

/** Reparte los sobres en bloques: vueltas (desde un START_LAP válido) y mensajes fuera de vuelta. */
export function repartir(sobres) {
  const vueltas = [];
  const bloques = [];
  let actual = null;
  let fuera = null;

  for (const s of sobres) {
    const accion = s.valido ? s.msg.action : null;

    // tras END_LAP solo se acepta VISIBLE_LINE, y solo durante la gracia
    if (actual && actual.end) {
      const pasado = s.recibido_en - actual.end.recibido_en;
      if (actual.visible !== null || pasado > GRACIA_VISIBLE_MS || accion !== 'VISIBLE_LINE') actual = null;
    }

    if (accion === 'START_LAP') {
      if (actual) actual.interrumpida = true;
      actual = nuevaVuelta(s, vueltas.length + 1);
      vueltas.push(actual);
      bloques.push({ tipo: 'vuelta', vuelta: actual });
      fuera = null;
      anadir(actual, s);
      continue;
    }

    if (actual) {
      anadir(actual, s);
    } else {
      if (!fuera) {
        fuera = { tipo: 'fuera', sobres: [] };
        bloques.push(fuera);
      }
      fuera.sobres.push(s);
    }
  }
  return { vueltas, bloques };
}

// ---------------------------------------------------------------- cálculos por vuelta

/** Reloj del coche: de hora de recepción (ms epoch) a s desde START_LAP, y al revés. */
function reloj(v) {
  const anclas = [{ r: v.inicio, c: 0 }];
  const candidatas = [...v.pings.map(p => ({ r: p.recibido, c: p.time }))];
  if (v.end) candidatas.push({ r: v.end.recibido_en, c: v.end.msg.time });
  candidatas.sort((a, b) => a.r - b.r);
  for (const a of candidatas) {
    const u = anclas[anclas.length - 1];
    if (a.r > u.r && a.c > u.c) anclas.push(a);  // solo anclas que avanzan en los dos relojes
  }
  const u = anclas[anclas.length - 1];
  // pendiente media (ms del coche por ms recibidos); con menos de 0,5 s de datos se supone 1
  const pendiente = u.r - v.inicio > 500 ? u.c / (u.r - v.inicio) : 1;

  const aCoche = (ms) => {
    if (ms <= v.inicio) return (ms - v.inicio) * pendiente / 1000;
    for (let i = 1; i < anclas.length; i++) {
      const a = anclas[i - 1], b = anclas[i];
      if (ms <= b.r) return (a.c + (ms - a.r) * (b.c - a.c) / (b.r - a.r)) / 1000;
    }
    return (u.c + (ms - u.r) * pendiente) / 1000;
  };
  const aPared = (t) => {
    const c = t * 1000;
    for (let i = 1; i < anclas.length; i++) {
      const a = anclas[i - 1], b = anclas[i];
      if (c <= b.c) return a.r + (c - a.c) * (b.r - a.r) / (b.c - a.c);
    }
    return u.r + (c - u.c) / pendiente;
  };
  return { aCoche, aPared, pendiente };
}

function completar(v, ahora, esUltima) {
  const { aCoche, aPared, pendiente } = reloj(v);
  v.t = aCoche;            // vistas: «+t» de cada mensaje
  v.aPared = aPared;       // vistas: hora aproximada de un instante de la vuelta
  v.pendiente = pendiente;
  for (const p of v.perdidas) {
    for (const k of ['lost', 'ini', 'fin', 'found']) if (p[k] !== null) p[k] = aCoche(p[k]);
  }
  for (const p of v.pings) p.t = p.time / 1000;
  if (v.obstaculo) v.obstaculo.t = aCoche(v.obstaculo.recibido);

  const ultimoMsg = v.sobres[v.sobres.length - 1].recibido_en;
  const abierta = v.perdidas.find(p => p.fin === null && (p.ini !== null || p.lost !== null)) || null;
  const sinLineaDesde = p => (p.lost ?? p.ini) - TOL;

  // hasta dónde llega lo que sabemos de la vuelta (ms epoch)
  const referencia = esUltima && !v.interrumpida ? ahora : ultimoMsg;

  if (v.end) {
    v.estado = 'terminada';
  } else if (abierta && aCoche(referencia) - sinLineaDesde(abierta) > MAX_TIME + MARGEN_MAX_TIME_MS / 1000) {
    v.estado = 'max_time';
    v.parada = sinLineaDesde(abierta) + MAX_TIME;
  } else if (v.interrumpida) {
    v.estado = 'sin_end_lap';
  } else if (esUltima && ahora - ultimoMsg > SILENCIO_MS) {
    v.estado = 'silencio';
  } else {
    v.estado = 'en_curso';
  }

  const tUltimo = aCoche(ultimoMsg);
  if (v.estado === 'terminada') v.fin = Math.max(v.tiempo, tUltimo);
  else if (v.estado === 'en_curso') v.fin = Math.max(aCoche(ahora), tUltimo);
  else v.fin = Math.max(tUltimo, v.parada ?? 0);

  // duración que se enseña en el cronómetro (null: no hay tiempo de vuelta)
  if (v.estado === 'terminada') v.duracion = v.tiempo;
  else if (v.estado === 'en_curso') v.duracion = v.fin;
  else if (v.estado === 'max_time') v.duracion = v.parada;
  else v.duracion = null;

  // búsquedas: ini -> fin (lo que cuentan INIT/STOP) y desde la primera lectura sin línea (MAX_TIME)
  v.busquedas = v.perdidas.filter(p => p.ini !== null || p.lost !== null).map((p, i) => {
    const ini = p.ini ?? p.lost;
    let fin = p.fin;
    if (fin === null) {
      if (v.estado === 'max_time' && p === abierta) fin = v.parada;
      else if (v.estado === 'en_curso' && p === abierta) fin = v.fin;
    }
    const desde = sinLineaDesde(p);
    return {
      num: i + 1,
      lost: p.lost, ini, fin,
      abierta: p.fin === null,
      tolerancia: ini - desde,                       // ≈ LINE_TOLERANCE + (INIT - LOST)
      dur: fin === null ? null : fin - ini,          // INIT -> STOP
      total: fin === null ? null : fin - desde,      // lo que compara el coche con MAX_TIME
      desde,
    };
  });
  v.tiempoBuscando = v.busquedas.reduce((a, b) => a + (b.dur ?? 0), 0);
  v.tiempoTolerancia = v.busquedas.reduce((a, b) => a + b.tolerancia, 0);
  v.peorBusqueda = v.busquedas.reduce((a, b) => Math.max(a, b.total ?? 0), 0);

  // PING: el k-ésimo debería llevar time ≈ k · 4000
  const recibidos = new Set(v.pings.map(p => Math.round(p.time / PING_PERIOD_MS)));
  let hastaMs;  // hasta qué time (ms del coche) se esperan PING
  if (v.estado === 'terminada') hastaMs = v.tiempo * 1000 - 10;
  else if (v.estado === 'en_curso') hastaMs = aCoche(ahora) * 1000 - MARGEN_PING_MS;
  else hastaMs = Math.max(0, ...v.pings.map(p => p.time));
  const esperados = hastaMs < 0 ? 0 : Math.floor(hastaMs / PING_PERIOD_MS) + 1;
  v.pingsEsperados = Math.max(esperados, recibidos.size);
  v.pingsPerdidos = [];
  for (let k = 0; k < esperados; k++) {
    if (!recibidos.has(k)) v.pingsPerdidos.push({ slot: k, t: k * PING });
  }
  const ordenados = [...v.pings].sort((a, b) => a.time - b.time);
  v.intervalos = ordenados.slice(1).map((p, i) => (p.time - ordenados[i].time) / 1000);

  v.validos = v.sobres.length - v.invalidos.length;
  v.ultimoMsg = ultimoMsg;
  return v;
}

// ---------------------------------------------------------------- avisos

const fmt = (x, d = 3) => x.toFixed(d).replace('.', ',');

function avisosDe(vueltas, bloques, ahora) {
  const avisos = [];
  const add = (nivel, hora, titulo, texto) => avisos.push({ nivel, hora, titulo, texto });

  for (const b of bloques) {
    if (b.tipo !== 'fuera') continue;
    for (const s of b.sobres) {
      if (!s.valido && s.msg === null) {
        const corto = s.raw.length > 40 ? s.raw.slice(0, 40) + '…' : s.raw;
        add('media', s.recibido_en, 'Payload descartado.',
            `«${corto}» ${s.errores[0]} y no se asigna a ninguna vuelta.`);
      } else if (!s.valido) {
        const accion = typeof s.msg.action === 'string' ? s.msg.action : 'Mensaje';
        const extra = accion === 'START_LAP' ? ' y no abrió ninguna vuelta' : '';
        add('media', s.recibido_en, `${accion} inválido.`, `${s.errores.join('; ')}${extra}.`);
      } else {
        add('media', s.recibido_en, `${s.msg.action} fuera de vuelta.`,
            'Llegó sin ninguna vuelta abierta (falta su START_LAP o ya había terminado).');
      }
    }
  }

  for (const v of vueltas) {
    for (const s of v.invalidos) {
      add('media', s.recibido_en, `Mensaje inválido en la vuelta ${v.num}.`, s.errores.join('; ') + '.');
    }
    for (const p of v.pingsPerdidos) {
      const siguiente = v.pings.filter(x => x.time > p.slot * PING_PERIOD_MS).sort((a, b) => a.time - b.time)[0];
      const anterior = v.pings.filter(x => x.time < p.slot * PING_PERIOD_MS).sort((a, b) => b.time - a.time)[0];
      let texto = `Tocaba hacia los ${fmt(p.t, 0)} s`;
      if (siguiente) {
        texto += `; el siguiente llegó a los ${fmt(siguiente.time / 1000)} s`;
        if (anterior) texto += `, ${fmt((siguiente.time - anterior.time) / 1000, 2)} s después del anterior`;
      }
      add('alta', v.aPared(p.t + MARGEN_PING_MS / 1000), `PING perdido en la vuelta ${v.num}.`, texto + '.');
    }
    if (v.estado === 'max_time') {
      add('alta', v.aPared(v.parada), `Vuelta ${v.num} sin END_LAP.`,
          `Más de ${fmt(MAX_TIME, 0)} s sin línea y sin STOP_LINE_SEARCH: el coche ha parado por MAX_TIME ` +
          `a los ${fmt(v.parada, 1)} s y la vuelta queda abierta.`);
    } else if (v.estado === 'sin_end_lap') {
      add('alta', v.ultimoMsg, `Vuelta ${v.num} sin END_LAP.`,
          `Empezó la vuelta ${v.num + 1} sin que llegara el END_LAP de esta.`);
    } else if (v.estado === 'silencio') {
      add('alta', v.ultimoMsg + SILENCIO_MS, `Vuelta ${v.num}: el coche no habla.`,
          `Sin mensajes desde hace ${fmt((ahora - v.ultimoMsg) / 1000, 0)} s; deberían llegar PING cada ${fmt(PING, 0)} s.`);
    }
    if (v.estado === 'terminada' && v.visible === null && ahora - v.end.recibido_en > GRACIA_VISIBLE_MS) {
      add('media', v.end.recibido_en + GRACIA_VISIBLE_MS, `Vuelta ${v.num} sin VISIBLE_LINE.`,
          'Llegó END_LAP pero no el porcentaje de línea visible.');
    }
    if (v.estado === 'terminada' && v.obstaculo === null) {
      add('media', v.end.recibido_en, `Vuelta ${v.num} sin OBSTACLE_DETECTED.`,
          'Llegó END_LAP sin la distancia del obstáculo.');
    }
  }
  return avisos.sort((a, b) => b.hora - a.hora);
}

// ---------------------------------------------------------------- entrada principal

/** Todo lo que pinta el panel, calculado a partir de los sobres y la hora actual (ms epoch). */
export function analizar(sobres, ahora) {
  const { vueltas, bloques } = repartir(sobres);
  vueltas.forEach((v, i) => completar(v, ahora, i === vueltas.length - 1));

  const terminadas = vueltas.filter(v => v.estado === 'terminada');
  const mejor = terminadas.reduce((a, v) => (a === null || v.tiempo < a.tiempo ? v : a), null);

  return {
    vueltas,
    bloques,
    avisos: avisosDe(vueltas, bloques, ahora),
    actual: vueltas[vueltas.length - 1] ?? null,
    mejor,
    ultimo: sobres[sobres.length - 1] ?? null,
    total: sobres.length,
    invalidos: sobres.filter(s => !s.valido).length,
  };
}

// ---------------------------------------------------------------- ajuste del PD (5b)

const ms = (x) => Math.round(x * 1000);  // comparar tiempos al milisegundo

/**
 * Agrupa las vueltas guardadas por combinación Kp/Kd y marca la mejor: menor tiempo
 * medio entre las que tienen al menos 2 vueltas completas; si empatan, menos pérdidas
 * medias; si aún empatan, se marcan todas como empatadas. No propone valores nuevos.
 */
export function agruparPD(resumenes, { incluirSimuladas = false } = {}) {
  const simuladas = resumenes.filter(v => v.origen === 'local').length;
  const usadas = resumenes.filter(v => incluirSimuladas || v.origen !== 'local');
  const sinPD = usadas.filter(v => v.kp === null || v.kd === null || v.kp === undefined || v.kd === undefined).length;

  const grupos = new Map();
  for (const v of usadas) {
    if (v.kp === null || v.kd === null || v.kp === undefined || v.kd === undefined) continue;
    const clave = `${v.kp}|${v.kd}`;
    if (!grupos.has(clave)) grupos.set(clave, { clave, kp: v.kp, kd: v.kd, lista: [] });
    grupos.get(clave).lista.push(v);
  }

  const combos = [...grupos.values()].map(g => {
    const completas = g.lista.filter(v => v.estado === 'terminada');
    const media = (f) => completas.length ? completas.reduce((a, v) => a + f(v), 0) / completas.length : null;
    return {
      clave: g.clave, kp: g.kp, kd: g.kd,
      vueltas: g.lista,
      completas: completas.length,
      incompletas: g.lista.length - completas.length,
      mejor: completas.length ? Math.min(...completas.map(v => v.tiempo)) : null,
      media: media(v => v.tiempo),
      perdidasMedias: media(v => v.perdidas),
      cumple: completas.length >= 2,
    };
  }).sort((a, b) => a.kp - b.kp || a.kd - b.kd);

  const candidatas = combos.filter(c => c.cumple);
  let mejores = [];
  if (candidatas.length) {
    const minMedia = Math.min(...candidatas.map(c => ms(c.media)));
    const porMedia = candidatas.filter(c => ms(c.media) === minMedia);
    const minPerdidas = Math.min(...porMedia.map(c => Math.round(c.perdidasMedias * 1000)));
    mejores = porMedia.filter(c => Math.round(c.perdidasMedias * 1000) === minPerdidas);
  }
  let estado = 'ok';
  if (!combos.length) estado = 'vacio';
  else if (!candidatas.length) estado = 'faltan';
  else if (mejores.length > 1) estado = 'empate';

  return { combos, mejores, estado, cumplen: candidatas.length, simuladas, incluirSimuladas, sinPD };
}
