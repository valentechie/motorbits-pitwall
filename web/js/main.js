// Arranque del panel: tema, conexión con el puente y repintado.

import { conectar } from './conexion.js';
import { analizar, agruparPD } from './vuelta.js';
import * as vistas from './vistas.js';

// ---------------------------------------------------------------- tema (igual que la maqueta)

const root = document.documentElement;
const botones = document.querySelectorAll('[data-set-theme]');
const pintarTema = () => botones.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.setTheme === root.dataset.theme)));
botones.forEach(b => b.addEventListener('click', () => {
  root.dataset.theme = b.dataset.setTheme;
  try { localStorage.setItem('pitwall-theme', b.dataset.setTheme); } catch (e) { /* modo privado */ }
  pintarTema();
}));
pintarTema();

// ---------------------------------------------------------------- estado

const estado = {
  sobres: [],
  vueltas: [],  // historial guardado por el puente (resúmenes)
  incluirSimuladas: false,
  github: null,                             // { activo, repo, motivo }
  guardado: { guardando: null, error: null },
  conn: { puente: false, mqtt: null, broker: null, topic: null, error: null },
};

const el = {
  conn: document.getElementById('conn'),
  hero: document.getElementById('hero'),
  datos: document.getElementById('datos'),
  datosIn: document.getElementById('datos-in'),
  mensajes: document.getElementById('mensajes-in'),
  historial: document.getElementById('historial-in'),
  pdCabecera: document.getElementById('pd-cabecera'),
  pdCuerpo: document.getElementById('pd-cuerpo'),
  pdForm: document.getElementById('pd-form'),
  kp: document.getElementById('kp'),
  kd: document.getElementById('kd'),
  pdEstado: document.getElementById('pd-estado'),
  pdSim: document.getElementById('pd-sim'),
  guardar: document.getElementById('guardar-in'),
};

// Solo se toca el DOM si el HTML cambia: así no se pierde la selección ni el scroll de la tabla
function poner(nodo, html) {
  if (nodo._html !== html) {
    nodo.innerHTML = html;
    nodo._html = html;
  }
}

let analisis = analizar([], Date.now());

function repintar() {
  const ahora = Date.now();
  analisis = analizar(estado.sobres, ahora);
  poner(el.conn, vistas.conexion(estado.conn, analisis, ahora));
  poner(el.hero, vistas.protagonista(analisis, ahora));
  el.datos.hidden = !analisis.actual;
  poner(el.datosIn, vistas.enDirecto(analisis));
  poner(el.mensajes, vistas.mensajes(analisis));
  poner(el.historial, vistas.historial(estado.vueltas, ahora));
  const pd = vistas.ajustePD(agruparPD(estado.vueltas, { incluirSimuladas: estado.incluirSimuladas }), ahora);
  poner(el.pdCabecera, pd.cabecera);
  poner(el.pdCuerpo, pd.cuerpo);
  poner(el.guardar, vistas.guardar(estado.vueltas, estado.github, estado.guardado, ahora));
}

// ---------------------------------------------------------------- guardar en GitHub (5c)

el.guardar.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-guardar]');
  if (!b || b.disabled) return;
  estado.guardado = { guardando: b.dataset.guardar, error: null };
  repintar();
  try {
    const r = await fetch(`/api/vueltas/${encodeURIComponent(b.dataset.guardar)}/issue`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const datos = await r.json();
    if (!r.ok && r.status !== 409) throw new Error(datos.error || `error ${r.status}`);
    estado.guardado = { guardando: null, error: null };  // la vuelta con su issue llega por el WebSocket
  } catch (e) {
    estado.guardado = { guardando: null, error: e.message };
  }
  repintar();
});

// ---------------------------------------------------------------- PD activo (5b)

const AYUDA_PD = el.pdEstado.textContent;

function mostrarPd(pd) {
  // no se pisa lo que se está escribiendo
  if (document.activeElement !== el.kp) el.kp.value = pd.kp ?? '';
  if (document.activeElement !== el.kd) el.kd.value = pd.kd ?? '';
}

function avisoPd(texto, error = false) {
  el.pdEstado.textContent = texto;
  el.pdEstado.classList.toggle('err', error);
}

async function enviarPd() {
  const leer = (input) => (input.value.trim() === '' ? null : Number(input.value));
  const pd = { kp: leer(el.kp), kd: leer(el.kd) };
  if ([pd.kp, pd.kd].some(x => x !== null && (!Number.isFinite(x) || x < 0))) {
    avisoPd('Kp y Kd deben ser números de 0 en adelante.', true);
    return;
  }
  try {
    const r = await fetch('/api/pd', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pd),
    });
    const datos = await r.json();
    if (!r.ok) throw new Error(datos.error || `error ${r.status}`);
    avisoPd(datos.kp === null || datos.kd === null
      ? 'Sin Kp/Kd: las próximas vueltas no contarán en el ajuste.'
      : `Guardado: Kp ${datos.kp} · Kd ${datos.kd} desde el próximo START_LAP.`);
  } catch (e) {
    avisoPd(`No se pudo guardar: ${e.message}`, true);
  }
}

el.pdForm.addEventListener('submit', (ev) => { ev.preventDefault(); enviarPd(); });
el.kp.addEventListener('change', enviarPd);
el.kd.addEventListener('change', enviarPd);

try { estado.incluirSimuladas = localStorage.getItem('pitwall-simuladas') === '1'; } catch (e) { /* modo privado */ }
el.pdSim.checked = estado.incluirSimuladas;
el.pdSim.addEventListener('change', () => {
  estado.incluirSimuladas = el.pdSim.checked;
  try { localStorage.setItem('pitwall-simuladas', estado.incluirSimuladas ? '1' : '0'); } catch (e) { /* modo privado */ }
  repintar();
});

// Flechas del historial (el contenido se repinta, así que se escucha en la sección)
el.historial.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-scroll]');
  const fila = el.historial.querySelector('.laps');
  if (!b || !fila) return;
  const tarjeta = fila.querySelector('.lap');
  const paso = tarjeta ? tarjeta.getBoundingClientRect().width + 20 : 300;
  const quieto = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  fila.scrollBy({ left: Number(b.dataset.scroll) * paso, behavior: quieto ? 'auto' : 'smooth' });
});

// El cronómetro de una vuelta en curso avanza entre repintados
function cronometro() {
  const v = analisis.actual;
  const nodo = document.getElementById('chrono-val');
  if (v && v.estado === 'en_curso' && nodo) {
    const t = v.t(Date.now());  // reloj del coche
    nodo.firstChild.textContent = vistas.fmt(t);
  }
  requestAnimationFrame(cronometro);
}

// ---------------------------------------------------------------- conexión

conectar({
  alAbrir(hola) {
    estado.sobres = hola.historial;
    estado.vueltas = hola.vueltas || [];
    if (hola.pd) { mostrarPd(hola.pd); avisoPd(AYUDA_PD); }
    estado.github = hola.github || null;
    estado.conn = { ...hola.estado, puente: true };
    repintar();
  },
  alEstado(e) {
    estado.conn = { ...e, puente: true };
    repintar();
  },
  alMensaje(sobre) {
    estado.sobres.push(sobre);
    repintar();
  },
  alVuelta(resumen) {
    const i = estado.vueltas.findIndex(v => v.id === resumen.id);
    if (i >= 0) estado.vueltas[i] = resumen;
    else estado.vueltas.push(resumen);
    repintar();
  },
  alPd(pd) {
    mostrarPd(pd);
  },
  alCerrar() {
    estado.conn = { ...estado.conn, puente: false };
    repintar();
  },
});

repintar();
setInterval(repintar, 1000);  // «hace N s», PING perdidos y avisos que dependen de la hora
requestAnimationFrame(cronometro);
