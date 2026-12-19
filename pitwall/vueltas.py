"""Vueltas en el puente: cuándo se cierra una, su resumen y el archivo data/vueltas.json.

El resumen se calcula igual que en web/js/vuelta.js (las dos versiones pasan los
mismos fixtures de tests/fixtures/vueltas/). Los tiempos van en el reloj del
coche: los PING y el END_LAP traen su time y sirven de anclas.
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
import uuid
from pathlib import Path
from typing import Any, Callable

log = logging.getLogger("puente")

# Constantes del coche: las mismas que web/js/config.js (un test lo comprueba)
PING_PERIOD_MS = 4000
LINE_TOLERANCE_MS = 300
MAX_TIME_MS = 5000

# Reglas del panel: las mismas que web/js/vuelta.js (un test lo comprueba)
GRACIA_VISIBLE_MS = 2000
MARGEN_PING_MS = 1000
SILENCIO_MS = 3 * PING_PERIOD_MS
MARGEN_MAX_TIME_MS = 500

TOL = LINE_TOLERANCE_MS / 1000
MAX_TIME = MAX_TIME_MS / 1000
PING = PING_PERIOD_MS / 1000


def _accion(s: dict[str, Any]) -> str | None:
    return s["msg"]["action"] if s["valido"] else None


# ---------------------------------------------------------------- reloj del coche

def _reloj(inicio: float, pings: list[dict], end: dict | None):
    anclas = [(inicio, 0.0)]
    candidatas = [(p["recibido"], p["time"]) for p in pings]
    if end:
        candidatas.append((end["recibido_en"], end["msg"]["time"]))
    for r, c in sorted(candidatas):
        ur, uc = anclas[-1]
        if r > ur and c > uc:
            anclas.append((r, c))
    ur, uc = anclas[-1]
    pendiente = uc / (ur - inicio) if ur - inicio > 500 else 1.0

    def a_coche(ms: float) -> float:
        if ms <= inicio:
            return (ms - inicio) * pendiente / 1000
        for (ar, ac), (br, bc) in zip(anclas, anclas[1:]):
            if ms <= br:
                return (ac + (ms - ar) * (bc - ac) / (br - ar)) / 1000
        return (uc + (ms - ur) * pendiente) / 1000

    def a_pared(t: float) -> float:
        c = t * 1000
        for (ar, ac), (br, bc) in zip(anclas, anclas[1:]):
            if c <= bc:
                return ar + (c - ac) * (br - ar) / (bc - ac)
        return ur + (c - uc) / pendiente

    return a_coche, a_pared


# ---------------------------------------------------------------- resumen de una vuelta

def _fmt(x: float, d: int = 3) -> str:
    return f"{x:.{d}f}".replace("-", "−").replace(".", ",")


def resumir(sobres: list[dict], ahora: float, interrumpida: bool) -> dict[str, Any]:
    """Resumen de una vuelta. sobres[0] es su START_LAP; ahora en ms epoch."""
    inicio = sobres[0]["recibido_en"]
    invalidos = [s for s in sobres if not s["valido"]]
    pings: list[dict] = []
    perdidas: list[dict] = []
    obstaculo = None
    end = None
    visible = None

    for s in sobres:
        a = _accion(s)
        if a is None:
            continue
        m, r = s["msg"], s["recibido_en"]
        ultima = perdidas[-1] if perdidas else None
        if a == "PING":
            pings.append({"recibido": r, "time": m["time"]})
        elif a == "LINE_LOST":
            perdidas.append({"lost": r, "ini": None, "fin": None})
        elif a == "INIT_LINE_SEARCH":
            if ultima and ultima["ini"] is None:
                ultima["ini"] = r
            else:
                perdidas.append({"lost": None, "ini": r, "fin": None})
        elif a == "STOP_LINE_SEARCH":
            if ultima and ultima["ini"] is not None and ultima["fin"] is None:
                ultima["fin"] = r
        elif a == "OBSTACLE_DETECTED":
            obstaculo = {"recibido": r, "distance": m["distance"]}
        elif a == "END_LAP":
            end = s
        elif a == "VISIBLE_LINE":
            visible = m["value"]

    a_coche, a_pared = _reloj(inicio, pings, end)
    for p in perdidas:
        for k in ("lost", "ini", "fin"):
            if p[k] is not None:
                p[k] = a_coche(p[k])

    ultimo_msg = sobres[-1]["recibido_en"]
    abierta = next((p for p in perdidas if p["fin"] is None and (p["ini"] is not None or p["lost"] is not None)), None)

    def sin_linea_desde(p):
        return (p["lost"] if p["lost"] is not None else p["ini"]) - TOL

    referencia = ultimo_msg if interrumpida else ahora
    tiempo = end["msg"]["time"] / 1000 if end else None
    parada = None
    if end:
        estado = "terminada"
    elif abierta and a_coche(referencia) - sin_linea_desde(abierta) > MAX_TIME + MARGEN_MAX_TIME_MS / 1000:
        estado = "max_time"
        parada = sin_linea_desde(abierta) + MAX_TIME
    elif interrumpida:
        estado = "sin_end_lap"
    elif ahora - ultimo_msg > SILENCIO_MS:
        estado = "silencio"
    else:
        estado = "en_curso"

    t_ultimo = a_coche(ultimo_msg)
    if estado == "terminada":
        fin = max(tiempo, t_ultimo)
    elif estado == "en_curso":
        fin = max(a_coche(ahora), t_ultimo)
    else:
        fin = max(t_ultimo, parada or 0)

    busquedas = []
    for p in perdidas:
        if p["ini"] is None and p["lost"] is None:
            continue
        ini = p["ini"] if p["ini"] is not None else p["lost"]
        f = p["fin"]
        if f is None:
            if estado == "max_time" and p is abierta:
                f = parada
            elif estado == "en_curso" and p is abierta:
                f = fin
        desde = sin_linea_desde(p)
        busquedas.append({
            "lost": p["lost"], "ini": ini, "fin": f, "abierta": p["fin"] is None,
            "tolerancia": ini - desde,
            "dur": None if f is None else f - ini,
            "total": None if f is None else f - desde,
        })

    recibidos = {round(p["time"] / PING_PERIOD_MS) for p in pings}
    if estado == "terminada":
        hasta_ms = tiempo * 1000 - 10
    elif estado == "en_curso":
        hasta_ms = a_coche(ahora) * 1000 - MARGEN_PING_MS
    else:
        hasta_ms = max([0] + [p["time"] for p in pings])
    esperados = 0 if hasta_ms < 0 else math.floor(hasta_ms / PING_PERIOD_MS) + 1
    perdidos = [k for k in range(esperados) if k not in recibidos]

    # avisos de la vuelta (los mismos títulos que vuelta.js)
    avisos = []
    num = sobres[0].get("vuelta", {}).get("num")
    nombre = f"vuelta {num}" if num else "vuelta"
    for s in invalidos:
        avisos.append({"nivel": "media", "hora": s["recibido_en"],
                       "titulo": f"Mensaje inválido en la {nombre}.", "texto": "; ".join(s["errores"]) + "."})
    for k in perdidos:
        avisos.append({"nivel": "alta", "hora": a_pared(k * PING + MARGEN_PING_MS / 1000),
                       "titulo": f"PING perdido en la {nombre}.", "texto": f"Tocaba hacia los {k * PING:.0f} s."})
    if estado == "max_time":
        avisos.append({"nivel": "alta", "hora": a_pared(parada), "titulo": f"{nombre.capitalize()} sin END_LAP.",
                       "texto": f"El coche paró por MAX_TIME a los {_fmt(parada, 1)} s."})
    elif estado in ("sin_end_lap", "silencio"):
        avisos.append({"nivel": "alta", "hora": ultimo_msg, "titulo": f"{nombre.capitalize()} sin END_LAP.",
                       "texto": "La vuelta se cerró sin END_LAP."})
    if estado == "terminada" and visible is None:
        avisos.append({"nivel": "media", "hora": end["recibido_en"],
                       "titulo": f"{nombre.capitalize()} sin VISIBLE_LINE.", "texto": "Llegó END_LAP sin el porcentaje."})
    if estado == "terminada" and obstaculo is None:
        avisos.append({"nivel": "media", "hora": end["recibido_en"],
                       "titulo": f"{nombre.capitalize()} sin OBSTACLE_DETECTED.", "texto": "Llegó END_LAP sin la distancia."})

    r3 = lambda x: None if x is None else round(x, 3)  # noqa: E731
    return {
        "inicio": inicio,
        "estado": estado,
        "tiempo": r3(tiempo),
        "parada": r3(parada),
        "fin": r3(fin),
        "perdidas": sum(1 for b in busquedas if b["lost"] is not None),
        "buscando": r3(sum(b["dur"] or 0 for b in busquedas)),
        "tolerancia": r3(sum(b["tolerancia"] for b in busquedas)),
        "peor_busqueda": r3(max([0] + [b["total"] or 0 for b in busquedas])),
        "busquedas": [{"ini": r3(b["ini"]), "dur": r3(b["dur"]), "total": r3(b["total"])} for b in busquedas],
        "visible": visible,
        "obstaculo": obstaculo["distance"] if obstaculo else None,
        "pings_recibidos": len(pings),
        "pings_esperados": max(esperados, len(recibidos)),
        "pings_perdidos": perdidos,
        "mensajes": len(sobres) - len(invalidos),
        "invalidos": len(invalidos),
        "avisos": sorted(avisos, key=lambda a: -a["hora"]),
    }


# ---------------------------------------------------------------- seguimiento en el puente

def _fecha(ms: float) -> str:
    return time.strftime("%Y-%m-%d", time.localtime(ms / 1000))


class Seguimiento:
    """Reparte los sobres en vueltas y avisa cuando una se cierra.

    nueva(sobre) se llama con cada sobre ANTES de difundirlo: si es un START_LAP
    válido le añade sobre["vuelta"] = {id, num, kp, kd, origen}. Devuelve la lista
    de resúmenes de vueltas que se han cerrado. revisar(ahora) hace lo mismo con el
    paso del tiempo (gracia tras END_LAP, MAX_TIME, silencio).
    """

    def __init__(self, contar_del_dia: Callable[[str], int], pd: Callable[[], dict], origen: str):
        self._contar_del_dia = contar_del_dia
        self._pd = pd
        self._origen = origen
        self.actual: list[dict] | None = None

    def _cerrar(self, ahora: float, interrumpida: bool) -> dict:
        sobres = self.actual
        self.actual = None
        meta = sobres[0]["vuelta"]
        resumen = resumir(sobres, ahora, interrumpida)
        return {**meta, "fecha": _fecha(sobres[0]["recibido_en"]), **resumen, "issue": None, "sobres": sobres}

    def _abrir(self, sobre: dict) -> None:
        fecha = _fecha(sobre["recibido_en"])
        pd = self._pd()
        sobre["vuelta"] = {
            "id": uuid.uuid4().hex[:12],
            "num": self._contar_del_dia(fecha) + 1,
            "kp": pd.get("kp"), "kd": pd.get("kd"),
            "origen": self._origen,
        }
        self.actual = [sobre]

    def _end(self) -> dict | None:
        return next((s for s in self.actual if _accion(s) == "END_LAP"), None) if self.actual else None

    def nueva(self, sobre: dict) -> list[dict]:
        cerradas = []
        a = _accion(sobre)
        if self.actual:
            end = self._end()
            if end and not (a == "VISIBLE_LINE" and sobre["recibido_en"] - end["recibido_en"] <= GRACIA_VISIBLE_MS):
                cerradas.append(self._cerrar(sobre["recibido_en"], False))
        if a == "START_LAP":
            if self.actual:
                cerradas.append(self._cerrar(sobre["recibido_en"], True))
            self._abrir(sobre)
            return cerradas
        if self.actual:
            self.actual.append(sobre)
            if a == "VISIBLE_LINE" and self._end():
                cerradas.append(self._cerrar(sobre["recibido_en"], False))
        return cerradas

    def revisar(self, ahora: float) -> list[dict]:
        if not self.actual:
            return []
        end = self._end()
        if end:
            if ahora - end["recibido_en"] > GRACIA_VISIBLE_MS:
                return [self._cerrar(ahora, False)]
            return []
        estado = resumir(self.actual, ahora, False)["estado"]
        if estado in ("max_time", "silencio"):
            return [self._cerrar(ahora, False)]
        return []


# ---------------------------------------------------------------- archivos

def escribir_json(ruta: Path, datos: Any) -> None:
    """Escritura atómica: un archivo temporal y os.replace, nunca queda a medias."""
    ruta.parent.mkdir(parents=True, exist_ok=True)
    tmp = ruta.with_name(ruta.name + ".tmp")
    tmp.write_text(json.dumps(datos, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, ruta)


def leer_json(ruta: Path, defecto: Any, valido: Callable[[Any], bool]) -> Any:
    """Lee un JSON; si está roto lo aparta como <nombre>.roto-<fecha> y devuelve el defecto."""
    if not ruta.exists():
        return defecto
    try:
        datos = json.loads(ruta.read_text(encoding="utf-8"))
        if valido(datos):
            return datos
        raise ValueError("formato inesperado")
    except (ValueError, OSError) as e:
        apartado = ruta.with_name(f"{ruta.name}.roto-{time.strftime('%Y%m%d-%H%M%S')}")
        try:
            os.replace(ruta, apartado)
        except OSError:
            pass
        log.warning("%s no se pudo leer (%s); apartado como %s", ruta, e, apartado.name)
        return defecto


class Almacen:
    """data/vueltas.json: {"version": 1, "vueltas": [resumen, ...]}"""

    def __init__(self, ruta: Path | None):
        self.ruta = ruta  # None: solo en memoria (tests)
        vacio = {"version": 1, "vueltas": []}
        datos = vacio if ruta is None else leer_json(
            ruta, vacio, lambda d: isinstance(d, dict) and isinstance(d.get("vueltas"), list))
        self.vueltas: list[dict] = datos["vueltas"]

    def _guardar(self) -> None:
        if self.ruta is not None:
            escribir_json(self.ruta, {"version": 1, "vueltas": self.vueltas})

    def contar_del_dia(self, fecha: str) -> int:
        return sum(1 for v in self.vueltas if v.get("fecha") == fecha)

    def anadir(self, resumen: dict) -> None:
        self.vueltas.append(resumen)
        self._guardar()

    def buscar(self, id_: str) -> dict | None:
        return next((v for v in self.vueltas if v.get("id") == id_), None)

    def actualizar(self, id_: str, cambios: dict) -> dict | None:
        v = self.buscar(id_)
        if v is not None:
            v.update(cambios)
            self._guardar()
        return v


def sin_sobres(resumen: dict) -> dict:
    """El resumen que viaja a la web (los mensajes solo se guardan en disco)."""
    return {k: v for k, v in resumen.items() if k != "sobres"}
