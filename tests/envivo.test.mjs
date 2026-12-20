// Panel en vivo de solo lectura (web/js/envivo.js): forma de los datos, reloj y receptor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import {
  esModoLectura, esSobre, esEstado, esResumen, limpiarHola, crearReloj, crearReceptor,
  corregirVuelta, GITHUB_SOLO_LECTURA,
} from '../web/js/envivo.js';

const DIR = new URL('./fixtures/vueltas/', import.meta.url);
const FIXTURES = readdirSync(DIR).map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')));
const SOBRES = FIXTURES.flatMap((f) => f.sobres);
const T0 = 1797702124786;

const sobre = (n, extra = {}) => ({
  tipo: 'mensaje', n, recibido_en: T0 + n, topic: '/SETR/2026/12/',
  raw: '{"team_name":"MotorBits","id":"12","action":"PING","time":4000}', valido: true, errores: [],
  msg: { team_name: 'MotorBits', id: '12', action: 'PING', time: 4000 }, ...extra,
});
const RESUMEN = {
  id: 'v1', num: 4, kp: 190, kd: null, origen: 'broker', fecha: '2026-12-19', inicio: T0, estado: 'terminada',
  tiempo: 26.418, parada: null, fin: 26.431, perdidas: 2, buscando: 2.853, tolerancia: 0.604, peor_busqueda: 1.929,
  busquedas: [{ ini: 10.662, dur: 1.481, total: 1.788 }], visible: 92.5, obstaculo: 14,
  pings_recibidos: 6, pings_esperados: 7, pings_perdidos: [3], mensajes: 19, invalidos: 0,
  avisos: [{ nivel: 'media', hora: T0 + 5, titulo: 'PING perdido.', texto: 'x' }],
  issue: { numero: 7, url: 'https://github.com/valentechie/motorbits-pitwall/issues/7', fecha: T0 + 9 },
};
const ESTADO = { tipo: 'estado', mqtt: 'conectado', broker: null, topic: '/SETR/2026/12/', error: null };
const hola = (sesion, historial = [sobre(1), sobre(2)], extra = {}) =>
  JSON.stringify({ tipo: 'hola', estado: ESTADO, historial, vueltas: [RESUMEN], pd: { kp: 1, kd: 2 },
    github: { activo: true, repo: 'x/y', motivo: null }, enviado_en: T0, sesion, ...extra });
const ws = (d, sesion, enviado_en = T0) => JSON.stringify({ ...d, sesion, enviado_en });

// ---------------------------------------------------------------- modo

test('modo lectura fuera de localhost o con ?envivo', () => {
  const loc = (hostname, search = '') => ({ hostname, search });
  assert.equal(esModoLectura(loc('valentechie.github.io')), true);
  assert.equal(esModoLectura(loc('192.168.1.20')), true);
  assert.equal(esModoLectura(loc('127.0.0.1')), false);
  assert.equal(esModoLectura(loc('localhost')), false);
  assert.equal(esModoLectura(loc('[::1]')), false);
  assert.equal(esModoLectura(loc('127.0.0.1', '?envivo')), true);
});

// ---------------------------------------------------------------- forma

test('todos los sobres de las fixtures (válidos e inválidos) tienen buena forma', () => {
  assert.ok(SOBRES.length > 50);
  for (const s of SOBRES) assert.ok(esSobre(s), JSON.stringify(s).slice(0, 200));
  assert.ok(SOBRES.some((s) => !s.valido), 'hay inválidos en las fixtures');
});

test('se descartan sobres sin la forma del sobre', () => {
  const malos = [
    null, [], 'texto', { tipo: 'mensaje' },
    sobre(0), sobre(1.5), sobre(1, { tipo: 'otro' }), sobre(1, { recibido_en: '123' }),
    sobre(1, { valido: 'sí' }), sobre(1, { errores: 'no' }), sobre(1, { errores: [3] }),
    sobre(1, { msg: { team_name: 'MotorBits', id: '12', action: 'PING', time: '4000' } }),
    sobre(1, { msg: { team_name: 'MotorBits', id: '12', action: 'HACKED' } }),
    sobre(1, { msg: { team_name: 'Otros', id: '12', action: 'PING' } }),
    sobre(1, { msg: { team_name: 'MotorBits', id: '12', action: 'PING', extra: '<img>' } }),
    sobre(1, { valido: true, errores: ['x'] }),
    sobre(1, { valido: false, msg: 'texto' }),
    sobre(1, { vuelta: { id: 'v', num: '1', kp: null, kd: null, origen: 'broker' } }),
    sobre(1, { raw: 'x'.repeat(5000) }),
  ];
  for (const s of malos) assert.equal(esSobre(s), false, JSON.stringify(s)?.slice(0, 120));
});

test('resúmenes de vuelta: buena forma y enlaces de Issue solo a GitHub', () => {
  assert.ok(esResumen(RESUMEN));
  assert.ok(esResumen({ ...RESUMEN, issue: null }));
  assert.equal(esResumen({ ...RESUMEN, issue: { ...RESUMEN.issue, url: 'javascript:alert(1)' } }), false);
  assert.equal(esResumen({ ...RESUMEN, issue: { ...RESUMEN.issue, url: 'https://evil.example/' } }), false);
  assert.equal(esResumen({ ...RESUMEN, tiempo: '26' }), false);
  assert.equal(esResumen({ ...RESUMEN, avisos: [{ nivel: 'alta' }] }), false);
  assert.equal(esResumen({ ...RESUMEN, num: undefined }), false);
});

test('estado y foto: sin broker, GitHub siempre desactivado y solo lo que tiene forma', () => {
  assert.ok(esEstado(ESTADO));
  assert.equal(esEstado({ ...ESTADO, mqtt: 'raro' }), false);
  const h = limpiarHola(JSON.parse(hola('s1', [sobre(1), { basura: true }, sobre(2)], {
    estado: { ...ESTADO, broker: '193.147.79.117:21883' } })));
  assert.equal(h.estado.broker, null);
  assert.deepEqual(h.github, GITHUB_SOLO_LECTURA);
  assert.deepEqual(h.historial.map((s) => s.n), [1, 2]);
  assert.equal(limpiarHola({ tipo: 'hola', estado: { tipo: 'estado' }, historial: [], vueltas: [] }), null);
});

// ---------------------------------------------------------------- reloj

test('reloj: el desfase es el mínimo de las muestras y corrige las horas', () => {
  const r = crearReloj();
  assert.equal(r.listo(), false);
  r.anotar(T0, T0 + 5300);
  r.anotar(T0, T0 + 5050);
  r.anotar('x', T0);
  assert.equal(r.desfase(), 5050);
  const v = corregirVuelta(RESUMEN, 1000);
  assert.equal(v.inicio, T0 + 1000);
  assert.equal(v.avisos[0].hora, T0 + 1005);
  assert.equal(v.issue.fecha, T0 + 1009);
});

// ---------------------------------------------------------------- receptor

function preparar() {
  const llamadas = [];
  const cb = {};
  for (const n of ['alAbrir', 'alEstado', 'alMensaje', 'alVuelta', 'alPd', 'alCerrar']) {
    cb[n] = (d) => llamadas.push([n, d]);
  }
  const eventos = [];
  let alarma = null;
  const r = crearReceptor(cb, {
    eventos: { fotoAplicada: () => eventos.push('fotoAplicada'), pedirFoto: () => eventos.push('pedirFoto') },
    temporizador: (fn) => { alarma = fn; return 1; },
    cancelar: () => { alarma = null; },
  });
  return { r, llamadas, eventos, disparar: () => alarma && alarma(), nombres: () => llamadas.map((l) => l[0]) };
}

test('la foto retenida espera al reloj y se aplica con el desfase corregido', () => {
  const { r, llamadas, eventos } = preparar();
  r.recibir('puente', 'online', true);
  r.recibir('hola', hola('s1'), true, T0 + 99999);   // retenida: no da hora
  assert.equal(llamadas.length, 0);
  r.recibir('reloj', ws({}, 's1', T0), false, T0 + 2000);
  const [[nombre, h]] = llamadas;
  assert.equal(nombre, 'alAbrir');
  assert.deepEqual(h.historial.map((s) => s.recibido_en), [T0 + 1 + 2000, T0 + 2 + 2000]);
  assert.equal(h.vueltas[0].inicio, T0 + 2000);
  assert.deepEqual(h.github, GITHUB_SOLO_LECTURA);
  assert.deepEqual(eventos, ['fotoAplicada']);
});

test('sin puente: la foto retenida se aplica al agotar la espera y se marca sin conexión', () => {
  const { r, nombres, disparar } = preparar();
  r.recibir('puente', 'offline', true);
  r.recibir('hola', hola('s1'), true);
  assert.deepEqual(nombres(), []);
  disparar();
  assert.deepEqual(nombres(), ['alAbrir', 'alCerrar']);
});

test('mensajes en directo: repetidos y mal formados se descartan', () => {
  const { r, llamadas, nombres } = preparar();
  r.recibir('hola', hola('s1'), false, T0);
  llamadas.length = 0;
  r.recibir('ws', ws(sobre(2), 's1'), false, T0);                      // ya venía en la foto
  r.recibir('ws', ws(sobre(3), 's1'), false, T0);
  r.recibir('ws', ws(sobre(4, { recibido_en: 'mal' }), 's1'), false, T0);
  r.recibir('ws', ws({ tipo: 'mensaje', n: 5 }, 's1'), false, T0);
  r.recibir('ws', '{no es json', false, T0);
  r.recibir('ws', ws({ tipo: 'vuelta', vuelta: { ...RESUMEN, issue: { ...RESUMEN.issue, url: 'javascript:x' } } }, 's1'));
  r.recibir('ws', ws({ tipo: 'vuelta', vuelta: RESUMEN }, 's1'), false, T0);
  r.recibir('ws', ws({ tipo: 'estado', mqtt: 'desconectado', broker: '1.2.3.4:1', topic: null, error: 'x' }, 's1'));
  r.recibir('ws', ws({ tipo: 'pd', kp: 'a', kd: 1 }, 's1'));
  r.recibir('ws', ws({ tipo: 'pd', kp: 3, kd: 1 }, 's1'));
  r.recibir('ws', ws({ tipo: 'otro' }, 's1'));
  r.recibir('ws', 'x'.repeat(300 * 1024));
  assert.deepEqual(nombres(), ['alMensaje', 'alVuelta', 'alEstado', 'alPd']);
  assert.equal(llamadas[0][1].n, 3);
  assert.equal(llamadas[2][1].broker, null);
});

test('el puente se reinicia: foto vieja ignorada, pide la nueva y no mezcla la numeración', () => {
  const { r, nombres, eventos, llamadas } = preparar();
  r.recibir('hola', hola('s1', [sobre(1), sobre(50)]), false, T0);
  r.recibir('puente', 'online', false);                       // reconexión en directo
  r.recibir('ws', ws(sobre(1), 's2'), false, T0);             // nueva sesión: n vuelve a empezar
  assert.ok(eventos.includes('pedirFoto'));
  r.recibir('hola', hola('s1'), true, T0);                    // la retenida aún es la vieja
  r.recibir('hola', hola('s2', [sobre(1)]), true, T0);        // la buena
  assert.deepEqual(nombres(), ['alAbrir', 'alMensaje', 'alAbrir']);
  assert.equal(llamadas[2][1].historial.length, 1);
});

test('offline del puente o caída del broker público: sin conexión', () => {
  const { r, nombres } = preparar();
  r.recibir('hola', hola('s1'), false, T0);
  r.recibir('puente', 'offline', true);
  r.desconectado();
  assert.deepEqual(nombres(), ['alAbrir', 'alCerrar', 'alCerrar']);
});
