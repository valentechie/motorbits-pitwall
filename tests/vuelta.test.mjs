// node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analizar, GRACIA_VISIBLE_MS } from '../web/js/vuelta.js';
import * as vistas from '../web/js/vistas.js';

const T0 = Date.UTC(2026, 11, 19, 17, 42, 4, 786);  // START_LAP de la vuelta de ejemplo
let n = 0;

const ok = (t, action, extra = {}) => ({
  n: ++n, recibido_en: T0 + t, topic: '/SETR/2026/12/', valido: true, errores: [],
  msg: { team_name: 'MotorBits', id: '12', action, ...extra },
  raw: JSON.stringify({ team_name: 'MotorBits', id: '12', action, ...extra }),
});
const malo = (t, raw, errores, msg = null) => ({
  n: ++n, recibido_en: T0 + t, topic: '/SETR/2026/12/', valido: false, errores, msg, raw,
});
const ping = (t) => ok(t, 'PING', { time: t });

// La vuelta 4 de la maqueta: 2 búsquedas, PING de los 16 s perdido
function vueltaMaqueta() {
  return [
    ok(0, 'START_LAP'), ping(8), ping(4001),
    ok(6874, 'LINE_LOST'), ok(6876, 'INIT_LINE_SEARCH'),
    ping(8002), ok(8102, 'STOP_LINE_SEARCH'), ok(8104, 'LINE_FOUND'),
    ping(12000),
    ok(17391, 'LINE_LOST'), ok(17393, 'INIT_LINE_SEARCH'),
    ok(19020, 'STOP_LINE_SEARCH'), ok(19022, 'LINE_FOUND'),
    ping(20001), ping(24002),
    ok(26405, 'OBSTACLE_DETECTED', { distance: 11 }),
    ok(26418, 'END_LAP', { time: 26418 }),
    ok(26431, 'VISIBLE_LINE', { value: 86.12 }),
  ];
}

const cerca = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('vuelta completa: tiempos, búsquedas y PING como en la maqueta', () => {
  const an = analizar(vueltaMaqueta(), T0 + 40000);
  assert.equal(an.vueltas.length, 1);
  const v = an.actual;
  assert.equal(v.estado, 'terminada');
  cerca(v.tiempo, 26.418);
  assert.equal(v.duracion, 26.418);
  assert.equal(v.visible, 86.12);
  assert.equal(v.obstaculo.distance, 11);
  cerca(v.obstaculo.t, 26.405);
  assert.equal(v.validos, 18);

  assert.equal(v.busquedas.length, 2);
  cerca(v.busquedas[0].dur, 1.226);
  cerca(v.busquedas[0].tolerancia, 0.302);
  cerca(v.busquedas[0].total, 1.528);
  cerca(v.busquedas[1].dur, 1.627);
  cerca(v.tiempoBuscando, 2.853);
  cerca(v.peorBusqueda, 1.929);

  assert.equal(v.pingsEsperados, 7);
  assert.deepEqual(v.pingsPerdidos, [{ slot: 4, t: 16 }]);
  cerca(v.intervalos.reduce((a, b) => a + b) / v.intervalos.length, 4.7988);  // ≈ 4,80 s
  assert.equal(an.mejor, v);

  assert.equal(an.avisos.length, 1);
  assert.equal(an.avisos[0].nivel, 'alta');
  assert.equal(an.avisos[0].titulo, 'PING perdido en la vuelta 1.');
  assert.equal(an.avisos[0].hora, T0 + 17000);
  assert.match(an.avisos[0].texto, /el siguiente llegó a los 20,001 s, 8,00 s después del anterior/);
});

test('reloj del coche: una vuelta acelerada ×50 se ve con los tiempos del coche', () => {
  // mismo contenido que la maqueta, pero recibido 50 veces más rápido (simulador --velocidad 50)
  const rapida = vueltaMaqueta().map(x => ({ ...x, recibido_en: T0 + (x.recibido_en - T0) / 50 }));
  const v = analizar(rapida, T0 + 2000).actual;
  assert.equal(v.estado, 'terminada');
  cerca(v.pendiente, 50, 1e-3);
  cerca(v.busquedas[0].ini, 6.876, 1e-3);
  cerca(v.busquedas[1].dur, 1.627, 1e-3);
  cerca(v.obstaculo.t, 26.405, 1e-3);
  cerca(v.fin, 26.431, 1e-3);  // hasta el VISIBLE_LINE, 13 ms después del END_LAP
  assert.deepEqual(v.pingsPerdidos, [{ slot: 4, t: 16 }]);
  cerca(v.t(T0 + 8102 / 50), 8.102, 1e-3);
  cerca(v.aPared(8.102), T0 + 8102 / 50, 1e-3);
});

test('reloj del coche: el retraso de red no mueve los PING', () => {
  const sobres = vueltaMaqueta().map(x => x.msg.action === 'PING' ? { ...x, recibido_en: x.recibido_en + 120 } : x);
  const v = analizar(sobres, T0 + 40000).actual;
  assert.deepEqual(v.pings.map(p => p.t), [0.008, 4.001, 8.002, 12, 20.001, 24.002]);
});

test('inválidos fuera de vuelta: no abren vuelta y generan aviso medio', () => {
  const sobres = [
    malo(-7000, '{"team_name": "MotorBits", "id": 12, "action": "START_LAP"}',
         ['id: 12 no es de tipo «string»'], { team_name: 'MotorBits', id: 12, action: 'START_LAP' }),
    ...vueltaMaqueta(),
    malo(29000, 'prueba', ['no es JSON: carácter inesperado en la posición 0']),
  ];
  const an = analizar(sobres, T0 + 40000);
  assert.equal(an.vueltas.length, 1);
  assert.deepEqual(an.bloques.map(b => b.tipo), ['fuera', 'vuelta', 'fuera']);
  assert.equal(an.invalidos, 2);
  const titulos = an.avisos.map(a => a.titulo);
  assert.deepEqual(titulos, ['Payload descartado.', 'PING perdido en la vuelta 1.', 'START_LAP inválido.']);
  assert.match(an.avisos[2].texto, /no abrió ninguna vuelta/);
});

test('inválido dentro de la vuelta: se queda en la vuelta', () => {
  const sobres = vueltaMaqueta();
  sobres.splice(3, 0, malo(5000, '{"action":"LINE_LOST","time":5}', ['sobra el campo «time» en LINE_LOST'], { action: 'LINE_LOST', time: 5 }));
  const an = analizar(sobres, T0 + 40000);
  assert.equal(an.actual.invalidos.length, 1);
  assert.ok(an.avisos.some(a => a.titulo === 'Mensaje inválido en la vuelta 1.'));
});

test('VISIBLE_LINE dentro de la gracia es de la vuelta; lo que llega después, fuera', () => {
  const base = vueltaMaqueta().slice(0, -1);  // sin VISIBLE_LINE
  const tarde = analizar([...base, ok(26418 + GRACIA_VISIBLE_MS + 500, 'VISIBLE_LINE', { value: 80 })], T0 + 40000);
  assert.equal(tarde.actual.visible, null);
  assert.equal(tarde.bloques[1].tipo, 'fuera');
  assert.ok(tarde.avisos.some(a => a.titulo === 'Vuelta 1 sin VISIBLE_LINE.'));
  assert.ok(tarde.avisos.some(a => a.titulo === 'VISIBLE_LINE fuera de vuelta.'));

  const pingTrasEnd = analizar([...vueltaMaqueta(), ping(28000)], T0 + 40000);
  assert.equal(pingTrasEnd.bloques[1].tipo, 'fuera');
});

test('max_time: la búsqueda no termina, el coche para sin END_LAP y siguen los PING', () => {
  const sobres = [ok(0, 'START_LAP'), ping(2), ok(4108, 'LINE_LOST'), ok(4110, 'INIT_LINE_SEARCH'),
    ping(4001), ok(5052, 'STOP_LINE_SEARCH'), ok(5054, 'LINE_FOUND'), ping(8001),
    ok(9720, 'LINE_LOST'), ok(9722, 'INIT_LINE_SEARCH')];
  for (let t = 12000; t <= 40000; t += 4000) sobres.push(ping(t + 3));
  const an = analizar(sobres, T0 + 60000);
  const v = an.actual;
  assert.equal(v.estado, 'max_time');
  cerca(v.parada, 9.72 - 0.3 + 5);
  assert.equal(v.duracion, v.parada);
  assert.equal(v.busquedas[1].abierta, true);
  cerca(v.busquedas[1].total, 5);
  assert.deepEqual(v.pingsPerdidos, []);
  assert.ok(an.avisos.some(a => a.nivel === 'alta' && a.titulo === 'Vuelta 1 sin END_LAP.'));
  assert.equal(an.mejor, null);
});

test('vuelta en curso: el tiempo avanza con la hora y los PING se esperan con margen', () => {
  const sobres = [ok(0, 'START_LAP'), ping(3), ping(4002)];
  let an = analizar(sobres, T0 + 8500);  // el de 8000 aún está dentro del margen
  assert.equal(an.actual.estado, 'en_curso');
  cerca(an.actual.duracion, 8.5);
  assert.equal(an.actual.pingsPerdidos.length, 0);

  an = analizar(sobres, T0 + 9500);
  assert.deepEqual(an.actual.pingsPerdidos, [{ slot: 2, t: 8 }]);
});

test('búsqueda abierta en curso aún no es max_time', () => {
  const sobres = [ok(0, 'START_LAP'), ping(1), ok(3000, 'LINE_LOST'), ok(3002, 'INIT_LINE_SEARCH'), ping(4001)];
  const an = analizar(sobres, T0 + 6000);
  assert.equal(an.actual.estado, 'en_curso');
  cerca(an.actual.busquedas[0].fin, 6);
});

test('silencio: vuelta abierta sin mensajes durante 12 s', () => {
  const an = analizar([ok(0, 'START_LAP'), ping(5)], T0 + 20000);
  assert.equal(an.actual.estado, 'silencio');
  assert.ok(an.avisos.some(a => a.titulo === 'Vuelta 1: el coche no habla.'));
});

test('START_LAP sin END_LAP de la anterior: la anterior queda sin END_LAP', () => {
  const an = analizar([ok(0, 'START_LAP'), ping(1), ok(5000, 'START_LAP'), ping(5002)], T0 + 6000);
  assert.deepEqual(an.vueltas.map(v => v.estado), ['sin_end_lap', 'en_curso']);
  assert.ok(an.avisos.some(a => a.titulo === 'Vuelta 1 sin END_LAP.'));
});

test('sin datos', () => {
  const an = analizar([], T0);
  assert.equal(an.actual, null);
  assert.deepEqual(an.avisos, []);
});

// ---------------------------------------------------------------- vistas (solo cadenas, sin DOM)

test('vistas: formato español', () => {
  assert.equal(vistas.fmt(-0.912), '−0,912');
  assert.equal(vistas.fmt(86.12, 2), '86,12');
  assert.equal(vistas.datos({ team_name: 'MotorBits', id: '12', action: 'PING', time: 8 }), 'time 8');
  assert.equal(vistas.datos({ team_name: 'MotorBits', id: '12', action: 'LINE_LOST' }), '—');
});

test('vistas: se pintan todos los escenarios sin errores', () => {
  const escenarios = [
    [[], T0],
    [vueltaMaqueta(), T0 + 40000],
    [[ok(0, 'START_LAP'), ping(3), ok(3000, 'LINE_LOST'), ok(3002, 'INIT_LINE_SEARCH')], T0 + 4500],
    [[ok(0, 'START_LAP'), ping(2), ok(9720, 'LINE_LOST'), ok(9722, 'INIT_LINE_SEARCH'), ping(30000)], T0 + 31000],
    [[ok(0, 'START_LAP')], T0 + 30000],
  ];
  for (const [sobres, ahora] of escenarios) {
    const an = analizar(sobres, ahora);
    const html = vistas.protagonista(an, ahora) + vistas.mensajes(an) +
      vistas.conexion({ puente: true, mqtt: 'conectado', broker: 'localhost:1883', topic: '/SETR/2026/12/' }, an, ahora);
    assert.ok(!/NaN|undefined|Infinity/.test(html), html.match(/.{60}(NaN|undefined|Infinity).{20}/)?.[0]);
  }
});

test('vistas: el contenido del payload se escapa', () => {
  const an = analizar([malo(0, '<img src=x onerror=alert(1)>', ['no es JSON: carácter inesperado en la posición 0'])], T0 + 1000);
  const html = vistas.mensajes(an);
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  const conn = vistas.conexion({ puente: true, mqtt: 'desconectado', broker: '<b>x</b>', topic: 't', error: '<i>' }, an, T0);
  assert.ok(!conn.includes('<b>x</b>') && !conn.includes('<i>'));
});

test('mensajes: plegados por defecto, inválidos en el resumen, avisos solo si hay', () => {
  const vacio = vistas.mensajes(analizar([], T0));
  assert.match(vacio, /Todavía no ha llegado ningún mensaje/);
  assert.doesNotMatch(vacio, /Avisos|<details/);

  const an = analizar([ok(0, 'START_LAP'), malo(100, 'x', ['no es JSON'])], T0 + 1000);
  const html = vistas.mensajes(an);
  assert.match(html, /<details class="mas log-mas" data-k="msgs"><summary>Ver 2 mensajes, <b>1 inválido<\/b><\/summary>/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(html, /<tr class="bad">.*inválido/s);
  assert.doesNotMatch(html, /schema\/messages|team_name "MotorBits"/);
  assert.equal(/<h3 class="sub-h">Avisos<\/h3>/.test(html), an.avisos.length > 0);
});

test('vistas: empate con la mejor vuelta', () => {
  const segunda = vueltaMaqueta().map(x => ({ ...x, recibido_en: x.recibido_en + 60000 }));
  const an = analizar([...vueltaMaqueta(), ...segunda], T0 + 100000);
  assert.match(vistas.protagonista(an, T0 + 100000), /Igual que la vuelta 1, la mejor/);
});

// ---------------------------------------------------------------- 5a: fixtures compartidos con pitwall/vueltas.py

import fs from 'node:fs';
const DIR_FX = new URL('./fixtures/vueltas/', import.meta.url);

for (const f of fs.readdirSync(DIR_FX)) {
  test(`fixture compartido ${f}: mismo resumen que en Python`, () => {
    const fx = JSON.parse(fs.readFileSync(new URL(f, DIR_FX)));
    let sobres = fx.sobres;
    if (fx.interrumpida) sobres = [...sobres, { ...sobres[0], n: 999, recibido_en: fx.ahora + 1, vuelta: undefined }];
    const v = analizar(sobres, fx.ahora).vueltas[0];
    const e = fx.esperado;
    assert.equal(v.estado, e.estado);
    assert.equal(v.num, 1);
    assert.equal(v.pings.length, e.pings_recibidos);
    assert.equal(v.pingsEsperados, e.pings_esperados);
    assert.deepEqual(v.pingsPerdidos.map(p => p.slot), e.pings_perdidos);
    assert.equal(v.busquedas.filter(b => b.lost !== null).length, e.perdidas);
    cerca(v.tiempoBuscando, e.buscando, 0.002);
  });
}

test('5a: el número de vuelta lo pone el puente', () => {
  const sobres = vueltaMaqueta();
  sobres[0] = { ...sobres[0], vuelta: { id: 'x', num: 5, kp: 190, kd: 350, origen: 'broker' } };
  const v = analizar(sobres, T0 + 40000).actual;
  assert.deepEqual([v.num, v.id, v.kp, v.kd, v.origen], [5, 'x', 190, 350, 'broker']);
});

function resumenEjemplo(extra) {
  return { id: 'a', num: 1, fecha: '2026-12-19', inicio: T0, estado: 'terminada', origen: 'broker', kp: 190, kd: 350,
    tiempo: 26.418, parada: null, fin: 26.431, perdidas: 2, buscando: 2.853, tolerancia: 0.604, peor_busqueda: 1.929,
    busquedas: [{ ini: 6.876, dur: 1.226, total: 1.528 }, { ini: 17.393, dur: 1.627, total: 1.929 }],
    visible: 86.12, obstaculo: 11, pings_recibidos: 6, pings_esperados: 7, pings_perdidos: [4],
    mensajes: 18, invalidos: 0, avisos: [], issue: null, ...extra };
}

test('5a: historial con vueltas de varios días, MAX_TIME e issue', () => {
  const ahora = new Date(2026, 11, 19, 19, 0).getTime();
  const vs = [
    resumenEjemplo({ id: 'a', fecha: '2026-12-17', inicio: new Date(2026, 11, 17, 19, 12).getTime() }),
    resumenEjemplo({ id: 'b', num: 1, inicio: new Date(2026, 11, 19, 18, 31).getTime(), tiempo: 31.072,
                     issue: { numero: 12, url: 'https://github.com/valentechie/motorbits-pitwall/issues/12' } }),
    resumenEjemplo({ id: 'c', num: 2, estado: 'max_time', tiempo: null, parada: 14.418, fin: 40,
                     busquedas: [{ ini: 9.722, dur: 4.696, total: 5 }], inicio: new Date(2026, 11, 19, 18, 39).getTime() }),
    resumenEjemplo({ id: 'd', num: 3, inicio: new Date(2026, 11, 19, 18, 42).getTime() }),
  ];
  const html = vistas.historial(vs, ahora);
  assert.match(html, /<h2 class="titulo" id="h-hist">Historial<\/h2><p class="sec-meta">3 vueltas hoy y 1 del 17 de diciembre<\/p>/);
  assert.match(html, /Parada por MAX_TIME/);
  assert.match(html, /Paró a los 14,4 s/);
  assert.doesNotMatch(html, /simulad/);
  assert.match(html, /Issue #12/);
  assert.match(html, /Mejor del día/);
  assert.doesNotMatch(html, /escala común|Sin guardar|\d mensajes</);
  assert.ok(html.indexOf('Vuelta 3') < html.indexOf('Vuelta 2'));  // la más reciente primero
  assert.ok(!/NaN|undefined/.test(html));
  assert.match(vistas.historial([], ahora), /Todavía no hay vueltas/);
});

// ---------------------------------------------------------------- 5b: ajuste del PD

import { agruparPD, esSimulada } from '../web/js/vuelta.js';

let idPd = 0;
const lap = (kp, kd, tiempo, perdidas = 2, extra = {}) => resumenEjemplo({
  id: `p${++idPd}`, num: idPd, kp, kd, tiempo, perdidas,
  estado: tiempo === null ? 'max_time' : 'terminada', ...extra });

test('5b: la mejor es la de menor tiempo medio con 2 o más completas', () => {
  const g = agruparPD([
    lap(150, 300, 32.517), lap(150, 300, 35.140),           // media 33,829, cumple
    lap(170, 250, 31.072),                                  // una sola: no cumple
    lap(170, 350, 29.884), lap(170, 350, 27.330),           // media 28,607, cumple -> mejor
    lap(190, 350, 26.418), lap(190, 350, null),             // 1 completa + 1 incompleta
  ]);
  assert.equal(g.estado, 'ok');
  assert.deepEqual(g.mejores.map(c => c.clave), ['170|350']);
  const c190 = g.combos.find(c => c.clave === '190|350');
  assert.deepEqual([c190.completas, c190.incompletas, c190.cumple, c190.media], [1, 1, false, 26.418]);
  cerca(g.combos.find(c => c.clave === '170|350').media, 28.607);
  assert.equal(g.cumplen, 2);

  const { cabecera, cuerpo } = vistas.ajustePD(g, T0);
  assert.match(cabecera, /<h2 class="titulo" id="h-pd">Ajuste del PD<\/h2><p class="sec-meta">7 vueltas en 4 combinaciones<\/p>/);
  assert.match(cuerpo, /<tr class="best">\s*<th scope="row">Kp 170\u2002\u2002Kd 350 <span class="tag-best">Mejor<\/span>/);
  assert.equal(cuerpo.match(/class="best"/g).length, 1);
  assert.match(cuerpo, /Kp 190\u2002\u2002Kd 350 tiene la vuelta más rápida/);
  assert.match(cuerpo, /falta 1 completa/);
  assert.match(cuerpo, /pd-chart/);  // 4 combinaciones, 4 con media: hay gráfica
  assert.match(cuerpo, /<details class="mas pd-mas" data-k="pd-criterio">/);
  assert.ok(!/NaN|undefined/.test(cabecera + cuerpo));
});

test('5b: empate en tiempo medio -> gana la de menos pérdidas; si siguen, empatadas', () => {
  let g = agruparPD([lap(1, 1, 30, 3), lap(1, 1, 28, 3), lap(2, 2, 29, 1), lap(2, 2, 29, 2)]);
  assert.deepEqual(g.mejores.map(c => c.clave), ['2|2']);
  g = agruparPD([lap(1, 1, 30, 2), lap(1, 1, 28, 2), lap(2, 2, 29, 2), lap(2, 2, 29, 2)]);
  assert.equal(g.estado, 'empate');
  assert.equal(g.mejores.length, 2);
  assert.match(vistas.ajustePD(g, T0).cuerpo, /Empate entre Kp 1\u2002\u2002Kd 1 y Kp 2\u2002\u2002Kd 2/);
  assert.doesNotMatch(vistas.ajustePD(g, T0).cuerpo, /pd-chart/);  // 2 combinaciones: sin gráfica
});

test('5b: sin datos suficientes lo dice y no elige nada', () => {
  let g = agruparPD([lap(170, 350, 27), lap(190, 350, null), lap(190, 350, 26)]);
  assert.equal(g.estado, 'faltan');
  assert.deepEqual(g.mejores, []);
  assert.match(vistas.ajustePD(g, T0).cuerpo, /Faltan datos: ninguna combinación tiene 2 vueltas completas/);
  g = agruparPD([]);
  assert.equal(g.estado, 'vacio');
  const vacio = vistas.ajustePD(g, T0);
  assert.doesNotMatch(vacio.cabecera, /0 vueltas|combinaciones/);  // «0 vueltas en 0 combinaciones» no sale
  assert.equal(vacio.cuerpo, '');
});

test('5b: las simuladas no se enseñan; vueltas sin Kp/Kd', () => {
  assert.equal(esSimulada(lap(1, 1, 30, 2, { origen: 'local' })), true);
  assert.equal(esSimulada(lap(1, 1, 30, 2)), false);
  const vs = [lap(1, 1, 30, 2), lap(1, 1, 31, 2), lap(null, null, 29)];
  const g = agruparPD(vs);
  assert.deepEqual([g.estado, g.sinPD, 'simuladas' in g], ['ok', 1, false]);
  const pd = vistas.ajustePD(g, T0);
  assert.doesNotMatch(pd.cabecera + pd.cuerpo, /simulad/i);
});

test('5b: el cronómetro enseña el PD de la vuelta', () => {
  const sobres = vueltaMaqueta();
  sobres[0] = { ...sobres[0], vuelta: { id: 'x', num: 4, kp: 190, kd: 350, origen: 'broker' } };
  const an = analizar(sobres, T0 + 40000);
  assert.match(vistas.protagonista(an, T0 + 40000), /aria-label="PD de esta vuelta">Kp 190\u2002\u2002Kd 350</);
});

// ---------------------------------------------------------------- 5c: guardar en GitHub

test('5c: botón Guardar en cada tarjeta del historial', () => {
  const ahora = T0 + 60000;
  const v = resumenEjemplo({ id: 'g1', num: 4 });
  const guardada = resumenEjemplo({ id: 'g2', num: 5, inicio: T0 + 30000,
                                    issue: { numero: 12, url: 'https://github.com/o/r/issues/12', fecha: T0 + 50000 } });
  const activo = { activo: true, repo: 'valentechie/motorbits-pitwall', motivo: null };
  const libre = { guardando: null, error: null, id: null };

  let html = vistas.historial([v, guardada], ahora, activo, libre);
  assert.match(html, /data-guardar="g1">Guardar<\/button>/);
  assert.match(html, /Issue #12/);
  assert.ok(!html.includes('data-guardar="g2"'));
  assert.ok(!html.includes('Guardar desactivado'));
  assert.ok(!html.includes('motorbits-pitwall'));  // el repositorio ya no se enseña
  assert.match(html, /<details class="mas lap-mas" data-k="lap-g1"><summary>Detalles<\/summary>/);

  html = vistas.historial([v], ahora, { activo: false, repo: null, motivo: 'Añade GITHUB_TOKEN a .env y reinicia el puente.' }, libre);
  assert.match(html, /data-guardar="g1" disabled>/);
  assert.match(html, /Guardar desactivado: Añade GITHUB_TOKEN/);

  html = vistas.historial([v], ahora, activo, { guardando: 'g1', error: null, id: 'g1' });
  assert.match(html, /disabled>Guardando…/);

  html = vistas.historial([v, guardada], ahora, activo, { guardando: null, error: '<b>401</b>', id: 'g1' });
  assert.match(html, /No se pudo guardar: &lt;b&gt;401&lt;\/b&gt;/);
  assert.equal(html.match(/No se pudo guardar/g).length, 1);  // solo en su tarjeta

  assert.equal(typeof vistas.guardar, 'undefined');
});

test('vuelta actual: una fila con pérdidas, buscando, visible, obstáculo y PING', () => {
  const an = analizar(vueltaMaqueta(), T0 + 40000);
  const html = vistas.protagonista(an, T0 + 40000);
  assert.match(html, /<dt>Pérdidas<\/dt><dd>2<\/dd>/);
  assert.match(html, /<dt>Buscando<\/dt><dd>[\d,]+ s<\/dd><dd class="sub">peor [\d,]+ s de 5 s<\/dd>/);
  assert.match(html, /<div class="hi"><dt>PING<\/dt><dd>6\/7<\/dd>/);
  assert.match(html, /<h1 class="titulo" id="h-vuelta">Vuelta 1<\/h1>/);
  assert.equal(typeof vistas.enDirecto, 'undefined');
});

test('línea de tiempo: barra gris/roja con dientes de PING, «X s sin línea» encima, leyenda de 4', () => {
  const an = analizar(vueltaMaqueta(), T0 + 40000);
  const html = vistas.protagonista(an, T0 + 40000);
  const fig = html.slice(html.indexOf('<figure class="tl"'), html.indexOf('<details class="mas tl-mas"'));
  const rojos = fig.match(/class="sp s-off"/g) || [];
  assert.equal(rojos.length, an.actual.busquedas.length);
  assert.equal((fig.match(/off-lbl[^>]*>[\d,]+ s sin línea</g) || []).length, rojos.length);
  assert.ok(!/s-tol|s-srch|START_LAP|END_LAP|Eventos|Estado/.test(fig));
  assert.deepEqual([...fig.matchAll(/<li><span class="sw [^"]+"><\/span>([^<]+)<\/li>/g)].map(m => m[1]),
    ['Siguiendo la línea', 'Sin línea', 'PING', 'PING perdido']);
  // PING: un diente por recibido y uno rojo por perdido, dentro de la barra; sin «falta» ni rejilla
  const barra = fig.slice(fig.indexOf('<div class="tl-tr barra">'), fig.indexOf('<div class="tl-tr ax"'));
  assert.equal((barra.match(/<i class="at pg"/g) || []).length, an.actual.pings.length);
  assert.equal((barra.match(/<i class="at pg lost/g) || []).length, an.actual.pingsPerdidos.length);
  assert.ok(!/falta|tl-grid/.test(fig));
  assert.match(html, /<dt>PING<\/dt><dd>6\/7<\/dd>/);
  // eje cada 5 s
  const eje = [...fig.slice(fig.indexOf('<div class="tl-tr ax"')).matchAll(/>(\d+)( s)?<\/span>/g)];
  assert.deepEqual(eje.map(m => +m[1]).slice(0, 3), [0, 5, 10]);
  assert.deepEqual(eje.map(m => Boolean(m[2])), eje.map((_, i) => i === eje.length - 1));  // «s» solo en la última
  // horas exactas, tolerancia e INIT/STOP en Detalles
  const det = html.slice(html.indexOf('<details class="mas tl-mas"'));
  assert.match(det, /START_LAP a las/);
  assert.match(det, /INIT_LINE_SEARCH a los/);
  assert.match(det, /300 ms/);
  assert.ok(!html.includes('·'));
});
