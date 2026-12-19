"""Simulador de vueltas del coche MotorBits, para probar sin el coche.

Publica en el mosquitto LOCAL los mismos mensajes, con el mismo formato y en
el mismo orden que P4_esp32.ino. Nunca publica en otro broker: el host no se
lee de .env y cualquier host que no sea local se rechaza.

    python simulador.py                              # una vuelta con 2 pérdidas
    python simulador.py --escenario max_time --velocidad 4
    python simulador.py --vueltas 3 --seed 7
    python simulador.py --seco                       # solo enseña lo que publicaría

Escenarios:
    limpia        vuelta sin perder la línea
    perdidas      2 pérdidas con su búsqueda (como la vuelta 4 de la maqueta)
    ping_perdido  como perdidas, pero un PING no llega (MQTT QoS 0)
    max_time      la última búsqueda supera MAX_TIME: el coche para sin END_LAP
                  y el ESP32 sigue mandando PING hasta que se reinicia
    invalidos     como perdidas, más 3 mensajes que no pasan el schema
"""

from __future__ import annotations

import argparse
import random
import sys
import time
from dataclasses import dataclass

TEAM_NAME = "MotorBits"
TEAM_ID = "12"
TOPIC_POR_DEFECTO = "/SETR/2026/12/"
PUERTO_POR_DEFECTO = 1883
HOSTS_LOCALES = {"localhost", "127.0.0.1", "::1"}

# Tiempos del coche (P4_esp32.ino y config.h de MotorBits)
PING_MS = 4000  # PING_PERIOD
LINE_TOLERANCE_MS = 300  # LINE_TOLERANCE: sin línea antes de mandar LINE_LOST
MAX_TIME_MS = 5000  # MAX_TIME: desde la primera lectura sin línea hasta parar
SERIE_MS = 13  # separación entre mensajes seguidos por el serie a 9600 baudios
PAR_MS = 2  # LINE_LOST -> INIT_LINE_SEARCH y STOP_LINE_SEARCH -> LINE_FOUND

ESCENARIOS = ("limpia", "perdidas", "ping_perdido", "max_time", "invalidos")


@dataclass(frozen=True)
class Evento:
    t: int  # ms desde el inicio de la simulación
    payload: str
    publicar: bool = True  # False: el coche lo manda pero se pierde por el camino
    nota: str = ""


# ---------------------------------------------------------------- formato del ESP32

def _cabecera(accion: str) -> str:
    # igual que json_header(): sin espacios y con el id como string
    return f'{{"team_name":"{TEAM_NAME}","id":"{TEAM_ID}","action":"{accion}"'


def accion(nombre: str) -> str:
    return _cabecera(nombre) + "}"


def accion_int(nombre: str, campo: str, valor: int) -> str:
    return _cabecera(nombre) + f',"{campo}":{valor}}}'


def accion_float(nombre: str, campo: str, valor: float) -> str:
    return _cabecera(nombre) + f',"{campo}":{valor:.2f}}}'  # String(value, 2)


# ---------------------------------------------------------------- generación

def _perdidas(rng: random.Random, duracion: int, n: int) -> list[tuple[int, int]]:
    """n pérdidas repartidas por la vuelta: (instante de LINE_LOST, ms de búsqueda)."""
    if n == 0:
        return []
    inicio, fin = 3000, duracion - 4000
    tramo = (fin - inicio) // n
    resultado = []
    for i in range(n):
        a = inicio + i * tramo
        busqueda = rng.randint(1000, 1800)
        perdida = rng.randint(a, a + tramo - busqueda - 500)
        resultado.append((perdida, busqueda))
    return resultado


def _pings(rng: random.Random, hasta: int) -> list[tuple[int, int]]:
    """(instante, time) de cada PING. El ESP32 lo manda en el primer loop() tras
    cada múltiplo de 4 s, así que time lleva unos pocos ms de retraso."""
    pings, k = [], 0
    while (t := k * PING_MS + rng.randint(0, 8)) < hasta:
        pings.append((t, t))
        k += 1
    return pings


def generar_vuelta(escenario: str, rng: random.Random) -> list[Evento]:
    """Eventos de una vuelta, con t relativo a START_LAP (t = 0)."""
    if escenario not in ESCENARIOS:
        raise ValueError(f"escenario desconocido: {escenario}")

    duracion = rng.randint(24000, 28000)  # time del END_LAP
    n_perdidas = 0 if escenario == "limpia" else 2
    perdidas = _perdidas(rng, duracion, n_perdidas)
    ev: list[Evento] = [Evento(0, accion("START_LAP"))]

    parada = None  # max_time: instante en que el coche se queda parado
    for i, (perdida, busqueda) in enumerate(perdidas):
        ev.append(Evento(perdida, accion("LINE_LOST")))
        ev.append(Evento(perdida + PAR_MS, accion("INIT_LINE_SEARCH")))
        if escenario == "max_time" and i == len(perdidas) - 1:
            # no encuentra la línea: para a los MAX_TIME desde la primera lectura sin línea
            parada = perdida - LINE_TOLERANCE_MS + MAX_TIME_MS
            break
        fin = perdida + PAR_MS + busqueda
        ev.append(Evento(fin, accion("STOP_LINE_SEARCH")))
        ev.append(Evento(fin + PAR_MS, accion("LINE_FOUND")))

    if parada is not None:
        # sin END_LAP el ESP32 sigue con lapRunning = true y manda PING hasta que lo reinician
        reinicio = parada + rng.randint(20000, 26000)
        ev += [Evento(t, accion_int("PING", "time", v)) for t, v in _pings(rng, reinicio)]
        ev.append(Evento(parada, "", publicar=False,
                         nota=f"el coche para por MAX_TIME a los {parada / 1000:.3f} s, sin END_LAP"))
        ev.append(Evento(reinicio, "", publicar=False, nota="se reinicia el ESP32: dejan de llegar PING"))
        return sorted(ev, key=lambda e: e.t)

    # final: OBSTACLE_DETECTED, END_LAP y VISIBLE_LINE seguidos por el serie
    fin_vuelta = duracion
    ev.append(Evento(fin_vuelta - SERIE_MS, accion_int("OBSTACLE_DETECTED", "distance", rng.randint(9, 14))))
    ev.append(Evento(fin_vuelta, accion_int("END_LAP", "time", duracion)))
    sin_linea = sum(LINE_TOLERANCE_MS + b for _, b in perdidas) + rng.randint(100, 400)
    visible = 100 * (1 - sin_linea / duracion)
    ev.append(Evento(fin_vuelta + SERIE_MS, accion_float("VISIBLE_LINE", "value", visible)))

    pings = _pings(rng, fin_vuelta)
    perdido = rng.randrange(2, len(pings) - 1) if escenario == "ping_perdido" else None
    for i, (t, v) in enumerate(pings):
        if i == perdido:
            ev.append(Evento(t, accion_int("PING", "time", v), publicar=False,
                             nota=f"PING time {v} perdido por el camino"))
        else:
            ev.append(Evento(t, accion_int("PING", "time", v)))

    if escenario == "invalidos":
        ev.append(Evento(-7000, f'{{"team_name": "{TEAM_NAME}", "id": {TEAM_ID}, "action": "START_LAP"}}',
                         nota="inválido: id como número"))
        mitad = pings[len(pings) // 2][0] + 500
        ev.append(Evento(mitad, _cabecera("LINE_LOST") + ',"time":5}', nota="inválido: campo de más"))
        ev.append(Evento(fin_vuelta + 3000, "prueba", nota="inválido: no es JSON"))

    return sorted(ev, key=lambda e: e.t)


def generar_sesion(escenario: str, vueltas: int, pausa_ms: int, seed: int | None) -> list[Evento]:
    """Varias vueltas seguidas, con t absoluto desde el inicio de la simulación (>= 0)."""
    rng = random.Random(seed)
    sesion: list[Evento] = []
    inicio = 0
    for _ in range(vueltas):
        vuelta = generar_vuelta(escenario, rng)
        desfase = inicio - min(0, vuelta[0].t)  # los eventos previos a START_LAP no dan t < 0
        sesion += [Evento(e.t + desfase, e.payload, e.publicar, e.nota) for e in vuelta]
        inicio = sesion[-1].t + pausa_ms
    return sesion


# ---------------------------------------------------------------- publicación

class ErrorHost(Exception):
    pass


def comprobar_host(host: str) -> str:
    if host not in HOSTS_LOCALES:
        raise ErrorHost(f"el simulador solo publica en el broker local "
                        f"({', '.join(sorted(HOSTS_LOCALES))}), no en {host!r}")
    return host


def _velocidad(texto: str) -> float:
    v = float(texto)
    if v <= 0:
        raise argparse.ArgumentTypeError("debe ser mayor que 0")
    return v


def _linea(e: Evento, base: int) -> str:
    t = f"{(e.t - base) / 1000:8.3f} s"
    if not e.payload:
        return f"{t}  · {e.nota}"
    marca = "  " if e.publicar else "✗ "
    nota = f"   ← {e.nota}" if e.nota else ""
    return f"{t}  {marca}{e.payload}{nota}"


def publicar(eventos: list[Evento], host: str, puerto: int, topic: str, velocidad: float) -> None:
    import paho.mqtt.client as mqtt

    cliente = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="motorbits-simulador")
    try:
        cliente.connect(comprobar_host(host), puerto)
    except (ConnectionRefusedError, OSError) as e:
        raise ConnectionError(f"no hay broker MQTT en {host}:{puerto} ({e}). "
                              f"¿Está mosquitto instalado y en marcha?") from None
    cliente.loop_start()
    try:
        inicio = time.monotonic()
        for e in eventos:
            espera = inicio + e.t / 1000 / velocidad - time.monotonic()
            if espera > 0:
                time.sleep(espera)
            print(_linea(e, 0), flush=True)
            if e.publicar and e.payload:
                cliente.publish(topic, e.payload, qos=0).wait_for_publish(5)
    finally:
        cliente.loop_stop()
        cliente.disconnect()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Publica vueltas de ejemplo en el mosquitto local.")
    p.add_argument("--escenario", choices=ESCENARIOS, default="perdidas")
    p.add_argument("--vueltas", type=int, default=1, help="vueltas seguidas (por defecto 1)")
    p.add_argument("--pausa", type=float, default=10, help="segundos entre vueltas (por defecto 10)")
    p.add_argument("--velocidad", type=_velocidad, default=1.0, help="2 = el doble de rápido")
    p.add_argument("--seed", type=int, help="semilla para repetir la misma vuelta")
    p.add_argument("--host", default="localhost", help="solo localhost, 127.0.0.1 o ::1")
    p.add_argument("--puerto", type=int, default=PUERTO_POR_DEFECTO)
    p.add_argument("--topic", default=TOPIC_POR_DEFECTO)
    p.add_argument("--seco", action="store_true", help="no publica: solo enseña los mensajes")
    a = p.parse_args(argv)

    if a.vueltas < 1:
        p.error("--vueltas debe ser 1 o más")
    try:
        comprobar_host(a.host)
    except ErrorHost as e:
        p.error(str(e))

    eventos = generar_sesion(a.escenario, a.vueltas, int(a.pausa * 1000), a.seed)

    if a.seco:
        for e in eventos:
            print(_linea(e, 0))
        return 0

    print(f"Publicando en {a.host}:{a.puerto} topic {a.topic} · escenario {a.escenario}"
          f" · velocidad x{a.velocidad:g} · ✗ = no se publica\n", flush=True)
    try:
        publicar(eventos, a.host, a.puerto, a.topic, a.velocidad)
    except ConnectionError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nsimulación interrumpida")
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
