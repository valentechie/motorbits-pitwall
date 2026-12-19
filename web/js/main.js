// Arranque del panel: tema, conexión con el puente y repintado.

import { conectar } from './conexion.js';
import { analizar } from './vuelta.js';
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
  conn: { puente: false, mqtt: null, broker: null, topic: null, error: null },
};

const el = {
  conn: document.getElementById('conn'),
  hero: document.getElementById('hero'),
  datos: document.getElementById('datos'),
  datosIn: document.getElementById('datos-in'),
  mensajes: document.getElementById('mensajes-in'),
  historial: document.getElementById('historial-in'),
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
}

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
  alCerrar() {
    estado.conn = { ...estado.conn, puente: false };
    repintar();
  },
});

repintar();
setInterval(repintar, 1000);  // «hace N s», PING perdidos y avisos que dependen de la hora
requestAnimationFrame(cronometro);
