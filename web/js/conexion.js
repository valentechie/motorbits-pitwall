// WebSocket con el puente (/ws), con reconexión automática.
//
// El puente manda tres tipos de mensaje:
//   hola     al conectar: { estado, historial: [sobres] }
//   estado   cuando cambia la conexión MQTT: { mqtt, broker, topic, error }
//   mensaje  un sobre por cada mensaje MQTT recibido

const REINTENTO_MIN_MS = 1000;
const REINTENTO_MAX_MS = 15000;

/**
 * conectar({ alAbrir(hola), alEstado(estado), alMensaje(sobre), alCerrar() })
 */
export function conectar(callbacks) {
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
