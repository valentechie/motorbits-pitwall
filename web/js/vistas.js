// Pinta el panel: convierte el resultado de analizar() en HTML para cada bloque.
// Todo texto que viene del coche o del broker pasa por esc().

import {
  PING_PERIOD_MS, MAX_TIME_MS, SLOW_DISTANCE_CM, STOP_DISTANCE_CM,
  OBSTACLE_CONFIRM, STOP_SETTLE_MS, ALCANCE_CM, LINE_TOLERANCE_MS,
} from './config.js';

const PING = PING_PERIOD_MS / 1000;
const MAX_TIME = MAX_TIME_MS / 1000;
const MAX_FILAS = 300;
const MAX_AVISOS = 50;

// ---------------------------------------------------------------- formato

export const esc = (x) => String(x).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Número con coma decimal y signo menos tipográfico: fmt(-0.912) -> "−0,912". */
export const fmt = (x, d = 3) => x.toFixed(d).replace('-', '−').replace('.', ',');

/** Miles con espacio fino: 16000 -> "16 000". */
const miles = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');

const dos = (n) => String(n).padStart(2, '0');
export function hora(ms, conMs = true) {
  const d = new Date(ms);
  const h = `${dos(d.getHours())}:${dos(d.getMinutes())}:${dos(d.getSeconds())}`;
  return conMs ? `${h}.${String(d.getMilliseconds()).padStart(3, '0')}` : h;
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
  'septiembre', 'octubre', 'noviembre', 'diciembre'];
const fecha = (ms) => { const d = new Date(ms); return `${d.getDate()} de ${MESES[d.getMonth()]}`; };

const num = (x) => `<span class="num">${x}</span>`;
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

function lista(partes) {
  if (partes.length <= 1) return partes.join('');
  return partes.slice(0, -1).join(', ') + ' y ' + partes[partes.length - 1];
}

/** Campos de un mensaje sin team_name, id ni action: "time 26418". */
export function datos(msg) {
  const extra = Object.entries(msg).filter(([k]) => !['team_name', 'id', 'action'].includes(k));
  return extra.length ? extra.map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : '—';
}

const ESTADOS = {
  en_curso: 'en curso',
  terminada: 'terminada',
  max_time: 'parada por MAX_TIME',
  sin_end_lap: 'sin END_LAP',
  silencio: 'sin noticias',
};

// ---------------------------------------------------------------- barra superior

export function conexion(conn, an, ahora) {
  let titulo;
  if (!conn.puente) titulo = 'Sin conexión con el puente';
  else if (conn.mqtt === 'conectado') titulo = 'Conectado';
  else if (conn.mqtt === 'desconectado') titulo = 'Sin conexión con el broker';
  else titulo = 'Conectando…';

  let ultimo = '<span>sin mensajes todavía</span>';
  if (an.ultimo) {
    const s = Math.max(0, Math.round((ahora - an.ultimo.recibido_en) / 1000));
    const hace = s < 60 ? `hace ${s} s` : s < 3600 ? `hace ${Math.floor(s / 60)} min` : '';
    ultimo = `<span>último mensaje ${num(hora(an.ultimo.recibido_en, false))}${hace ? ' · ' + hace : ''}</span>`;
  }
  const error = conn.puente && conn.error ? `<span>${esc(conn.error)}</span>` : '';
  return `<strong>${titulo}</strong>` +
    (conn.broker ? `<span>broker ${num(esc(conn.broker))}</span>` : '') +
    (conn.topic ? `<span>topic ${num(esc(conn.topic))}</span>` : '') +
    ultimo + error;
}

// ---------------------------------------------------------------- protagonista

function titular(an, ahora) {
  const v = an.actual;
  if (!v) {
    return {
      h1: '<b>Esperando al coche.</b> Todavía no ha llegado ningún START_LAP.',
      meta: `Sesión del ${fecha(ahora)} · esperando START_LAP de la vuelta 1`,
    };
  }
  const sig = `esperando START_LAP de la vuelta ${v.num + 1}`;
  const sesion = `Sesión del ${fecha(v.inicio)}`;
  switch (v.estado) {
    case 'en_curso':
      return { h1: `<b>Vuelta ${v.num}.</b> <span class="live">En curso.</span>`,
               meta: `${sesion} · empezó a las ${num(hora(v.inicio, false))}` };
    case 'terminada': {
      const m = an.mejor;
      const frase = m === v ? 'Mejor tiempo de la sesión.'
        : v.tiempo - m.tiempo < 0.0005 ? `Mismo tiempo que la vuelta ${m.num}, la mejor.`
        : `${fmt(v.tiempo - m.tiempo)} s más lenta que la vuelta ${m.num}.`;
      return { h1: `<b>Vuelta ${v.num}.</b> ${frase}`,
               meta: `${sesion} · terminada a las ${num(hora(v.end.recibido_en, false))} · ${sig}` };
    }
    case 'max_time':
      return { h1: `<b>Vuelta ${v.num}.</b> Parada por MAX_TIME, sin END_LAP.`,
               meta: `${sesion} · el coche paró a las ${num(hora(v.aPared(v.parada), false))} · ${sig}` };
    case 'silencio':
      return { h1: `<b>Vuelta ${v.num}.</b> Sin noticias del coche.`,
               meta: `${sesion} · último mensaje a las ${num(hora(v.ultimoMsg, false))}` };
    default:
      return { h1: `<b>Vuelta ${v.num}.</b> Sin END_LAP.`,
               meta: `${sesion} · empezó a las ${num(hora(v.inicio, false))}` };
  }
}

function tramos(v) {
  // [{clase, t, d, titulo, etiqueta}] de la barra «Estado»
  const res = [];
  const finEstado = v.estado === 'max_time' ? v.parada : v.fin;
  let cursor = 0;
  const seguir = (hasta, ultima) => {
    if (hasta - cursor < 0.001) return;
    const finSeguir = ultima && v.obstaculo ? v.obstaculo.t : hasta;
    res.push({
      clase: 's-on', t: cursor, d: hasta - cursor, etiqueta: finSeguir - cursor,
      titulo: `Siguiendo la línea: ${fmt(cursor)} → ${fmt(finSeguir)} s` +
        (ultima && v.obstaculo ? '; parado al detectar el obstáculo' : ''),
    });
  };
  for (const b of v.busquedas) {
    const desde = Math.max(cursor, b.desde);
    seguir(desde, false);
    res.push({ clase: 's-tol', t: desde, d: b.ini - desde,
               titulo: `Tolerancia (inferida): sin línea desde ≈${fmt(b.desde)} s; LINE_LOST a los ${fmt(b.lost ?? b.ini)} s` });
    const fin = b.fin ?? finEstado;
    res.push({ clase: 's-srch', t: b.ini, d: Math.max(0, fin - b.ini),
               titulo: `Búsqueda ${b.num}: INIT_LINE_SEARCH ${fmt(b.ini)} s → ` +
                 (b.abierta ? 'sin STOP_LINE_SEARCH' : `STOP_LINE_SEARCH ${fmt(b.fin)} s (${fmt(b.dur)} s)`) });
    cursor = fin;
  }
  seguir(finEstado, true);
  if (v.estado === 'max_time' && v.fin > v.parada) {
    res.push({ clase: 's-stop', t: v.parada, d: v.fin - v.parada,
               titulo: `Parado desde ${fmt(v.parada)} s; el ESP32 sigue mandando PING` });
  }
  return res;
}

// Etiquetas de la fila «Eventos» sin que se pisen: las más importantes primero
// (START_LAP, END_LAP o la parada, luego las búsquedas); la que no cabe se queda
// solo con su marca y el texto en el title. Ancho estimado de una etiqueta: 20 %.
function colocarEventos(v, dur) {
  const W = 0.2 * dur;
  const evs = [{ prio: 0, t: 0, html: `<b>START_LAP</b><span class="num">${hora(v.inicio)}</span>`,
                 titulo: `START_LAP ${hora(v.inicio)}` }];
  if (v.estado === 'terminada') {
    evs.push({ prio: 1, t: v.tiempo, html: `<b>END_LAP</b><span class="num">${hora(v.end.recibido_en)}</span>`,
               titulo: `END_LAP ${hora(v.end.recibido_en)}` });
  } else if (v.estado === 'max_time') {
    evs.push({ prio: 1, t: v.parada, html: `<b>Parada por MAX_TIME</b><span class="num">${hora(v.aPared(v.parada))}</span>`,
               titulo: `Parada por MAX_TIME a los ${fmt(v.parada)} s` });
  }
  for (const b of v.busquedas) {
    if (b.fin === null) {
      evs.push({ prio: 2, srch: true, t: b.ini, html: `<b>Búsqueda ${b.num} · abierta</b><span class="num">${fmt(b.ini)} →</span>`,
                 titulo: `Búsqueda ${b.num}: abierta desde ${fmt(b.ini)} s` });
    } else {
      evs.push({ prio: 2, srch: true, t: b.ini + b.dur / 2,
                 html: `<b>Búsqueda ${b.num} · ${fmt(b.dur)} s</b><span class="num">${fmt(b.ini)} → ${fmt(b.fin)}</span>`,
                 titulo: `Búsqueda ${b.num}: ${fmt(b.dur)} s, de ${fmt(b.ini)} a ${fmt(b.fin)} s` });
    }
  }
  const ocupados = [];
  for (const e of [...evs].sort((a, b) => a.prio - b.prio)) {
    let desde = e.t - W / 2;
    if (e.t < W / 2 || e.prio === 0) { e.alinear = 'start'; desde = e.t; }
    else if (e.t > dur - W / 2 || e.prio === 1) { e.alinear = 'end'; desde = e.t - W; }
    const hasta = desde + W;
    e.compacto = ocupados.some(([a, b]) => desde < b && hasta > a);
    if (!e.compacto) ocupados.push([desde, hasta]);
  }
  return evs.sort((a, b) => a.t - b.t);
}

function lineaDeTiempo(v) {
  const dur = Math.max(v.fin, 0.5);
  const st = (t, d) => `style="--t:${t.toFixed(3)}${d !== undefined ? `;--d:${Math.max(0, d).toFixed(3)}` : ''}"`;

  const rejilla = [];
  for (let t = 0; t < dur; t += PING) rejilla.push(`<i class="at" ${st(t)}></i>`);
  if (v.estado === 'terminada') rejilla.push(`<i class="at end" ${st(v.tiempo)}></i>`);

  const eventos = colocarEventos(v, dur).map(e => {
    const clase = `at ev${e.srch ? ' srch' : ''}${e.alinear ? ' ' + e.alinear : ''}`;
    const titulo = e.compacto ? ` title="${esc(e.titulo)}"` : '';
    const dentro = e.compacto ? `<span class="sr">${esc(e.titulo)}</span>` : e.html;
    return `<div class="${clase}" ${st(e.t, 0)}${titulo}>${dentro}</div>`;
  });

  const barra = tramos(v).map(x => {
    const dentro = x.clase === 's-on' && x.d / dur > 0.16
      ? `<span>Siguiendo la línea</span><span class="num">${fmt(x.etiqueta)} s</span>` : '';
    return `<div class="sp ${x.clase}" ${st(x.t, x.d)} title="${esc(x.titulo)}">${dentro}</div>`;
  }).join('');

  const pings = [
    ...v.pings.map(p => ({ t: p.t, html: `${p.time}`, clase: '' })),
    ...v.pingsPerdidos.map(p => ({ t: p.t, html: `≈${p.slot * PING_PERIOD_MS} perdido`, clase: ' lost',
                                   titulo: `No llegó el PING esperado hacia los ${miles(p.slot * PING_PERIOD_MS)} ms` })),
  ].sort((a, b) => a.t - b.t).map(p => {
    const primero = p.t / dur < 0.03 ? ' first' : p.t / dur > 0.95 ? ' last' : '';
    return `<div class="at pg${p.clase}${primero}" ${st(p.t)}${p.titulo ? ` title="${esc(p.titulo)}"` : ''}>${p.html}</div>`;
  }).join('');

  const paso = dur <= 30 ? 2 : dur <= 60 ? 5 : 10;
  const eje = [];
  for (let t = 0; t <= dur; t += paso) eje.push(`<span class="at${t > 0 && t / dur > 0.97 ? ' last' : ''}" ${st(t)}>${t}</span>`);

  const leyenda = [
    '<li><span class="sw on"></span>Siguiendo la línea</li>',
    `<li><span class="sw tol"></span>Tolerancia de ${LINE_TOLERANCE_MS} ms antes de LINE_LOST (inferida)</li>`,
    '<li><span class="sw srch"></span>Buscando: INIT → STOP_LINE_SEARCH</li>',
    v.estado === 'max_time' ? '<li><span class="sw stop"></span>Parado sin END_LAP</li>' : '',
    '<li><span class="sw tick"></span>PING recibido</li>',
    '<li><span class="sw lost"></span>PING perdido</li>',
    `<li><span class="sw grid"></span>Cada ${fmt(PING, 0)} s, PING esperado</li>`,
  ].join('');

  const resumen = `Línea de tiempo de la vuelta ${v.num}: ${fmt(v.fin)} s, ` +
    `${plural(v.busquedas.length, 'búsqueda', 'búsquedas')} de línea y ` +
    `${plural(v.pingsPerdidos.length, 'PING perdido', 'PING perdidos')}.`;

  return `
    <figure class="tl" style="--dur:${dur.toFixed(3)}" aria-label="${esc(resumen)}">
      <div class="tl-scroll"><div class="tl-in">
        <div class="tl-grid" aria-hidden="true">${rejilla.join('')}</div>
        <div class="tl-k k-ev" style="grid-row:1">Eventos</div>
        <div class="tl-tr" style="grid-row:1">${eventos.join('')}</div>
        <div class="tl-k" style="grid-row:2">Estado</div>
        <div class="tl-tr bar" style="grid-row:2">${barra}</div>
        <div class="tl-k k-ping" style="grid-row:3">PING<br>time (ms)</div>
        <div class="tl-tr" style="grid-row:3">${pings}</div>
        <div class="tl-k k-ax" style="grid-row:4">t (s)</div>
        <div class="tl-tr ax" style="grid-row:4" aria-hidden="true">${eje.join('')}</div>
      </div></div>
      <ul class="legend">${leyenda}</ul>
    </figure>`;
}

function cronometro(an) {
  const v = an.actual;
  const anteriores = an.vueltas.filter(x => x !== v && x.estado === 'terminada');
  const mejorAnterior = anteriores.reduce((a, x) => (a === null || x.tiempo < a.tiempo ? x : a), null);

  const valor = v.duracion === null
    ? '<p class="chrono-val none">sin END_LAP</p>'
    : `<p class="chrono-val" id="chrono-val">${fmt(v.duracion)}<small>s</small></p>`;

  let delta = '';
  if (v.estado === 'terminada' && mejorAnterior) {
    delta = `<p class="chrono-delta">${num(`${v.tiempo > mejorAnterior.tiempo ? '+' : ''}${fmt(v.tiempo - mejorAnterior.tiempo)} s`)} respecto a la vuelta ${mejorAnterior.num}</p>`;
  } else if (v.estado === 'terminada') {
    delta = '<p class="chrono-delta">Primera vuelta completa de la sesión.</p>';
  } else if (v.estado === 'en_curso' && mejorAnterior) {
    delta = `<p class="chrono-delta">Mejor hasta ahora: ${num(fmt(mejorAnterior.tiempo) + ' s')} (vuelta ${mejorAnterior.num})</p>`;
  } else if (v.estado === 'max_time') {
    delta = `<p class="chrono-delta">Hasta que paró: no cuenta como vuelta completa.</p>`;
  }

  const kv = [
    ['START_LAP', hora(v.inicio)],
    ['END_LAP', v.end ? `time ${v.end.msg.time}` : '—'],
    [mejorAnterior ? `Vuelta ${mejorAnterior.num}` : 'Mejor anterior', mejorAnterior ? `${fmt(mejorAnterior.tiempo)} s` : '—'],
    ['Estado', ESTADOS[v.estado]],
    ['PD de esta vuelta', v.kp === null || v.kd === null ? 'sin Kp/Kd' : `Kp ${v.kp} · Kd ${v.kd}`],
  ].map(([k, x]) => `<div><dt>${k}</dt><dd>${esc(x)}</dd></div>`).join('');

  const etiqueta = v.estado === 'en_curso' ? 'Tiempo de vuelta · en directo' : 'Tiempo de vuelta';
  return `<aside class="chrono" aria-label="Cronómetro">
      <div><p class="lbl">${etiqueta}</p>${valor}${delta}</div>
      <dl class="kv">${kv}</dl>
    </aside>`;
}

export function protagonista(an, ahora) {
  const { h1, meta } = titular(an, ahora);
  const cabecera = `<h1 class="duo" id="h-vuelta">${h1}</h1><p class="hero-meta">${meta}</p>`;
  if (!an.actual) return cabecera;
  return `${cabecera}<div class="stage">${lineaDeTiempo(an.actual)}${cronometro(an)}</div>`;
}

// ---------------------------------------------------------------- datos en directo

function celdaBusquedas(an) {
  const v = an.actual;
  const n = v.busquedas.length;
  const dur = Math.max(MAX_TIME + 0.6, ...v.busquedas.map(b => (b.total ?? 0) + 0.3));
  const base = v.duracion ?? v.fin;

  let nota = n === 0 ? 'Ninguna búsqueda en esta vuelta.'
    : `${num(fmt(base ? 100 * v.tiempoBuscando / base : 0, 1) + ' %')} de la vuelta en ` +
      `${plural(n, 'búsqueda', 'búsquedas')}, media ${num(fmt(v.tiempoBuscando / Math.max(1, v.busquedas.filter(b => b.dur !== null).length)) + ' s')}. ` +
      'Las barras miden desde la primera lectura sin línea, que es lo que cuenta MAX_TIME.';

  const filas = v.busquedas.map(b => {
    const srch = b.total === null ? 0 : b.total - b.tolerancia;
    const titulo = b.total === null ? 'Búsqueda abierta'
      : `${fmt(b.tolerancia)} s de tolerancia + ${fmt(b.dur)} s buscando = ${fmt(b.total)} s`;
    return `<div class="mt-row"><span>Búsqueda ${b.num}</span>
      <div class="mt-tr" title="${esc(titulo)}">
        <div class="sp s-tol" style="--t:0;--d:${b.tolerancia.toFixed(3)}"></div>
        <div class="sp s-srch" style="--t:${b.tolerancia.toFixed(3)};--d:${srch.toFixed(3)}"></div>
      </div><span class="num">${b.total === null ? 'abierta' : fmt(b.total) + ' s'}</span></div>`;
  }).join('');

  const marcas = [];
  for (let t = 0; t <= dur; t += 1) marcas.push(`<span class="at" style="--t:${t}">${t}</span>`);

  const otrasMax = an.vueltas.filter(x => x !== v && x.estado === 'max_time').map(x => x.num);
  let peor = '';
  if (v.estado === 'max_time') {
    peor = `<b>Se agotó MAX_TIME: el coche paró sin enviar END_LAP</b>.`;
  } else if (n) {
    peor = `Peor caso ${num(fmt(v.peorBusqueda, 2) + ' s')} de ${num(fmt(MAX_TIME, 2) + ' s')}.`;
  }
  if (otrasMax.length) {
    peor += ` En la ${otrasMax.length === 1 ? 'vuelta' : 'vueltas'} ${lista(otrasMax.map(String))} se agotó: <b>el coche paró sin enviar END_LAP</b>.`;
  }

  const barras = n === 0 ? '' : `
    <div class="mt" style="--dur:${dur.toFixed(2)};--lim:${MAX_TIME}">
      <div class="mt-wrap">${filas}
        <div class="mt-scale" aria-hidden="true"><span></span><div class="tr">${marcas.join('')}</div><span></span></div>
        <div class="mt-lim"><span>MAX_TIME ${fmt(MAX_TIME, 0)} s</span></div>
      </div>
    </div>`;

  return `<div class="m m-a">
      <p class="lbl">Tiempo buscando la línea</p>
      <p class="val">${fmt(v.tiempoBuscando)}<small>s</small></p>
      <p class="note">${nota}</p>
      ${barras}
      ${peor ? `<p class="note">${peor}</p>` : ''}
    </div>`;
}

function celdaPerdidas(an) {
  const v = an.actual;
  const lost = v.busquedas.filter(b => b.lost !== null).map(b => b.lost);
  const previas = an.vueltas.filter(x => x !== v).slice(-3).reverse()
    .map(x => `vuelta ${x.num}: ${x.busquedas.filter(b => b.lost !== null).length}`);
  const prev = previas.length ? ' ' + previas.join(' · ').replace(/^v/, 'V') + '.' : '';
  const nota = lost.length
    ? `LINE_LOST a los ${lista(lost.map(t => num(fmt(t) + ' s')))}.${prev}`
    : `Sin pérdidas de más de ${LINE_TOLERANCE_MS} ms.${prev}`;
  return `<div class="m"><p class="lbl">Pérdidas de línea</p><p class="val">${lost.length}</p><p class="note">${nota}</p></div>`;
}

function celdaVisible(an) {
  const v = an.actual;
  if (v.visible === null) {
    return `<div class="m"><p class="lbl">Línea visible</p><p class="val">—</p>
      <p class="note">Llega con VISIBLE_LINE, justo después de END_LAP.</p></div>`;
  }
  const T = v.duracion;
  const srch = 100 * v.tiempoBuscando / T;
  const tol = 100 * v.tiempoTolerancia / T;
  const breve = Math.max(0, 100 - v.visible - srch - tol);
  const visible = Math.min(v.visible, 100);
  const tramosMeter = [
    ['ok', 0, visible], ['srch', visible, srch], ['tol', visible + srch, tol], ['brief', visible + srch + tol, breve],
  ].filter(([, , d]) => d > 0.01)
    .map(([c, t, d]) => `<div class="sp ${c}" style="--t:${t.toFixed(2)};--d:${d.toFixed(2)}"></div>`).join('');
  const etiqueta = `${fmt(v.visible, 2)} % visible; ${fmt(srch, 2)} % buscando; ${fmt(tol, 2)} % de tolerancia; ${fmt(breve, 2)} % en pérdidas breves`;
  return `<div class="m"><p class="lbl">Línea visible</p><p class="val">${fmt(v.visible, 2)}<small>%</small></p>
      <div class="meter" style="--dur:100" role="img" aria-label="${etiqueta}">${tramosMeter}</div>
      <dl class="split">
        <dt>Buscando</dt><dd>${fmt(v.tiempoBuscando, 2)} s</dd>
        <dt>Tolerancia</dt><dd>${fmt(v.tiempoTolerancia, 2)} s</dd>
        <dt>Pérdidas &lt; ${LINE_TOLERANCE_MS} ms</dt><dd>${fmt(breve * T / 100, 2)} s</dd>
      </dl></div>`;
}

function celdaObstaculo(an) {
  const v = an.actual;
  const nota = `Frena desde ${SLOW_DISTANCE_CM} cm, para con ${OBSTACLE_CONFIRM} lecturas ≤ ${STOP_DISTANCE_CM} cm y mide ${STOP_SETTLE_MS} ms después.`;
  if (!v.obstaculo) {
    return `<div class="m"><p class="lbl">Distancia del obstáculo</p><p class="val">—</p><p class="note">${nota}</p></div>`;
  }
  const d = v.obstaculo.distance;
  const pos = Math.min(d, ALCANCE_CM);
  return `<div class="m"><p class="lbl">Distancia del obstáculo</p><p class="val">${d}<small>cm</small></p>
      <div class="scale" style="--dur:${ALCANCE_CM};--stop:${STOP_DISTANCE_CM}" role="img"
           aria-label="Parado a ${d} cm. Frena desde ${SLOW_DISTANCE_CM} cm y confirma la parada a ${STOP_DISTANCE_CM} cm. Alcance del sensor, unos ${ALCANCE_CM} cm.">
        <div class="base"></div><div class="zone"></div>
        <div class="at mark" style="--t:${STOP_DISTANCE_CM}"><span>${STOP_DISTANCE_CM}</span></div>
        <div class="at mark" style="--t:${SLOW_DISTANCE_CM}"><span>${SLOW_DISTANCE_CM}</span></div>
        <div class="at mark" style="--t:${ALCANCE_CM};margin-left:-1px"><span style="transform:translateX(-100%)">${ALCANCE_CM} cm</span></div>
        <div class="at here" style="--t:${pos}"><span>${d}</span></div>
      </div><p class="note">${nota}</p></div>`;
}

function celdaPings(v) {
  const recibidos = v.pings.length;
  const perdidos = new Set(v.pingsPerdidos.map(p => p.slot));
  const n = Math.min(v.pingsEsperados, 24);
  const iconos = Array.from({ length: n }, (_, k) => `<i${perdidos.has(k) ? ' class="lost"' : ''}></i>`).join('');
  let nota;
  if (v.pingsPerdidos.length === 1) {
    const p = v.pingsPerdidos[0];
    const ant = v.pings.filter(x => x.time < p.slot * PING_PERIOD_MS).map(x => x.time).sort((a, b) => b - a)[0];
    const sig = v.pings.filter(x => x.time > p.slot * PING_PERIOD_MS).map(x => x.time).sort((a, b) => a - b)[0];
    nota = `Falta el de ${num('≈' + miles(p.slot * PING_PERIOD_MS) + ' ms')}` +
      (ant !== undefined && sig !== undefined ? `, entre ${ant} y ${sig}.` : '.');
  } else if (v.pingsPerdidos.length > 1) {
    nota = `Faltan ${v.pingsPerdidos.length}: ${lista(v.pingsPerdidos.map(p => num('≈' + miles(p.slot * PING_PERIOD_MS))))} ms.`;
  } else {
    nota = v.estado === 'en_curso' ? `Ninguno perdido por ahora; uno cada ${fmt(PING, 0)} s.` : 'Ninguno perdido.';
  }
  const aria = `${v.pingsEsperados} PING esperados; ${plural(v.pingsPerdidos.length, 'no llegó', 'no llegaron')}`;
  return `<div class="m"><p class="lbl">PING recibidos</p><p class="val">${recibidos}<small>de ${v.pingsEsperados}</small></p>
      <div class="pings" role="img" aria-label="${aria}">${iconos}</div><p class="note">${nota}</p></div>`;
}

function celdaIntervalos(v) {
  const iv = v.intervalos;
  if (iv.length === 0) {
    return `<div class="m m-f"><p class="lbl">Intervalo medio entre PING</p><p class="val">—</p>
      <p class="note">Hacen falta al menos dos PING.</p></div>`;
  }
  const media = iv.reduce((a, b) => a + b, 0) / iv.length;
  const normales = iv.filter(x => x < 1.5 * PING);
  const mediaNormal = normales.length ? normales.reduce((a, b) => a + b, 0) / normales.length : null;
  const maximo = Math.max(...iv);
  const escala = Math.max(2 * PING, maximo);
  const visibles = iv.slice(-8);
  const cols = visibles.map(x => `<div class="col${x >= 1.5 * PING ? ' hi' : ''}" style="--v:${x.toFixed(3)}"><i></i>${fmt(x, 2)}</div>`).join('');
  let nota = `Esperado ${num(fmt(PING, 2) + ' s')}.`;
  if (mediaNormal !== null && normales.length < iv.length) {
    nota += ` Sin los huecos de PING perdidos, ${num(fmt(mediaNormal, 2) + ' s')}; máximo ${num(fmt(maximo, 2) + ' s')}.`;
  } else {
    nota += ` Máximo ${num(fmt(maximo, 2) + ' s')}.`;
  }
  if (visibles.length < iv.length) nota += ` Se ven los ${visibles.length} últimos.`;
  return `<div class="m m-f"><p class="lbl">Intervalo medio entre PING</p>
      <div class="row">
        <div><p class="val">${fmt(media, 2)}<small>s</small></p><p class="note" style="margin-top:12px">${nota}</p></div>
        <div class="cols" style="--max:${escala.toFixed(3)};--ref:${PING}" role="img" aria-label="Intervalos: ${visibles.map(x => fmt(x, 2)).join('; ')} segundos">
          <div class="ref"><span>${fmt(PING, 2)} esperado</span></div>${cols}
        </div>
      </div></div>`;
}

export function enDirecto(an) {
  const v = an.actual;
  if (!v) return '';
  const ultimo = v.sobres[v.sobres.length - 1];
  const accion = ultimo.valido ? ultimo.msg.action : 'un mensaje inválido';
  const dur = v.duracion ?? v.fin;
  return `
    <div class="sec-head">
      <h2 class="duo" id="h-datos"><b>En directo.</b> Vuelta ${v.num}: ${plural(v.validos, 'mensaje válido', 'mensajes válidos')} en ${fmt(dur, 1)} s.</h2>
      <p class="sec-meta">Último dato: ${esc(accion)} a las ${num(hora(ultimo.recibido_en))}</p>
    </div>
    <div class="metrics">
      ${celdaBusquedas(an)}${celdaPerdidas(an)}${celdaVisible(an)}${celdaObstaculo(an)}${celdaPings(v)}${celdaIntervalos(v)}
    </div>`;
}

// ---------------------------------------------------------------- mensajes y avisos

function filaSobre(s, v) {
  const h = hora(s.recibido_en);
  const r = v ? fmt(v.t(s.recibido_en)) : '—';
  if (s.valido) {
    return `<tr><td class="h">${h}</td><td class="r">${r}</td><td class="a">${esc(s.msg.action)}</td>` +
      `<td class="d">${esc(datos(s.msg))}</td><td class="s">válido</td></tr>`;
  }
  const accion = s.msg && typeof s.msg.action === 'string' ? s.msg.action : '—';
  const raw = s.raw.length > 200 ? s.raw.slice(0, 200) + '…' : s.raw;
  return `<tr class="bad"><td class="h">${h}</td><td class="r">${r}</td><td class="a">${esc(accion)}</td>` +
    `<td class="d">${esc(raw)}</td><td class="s">inválido<span class="err">${esc(s.errores.join('; '))}</span></td></tr>`;
}

function filaPingPerdido(v, p) {
  return `<tr class="gap"><td class="h">≈${hora(v.aPared(p.t)).slice(0, 10)}</td>` +
    `<td class="r">≈${fmt(p.t, 1)}</td><td class="a">PING</td><td class="d">no recibido</td><td class="s">—</td></tr>`;
}

export function mensajes(an) {
  const cuerpos = [];
  let filas = 0;
  for (const b of [...an.bloques].reverse()) {
    if (filas >= MAX_FILAS) break;
    let cabecera;
    let items;
    if (b.tipo === 'vuelta') {
      const v = b.vuelta;
      cabecera = `Vuelta ${v.num}<span>START_LAP ${hora(v.inicio)}</span>`;
      items = [
        ...v.sobres.map(s => ({ t: s.recibido_en, html: filaSobre(s, v) })),
        ...v.pingsPerdidos.map(p => ({ t: v.aPared(p.t), html: filaPingPerdido(v, p) })),
      ];
    } else {
      cabecera = 'Fuera de vuelta';
      items = b.sobres.map(s => ({ t: s.recibido_en, html: filaSobre(s, null) }));
    }
    items.sort((a, c) => c.t - a.t);
    items = items.slice(0, MAX_FILAS - filas);
    filas += items.length;
    cuerpos.push(`<tbody><tr class="grp"><th colspan="5" scope="colgroup">${cabecera}</th></tr>${items.map(i => i.html).join('')}</tbody>`);
  }

  const validos = an.total - an.invalidos;
  const tabla = an.total === 0 ? '<p class="empty">Todavía no ha llegado ningún mensaje.</p>' : `
    <table class="log">
      <thead><tr><th scope="col">Hora</th><th scope="col">+t (s)</th><th scope="col">Acción</th><th scope="col">Datos</th><th scope="col">Schema</th></tr></thead>
      ${cuerpos.join('')}
    </table>
    <p class="log-foot">Los válidos llevan siempre ${num('team_name "MotorBits"')} e ${num('id "12"')}; se omiten en la columna Datos.` +
    (filas >= MAX_FILAS ? ` Se muestran los ${MAX_FILAS} más recientes.` : '') + '</p>';

  const altos = an.avisos.filter(a => a.nivel === 'alta').length;
  const medios = an.avisos.length - altos;
  const avisos = an.avisos.length === 0 ? '<p class="empty">Sin avisos.</p>' : `<ol class="alerts">${
    an.avisos.slice(0, MAX_AVISOS).map(a => `
      <li${a.nivel === 'alta' ? ' class="al-hi"' : ''}>
        <div class="al-meta"><span class="sev">${a.nivel === 'alta' ? 'Alta' : 'Media'}</span><span class="num">${hora(a.hora)}</span></div>
        <p><b>${esc(a.titulo)}</b> ${esc(a.texto)}</p>
      </li>`).join('')}</ol>`;

  const invalidos = an.invalidos === 1 ? '1 no pasa el schema' : `${an.invalidos} no pasan el schema`;
  return `
    <div class="sec-head">
      <h2 class="duo" id="h-msgs"><b>Mensajes y avisos.</b> ${plural(an.total, 'recibido', 'recibidos')}, ${invalidos}.</h2>
      <p class="sec-meta">Validados contra ${num('schema/messages.schema.json')}</p>
    </div>
    <div class="comms">
      <div>
        <div class="col-head"><h3>Mensajes recibidos</h3><p>${num(validos)} válidos · ${num(an.invalidos)} inválidos</p></div>
        ${tabla}
      </div>
      <div>
        <div class="col-head"><h3>Avisos</h3><p>${num(altos)} ${altos === 1 ? 'alto' : 'altos'} · ${num(medios)} ${medios === 1 ? 'medio' : 'medios'}</p></div>
        ${avisos}
      </div>
    </div>`;
}

// ---------------------------------------------------------------- historial (5a)

const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** "2026-12-19" -> Date local a mediodía (sin líos de zona horaria). */
const diaDe = (fecha) => { const [a, m, d] = fecha.split('-').map(Number); return new Date(a, m - 1, d, 12); };
const fechaHoy = (ahora) => { const d = new Date(ahora); return `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`; };

function cuando(v, hoy) {
  const h = hora(v.inicio, false).slice(0, 5);
  if (v.fecha === hoy) return `Hoy · ${h}`;
  const d = diaDe(v.fecha);
  return `${d.getDate()} ${MESES_CORTOS[d.getMonth()]} · ${h}`;
}

/** La vuelta terminada más rápida de cada día (para la etiqueta «Mejor del día»). */
function mejoresDelDia(vueltas) {
  const mejores = new Map();
  for (const v of vueltas) {
    if (v.estado !== 'terminada') continue;
    const m = mejores.get(v.fecha);
    if (!m || v.tiempo < m.tiempo) mejores.set(v.fecha, v);
  }
  return new Set([...mejores.values()].map(v => v.id));
}

function tarjeta(v, escala, mejores, hoy) {
  const completa = v.estado === 'terminada';
  const sim = v.origen === 'local' ? ' <span class="sim">· simulada</span>' : '';
  let etiqueta = '<p class="tag">&nbsp;</p>';
  if (v.estado === 'max_time') etiqueta = '<p class="tag tag-bug">Parada por MAX_TIME</p>';
  else if (!completa) etiqueta = '<p class="tag tag-bug">Sin END_LAP</p>';
  else if (mejores.has(v.id)) etiqueta = '<p class="tag">Mejor del día</p>';

  const tiempo = completa ? `<p class="lap-time">${fmt(v.tiempo)}<small>s</small></p>` : '<p class="lap-time none">sin END_LAP</p>';
  const corre = completa ? v.tiempo : (v.parada ?? v.fin);
  const busq = (v.busquedas || []).filter(b => b.dur !== null)
    .map(b => `<div class="sp" style="--t:${b.ini};--d:${b.dur}"></div>`).join('');
  const fantasma = v.estado === 'max_time' && v.fin > v.parada
    ? `<div class="sp ghost" style="--t:${v.parada};--d:${Math.min(v.fin, escala) - v.parada}"></div>` : '';
  const mini = `<div class="mini" style="--dur:${escala}" aria-hidden="true"><div class="run" style="--d:${Math.min(corre, escala)}"></div>${busq}${fantasma}</div>`;

  let porque = '';
  let datosVuelta;
  const pingHi = v.pings_perdidos.length ? ' class="hi"' : '';
  if (completa) {
    datosVuelta = [
      ['Pérdidas', v.perdidas], ['Buscando', `${fmt(v.buscando)} s`],
      ['Línea visible', v.visible === null ? '—' : `${fmt(v.visible, 2)} %`],
      ['Obstáculo', v.obstaculo === null ? '—' : `${v.obstaculo} cm`],
      ['PING', `${v.pings_recibidos} / ${v.pings_esperados}`, pingHi],
    ];
  } else {
    if (v.estado === 'max_time') {
      porque = `<p class="why"><b>Paró a los ${fmt(v.parada, 1)} s</b> tras ${fmt(MAX_TIME, 0)} s sin línea, pero no envió END_LAP.</p>`;
    } else if (v.estado === 'sin_end_lap') {
      porque = '<p class="why"><b>Llegó el START_LAP de la siguiente</b> sin que llegara el END_LAP de esta.</p>';
    } else {
      porque = `<p class="why"><b>Dejaron de llegar mensajes</b> a los ${fmt(v.fin, 1)} s sin END_LAP.</p>`;
    }
    const ultima = v.busquedas.length ? v.busquedas[v.busquedas.length - 1] : null;
    datosVuelta = [
      ['Pérdidas', v.perdidas],
      ...(ultima && ultima.total !== null ? [['Última búsqueda', `${fmt(ultima.total)} s`, ' class="hi"']] : []),
      ['PING', v.pings_recibidos],
    ];
  }
  const dl = datosVuelta.map(([k, x, c = '']) => `<dt>${k}</dt><dd${c}>${esc(x)}</dd>`).join('');
  const guardada = v.issue
    ? `<a href="${esc(v.issue.url)}" target="_blank" rel="noopener">Issue #${esc(v.issue.numero)}</a>` : '<span>Sin guardar</span>';

  return `<article class="lap">
      <div class="lap-h"><h3>Vuelta ${v.num}</h3><span class="when">${cuando(v, hoy)}${sim}</span></div>
      ${etiqueta}${tiempo}${mini}${porque}<dl>${dl}</dl>
      <footer>${guardada}<span>${plural(v.mensajes, 'mensaje', 'mensajes')}</span></footer>
    </article>`;
}

export function historial(vueltas, ahora) {
  const hoy = fechaHoy(ahora);
  const flechas = (dir, txt, d) => `<button class="circ" type="button" data-scroll="${dir}" aria-label="${txt}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg></button>`;

  if (!vueltas.length) {
    return `<div class="wrap"><div class="sec-head"><h2 class="duo" id="h-hist"><b>Historial.</b> Todavía no hay vueltas guardadas.</h2></div>
      <p class="empty">El puente guarda cada vuelta al cerrarse en data/vueltas.json.</p></div>`;
  }

  // «4 vueltas hoy y 3 del 17 de diciembre»
  const porDia = new Map();
  for (const v of vueltas) porDia.set(v.fecha, (porDia.get(v.fecha) || 0) + 1);
  const dias = [...porDia.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([f, n], i) => {
    const cuantas = i === 0 ? plural(n, 'vuelta', 'vueltas') : String(n);
    if (f === hoy) return `${cuantas} hoy`;
    const d = diaDe(f);
    return `${cuantas} del ${d.getDate()} de ${MESES[d.getMonth()]}`;
  });

  const maximo = Math.max(...vueltas.map(v => (v.estado === 'terminada' ? v.tiempo : v.fin) || 0));
  const escala = Math.max(36, Math.ceil(maximo / 6) * 6);
  const mejores = mejoresDelDia(vueltas);
  const tarjetas = [...vueltas].sort((a, b) => b.inicio - a.inicio).map(v => tarjeta(v, escala, mejores, hoy)).join('');

  return `<div class="wrap">
      <div class="sec-head">
        <h2 class="duo" id="h-hist"><b>Historial.</b> ${lista(dias)}.</h2>
        <div class="row-nav">
          <p class="sec-meta">Barras en escala común, 0 a ${escala} s</p>
          ${flechas(-1, 'Vueltas anteriores', 'M10 3 5 8l5 5')}${flechas(1, 'Vueltas siguientes', 'm6 3 5 5-5 5')}
        </div>
      </div>
    </div>
    <div class="laps" tabindex="0" role="region" aria-label="Vueltas, de la más reciente a la más antigua">${tarjetas}</div>`;
}

// ---------------------------------------------------------------- ajuste del PD (5b)

const combo = (c) => `Kp ${c.kp} · Kd ${c.kd}`;

function origenCombo(c, hoy) {
  // «17 dic · vuelta 3 y hoy · vueltas 1 y 2»
  const porDia = new Map();
  for (const v of [...c.vueltas].sort((a, b) => a.inicio - b.inicio)) {
    if (!porDia.has(v.fecha)) porDia.set(v.fecha, []);
    porDia.get(v.fecha).push(String(v.num));
  }
  return lista([...porDia.entries()].map(([f, nums]) => {
    const d = diaDe(f);
    const dia = f === hoy ? 'hoy' : `${d.getDate()} ${MESES_CORTOS[d.getMonth()]}`;
    return `${dia} · ${nums.length === 1 ? 'vuelta' : 'vueltas'} ${lista(nums)}`;
  }));
}

/** Devuelve { cabecera, cuerpo } de la sección «Ajuste del PD». */
export function ajustePD(g, ahora) {
  const hoy = fechaHoy(ahora);
  const n = g.combos.reduce((a, c) => a + c.vueltas.length, 0);
  const notas = [];
  if (g.simuladas && !g.incluirSimuladas) notas.push(`${plural(g.simuladas, 'simulada fuera', 'simuladas fuera')}`);
  if (g.sinPD) notas.push(`${g.sinPD} sin Kp/Kd`);
  const meta = `${plural(n, 'vuelta', 'vueltas')} en ${plural(g.combos.length, 'combinación', 'combinaciones')}` +
    (notas.length ? ` · ${notas.join(' · ')}` : '');

  let titular;
  if (g.estado === 'vacio') titular = 'Todavía no hay vueltas con Kp y Kd.';
  else if (g.estado === 'faltan') titular = 'Faltan datos: ninguna combinación tiene 2 vueltas completas.';
  else if (g.estado === 'empate') titular = `Empate entre ${lista(g.mejores.map(combo))}.`;
  else titular = `Kp ${g.mejores[0].kp} y Kd ${g.mejores[0].kd}, la mejor combinación hasta ahora.`;
  const cabecera = `<div class="sec-head"><h2 class="duo" id="h-pd"><b>Ajuste del PD.</b> ${esc(titular)}</h2>
    <p class="sec-meta">${esc(meta)}</p></div>`;

  if (g.estado === 'vacio') {
    return { cabecera, cuerpo: '<p class="empty">Escribe el Kp y el Kd antes de una vuelta: cada vuelta guarda los que estén activos en su START_LAP.</p>' };
  }

  const regla = '<p class="pd-rule"><b>Criterio:</b> menor tiempo medio entre las combinaciones con al menos 2 vueltas completas; si empatan, menos pérdidas medias.</p>';
  const esMejor = (c) => g.mejores.includes(c);

  // bloque izquierdo
  let izquierda;
  if (g.estado === 'faltan') {
    izquierda = `<div class="col-head"><h3>Mejor combinación</h3><p>ninguna cumple el criterio</p></div>
      <p class="pd-why">Hacen falta al menos 2 vueltas completas con la misma combinación para comparar medias.</p>${regla}`;
  } else {
    const m = g.mejores[0];
    const pares = g.mejores.map(c => `<p class="pd-pair"><span>Kp</span><b>${esc(c.kp)}</b><span>Kd</span><b>${esc(c.kd)}</b></p>`).join('');
    const stats = g.estado === 'empate' ? '' : `<dl class="pd-stats">
        <div><dt>Tiempo medio</dt><dd>${fmt(m.media)} s</dd></div>
        <div><dt>Mejor vuelta</dt><dd>${fmt(m.mejor)} s</dd></div>
        <div><dt>Vueltas completas</dt><dd>${m.completas} de ${m.vueltas.length}</dd></div>
        <div><dt>Pérdidas medias</dt><dd>${fmt(m.perdidasMedias, 1)}</dd></div>
      </dl>`;
    // ¿alguna combinación que no cumple tiene una vuelta más rápida?
    const rapida = g.combos.filter(c => !c.cumple && c.mejor !== null && c.mejor < m.mejor).sort((a, b) => a.mejor - b.mejor)[0];
    const porque = rapida
      ? `<p class="pd-why">${esc(combo(rapida))} tiene la vuelta más rápida, ${num(fmt(rapida.mejor) + ' s')}, pero solo ${plural(rapida.completas, 'completa', 'completas')}${rapida.incompletas ? ` y ${plural(rapida.incompletas, 'incompleta', 'incompletas')}` : ''}.</p>` : '';
    const empate = g.estado === 'empate'
      ? `<p class="pd-why">Mismo tiempo medio (${num(fmt(m.media) + ' s')}) y mismas pérdidas medias (${fmt(m.perdidasMedias, 1)}): no se elige ninguna.</p>` : '';
    izquierda = `<div class="col-head"><h3>${g.estado === 'empate' ? 'Combinaciones empatadas' : 'Mejor combinación'}</h3><p>${g.cumplen} de ${g.combos.length} cumplen el criterio</p></div>
      ${pares}${stats}${empate}${regla}${porque}`;
  }

  // gráfica: tiempo medio por combinación (solo vueltas completas)
  const conDatos = g.combos.filter(c => c.media !== null);
  const escala = Math.max(36, Math.ceil(Math.max(0, ...conDatos.map(c => c.media)) / 6) * 6);
  const marcas = [];
  for (let t = 0; t <= escala; t += 6) marcas.push(t);
  const filas = conDatos.map(c => {
    const clase = esMejor(c) ? ' best' : c.cumple ? '' : ' ne';
    const titulo = `${combo(c)}: media ${fmt(c.media)} s en ${plural(c.completas, 'vuelta completa', 'vueltas completas')}` +
      (esMejor(c) ? '; mejor combinación' : c.cumple ? '' : '; no cumple el criterio');
    return `<span class="pc-k${esMejor(c) ? ' best' : ''}">${esc(combo(c))}</span>
      <div class="pc-tr" title="${esc(titulo)}"><i class="pc-bar${clase}" style="--d:${c.media.toFixed(3)}"></i><span class="pc-v${esMejor(c) ? ' best' : ''}" style="--d:${c.media.toFixed(3)}">${fmt(c.media)} s</span></div>`;
  }).join('');
  const grafica = conDatos.length === 0 ? '<p class="empty">Ninguna combinación tiene todavía una vuelta completa.</p>' : `
    <div class="pc" style="--dur:${escala}">
      <div class="pc-grid" aria-hidden="true">${marcas.map(t => `<i class="at" style="--t:${t}"></i>`).join('')}</div>
      ${filas}
      <div class="pc-ax" aria-hidden="true">${marcas.map((t, i) => `<span class="at" style="--t:${t}">${t}${i === marcas.length - 1 ? ' s' : ''}</span>`).join('')}</div>
    </div>
    <ul class="legend">
      <li><span class="sw best"></span>Mejor combinación</li>
      <li><span class="sw ok2"></span>Cumple el criterio</li>
      <li><span class="sw ne"></span>Menos de 2 vueltas completas</li>
    </ul>`;

  // tabla
  const filasTabla = g.combos.map(c => {
    let criterio;
    if (esMejor(c)) criterio = `<span class="tag-best">${g.estado === 'empate' ? 'Empatada' : 'Mejor combinación'}</span>`;
    else if (c.cumple) criterio = 'cumple';
    else criterio = `falta${2 - c.completas === 1 ? '' : 'n'} ${plural(2 - c.completas, 'vuelta completa', 'vueltas completas')}`;
    const t = (x) => (x === null ? '—' : `${fmt(x)} s`);
    return `<tr${esMejor(c) ? ' class="best"' : ''}>
        <th scope="row">${esc(combo(c))}<small>${esc(origenCombo(c, hoy))}</small></th>
        <td>${c.vueltas.length}</td><td>${t(c.mejor)}</td><td>${t(c.media)}</td>
        <td>${c.perdidasMedias === null ? '—' : fmt(c.perdidasMedias, 1)}</td>
        <td${c.incompletas ? ' class="hi"' : ''}>${c.incompletas}</td><td class="st">${criterio}</td></tr>`;
  }).join('');

  const pie = 'Incompleta: vuelta sin END_LAP. Cuenta en Vueltas e Incompletas, no en las medias.' +
    (g.simuladas && !g.incluirSimuladas ? ` ${plural(g.simuladas, 'vuelta simulada no cuenta', 'vueltas simuladas no cuentan')}: activa «Incluir vueltas simuladas».` : '');

  const cuerpo = `
    <div class="pd-top">
      <div class="pd-best">${izquierda}</div>
      <figure class="pd-chart" aria-label="Tiempo medio por combinación">
        <div class="col-head"><h3>Tiempo medio por combinación</h3><p>Vueltas completas, escala 0 a ${escala} s</p></div>
        ${grafica}
      </figure>
    </div>
    <div class="col-head"><h3>Vueltas por combinación</h3><p>Medias sobre vueltas completas</p></div>
    <div class="pd-scroll"><table class="pd-table">
      <thead><tr><th scope="col">Combinación</th><th scope="col">Vueltas</th><th scope="col">Mejor tiempo</th><th scope="col">Tiempo medio</th>
        <th scope="col">Pérdidas medias</th><th scope="col">Incompletas</th><th scope="col">Criterio</th></tr></thead>
      <tbody>${filasTabla}</tbody>
    </table></div>
    <p class="log-foot">${esc(pie)}</p>`;
  return { cabecera, cuerpo };
}

// ---------------------------------------------------------------- guardar en GitHub (5c)

/**
 * Bloque «Guardar»: la última vuelta cerrada y su botón.
 * github = { activo, repo, motivo } (el token nunca llega aquí); ui = { guardando, error }
 */
export function guardar(vueltas, github, ui, ahora) {
  const hoy = fechaHoy(ahora);
  const ultima = [...vueltas].sort((a, b) => b.inicio - a.inicio)[0];
  if (!ultima) {
    return `<div class="wrap save"><h2 class="duo" id="h-save"><b>Guardar.</b> Todavía no hay ninguna vuelta cerrada.</h2>
      <div><p class="save-note">Cada vuelta cerrada se puede guardar como Issue en GitHub.</p></div></div>`;
  }
  const v = ultima;
  const titular = v.issue ? `La vuelta ${v.num} ya está en GitHub.` : `La vuelta ${v.num} aún no está en GitHub.`;
  const resultado = v.estado === 'terminada' ? `${fmt(v.tiempo)} s` : 'sin END_LAP';
  const kv = [
    ['Repositorio', github && github.repo ? github.repo : '—'],
    ['Vuelta', `${v.num} · ${cuando(v, hoy)}${v.origen === 'local' ? ' · simulada' : ''}`],
    ['Resultado', `${resultado}, ${plural(v.perdidas, 'pérdida', 'pérdidas')}`],
    ['PD', v.kp === null || v.kd === null ? 'sin Kp/Kd' : `Kp ${v.kp} · Kd ${v.kd}`],
    ['Contenido', `${plural(v.mensajes + v.invalidos, 'mensaje', 'mensajes')} · ${plural(v.avisos.length, 'aviso', 'avisos')}`],
  ].map(([k, x]) => `<div><dt>${k}</dt><dd>${esc(x)}</dd></div>`).join('');

  const icono = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11"/></svg>';
  let boton;
  if (v.issue) {
    boton = `<a class="btn" href="${esc(v.issue.url)}" target="_blank" rel="noopener">Ver Issue #${esc(v.issue.numero)}</a>`;
  } else {
    const activo = github && github.activo && !ui.guardando;
    boton = `<button class="btn" type="button" data-guardar="${esc(v.id)}"${activo ? '' : ' disabled'}>${icono}` +
      `${ui.guardando === v.id ? 'Guardando…' : 'Guardar vuelta en GitHub'}</button>`;
  }

  let nota;
  if (ui.error) {
    nota = `<p class="save-note err" role="alert">No se pudo guardar: ${esc(ui.error)}</p>`;
  } else if (!github || !github.activo) {
    nota = `<p class="save-note">Botón desactivado: ${esc(github ? github.motivo : 'esperando al puente.')}</p>`;
  } else {
    const guardadas = vueltas.filter(x => x.issue).sort((a, b) => b.issue.fecha - a.issue.fecha);
    nota = guardadas.length
      ? `<p class="save-note">Último guardado: vuelta ${guardadas[0].num} · <a href="${esc(guardadas[0].issue.url)}" target="_blank" rel="noopener">#${esc(guardadas[0].issue.numero)}</a> · ${num(hora(guardadas[0].issue.fecha, false))}</p>`
      : '<p class="save-note">Se crea un Issue con el resumen, el Kp/Kd, los avisos y los mensajes de la vuelta.</p>';
  }

  return `<div class="wrap save">
      <h2 class="duo" id="h-save"><b>Guardar.</b> ${esc(titular)}</h2>
      <div><dl class="kv">${kv}</dl>${boton}${nota}</div>
    </div>`;
}
