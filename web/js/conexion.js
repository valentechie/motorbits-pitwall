// WebSocket con el puente (/ws), con reconexión automática.
// Fuera del puente (GitHub Pages, o con ?envivo) el panel es de solo lectura y
// escucha por MQTT/wss lo que el puente reenvía: ver envivo.js. Mismos callbacks.
//
// El puente manda estos mensajes:
//   hola     al conectar: { estado, historial: [sobres], vueltas: [resúmenes] }
//   estado   cuando cambia la conexión MQTT: { mqtt, broker, topic, error }
//   mensaje  un sobre por cada mensaje MQTT recibido
//   vuelta   el resumen de una vuelta cerrada (o actualizada) del historial
//   pd       el Kp/Kd activo ha cambiado: { kp, kd }

import { esModoLectura } from './envivo.js';

const REINTENTO_MIN_MS = 1000;
const REINTENTO_MAX_MS = 15000;

/**
 * conectar({ alAbrir(hola), alEstado(estado), alMensaje(sobre), alVuelta(resumen), alPd(pd), alCerrar() })
 */
export function conectar(callbacks) {
  if (esModoLectura(location)) {
    document.documentElement.dataset.modo = 'lectura';  // panel.css oculta PD e Issues
    import('./envivo.js').then((m) => m.conectarEnVivo(callbacks));
    return;
  }

  let espera = REINTENTO_MIN_MS;

  function abrir() {
    const protocolo = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${protocolo}://${location.host}/ws`);

    ws.addEventListener('message', (ev) => {
      let d;
      try {
        d = JSON.parse(ev.data);
      } catch {
        return;  // el puente siempre manda JSON; si no, se ignora
      }
      if (d.tipo === 'hola') {
        espera = REINTENTO_MIN_MS;
        callbacks.alAbrir(d);
      } else if (d.tipo === 'estado') {
        callbacks.alEstado(d);
      } else if (d.tipo === 'mensaje') {
        callbacks.alMensaje(d);
      } else if (d.tipo === 'vuelta') {
        callbacks.alVuelta(d.vuelta);
      } else if (d.tipo === 'pd') {
        callbacks.alPd({ kp: d.kp, kd: d.kd });
      }
    });

    ws.addEventListener('close', () => {
      callbacks.alCerrar();
      setTimeout(abrir, espera);
      espera = Math.min(espera * 2, REINTENTO_MAX_MS);
    });
  }

  abrir();
}
