"""Puente MQTT -> WebSocket del panel motorbits-pitwall.

- Se suscribe solo al topic del coche (MQTT_TOPIC); en ese broker nunca publica nada.
- Valida cada mensaje con pitwall.validacion y lo envuelve en un "sobre"
  con la hora de recepción, porque los mensajes del coche no traen hora.
- Reenvía los sobres a las páginas abiertas por WebSocket (/ws).
- Sirve la carpeta web/ en http://127.0.0.1:8000.
- Opcional (RELAY_*): copia de solo lectura en un broker público para el panel
  publicado en GitHub Pages; ver pitwall/reenvio.py. Al broker del curso nunca publica.
- Cierra las vueltas y guarda su resumen en data/vueltas.json (historial).
- Guarda el Kp/Kd activo (data/pd.json) y lo asigna a cada vuelta en su START_LAP.
- Crea un Issue en GitHub con el resumen de una vuelta (el token no sale del puente).

La configuración (broker, puerto, topic) se lee de .env; ver .env.example.

    python puente.py
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import aiomqtt
from aiohttp import WSMsgType, web
from dotenv import load_dotenv

from pitwall import github, reenvio
from pitwall.validacion import validar
from pitwall.vueltas import Almacen, Seguimiento, escribir_json, leer_json, sin_sobres

RAIZ = Path(__file__).resolve().parent
WEB_DIR = RAIZ / "web"
HOSTS_LOCALES = {"localhost", "127.0.0.1", "::1"}
HISTORIAL_MAX = 2000  # sobres que se guardan en memoria para quien abre la página tarde
REINTENTO_MIN_S = 1
REINTENTO_MAX_S = 30

log = logging.getLogger("puente")


# ---------------------------------------------------------------- configuración

class ErrorConfig(Exception):
    pass


@dataclass(frozen=True)
class Config:
    mqtt_host: str
    mqtt_port: int
    mqtt_topic: str
    http_host: str
    http_port: int
    registro_dir: Path | None  # None: no se guarda nada en disco
    vueltas_archivo: Path | None = None  # None: el historial solo vive en memoria
    github_token: str | None = field(default=None, repr=False)  # nunca en logs ni en la web
    github_repo: str | None = None
    github_api: str = github.API_POR_DEFECTO
    reenvio: reenvio.ConfigReenvio | None = None  # None: sin panel en vivo fuera de localhost


def leer_config(entorno: dict[str, str]) -> Config:
    faltan = [v for v in ("MQTT_HOST", "MQTT_PORT", "MQTT_TOPIC") if not entorno.get(v)]
    if faltan:
        raise ErrorConfig(f"faltan en .env: {', '.join(faltan)} (copia .env.example a .env)")

    def puerto(nombre: str, defecto: str | None = None) -> int:
        texto = entorno.get(nombre) or defecto
        try:
            n = int(texto)
        except (TypeError, ValueError):
            raise ErrorConfig(f"{nombre} debe ser un número de puerto, no {texto!r}") from None
        if not 1 <= n <= 65535:
            raise ErrorConfig(f"{nombre} fuera de rango: {n}")
        return n

    repo = entorno.get("GITHUB_REPO") or None
    if repo and not github.REPO_VALIDO.match(repo):
        raise ErrorConfig(f"GITHUB_REPO debe ser usuario/repositorio, no {repo!r}")
    try:
        config_reenvio = reenvio.leer_config(entorno, entorno["MQTT_HOST"], entorno["MQTT_TOPIC"])
    except ValueError as e:
        raise ErrorConfig(str(e)) from None
    registro = entorno.get("REGISTRO_DIR", "data")
    vueltas = entorno.get("VUELTAS_ARCHIVO", "data/vueltas.json")
    return Config(
        mqtt_host=entorno["MQTT_HOST"],
        mqtt_port=puerto("MQTT_PORT"),
        mqtt_topic=entorno["MQTT_TOPIC"],
        http_host=entorno.get("HTTP_HOST") or "127.0.0.1",
        http_port=puerto("HTTP_PORT", "8000"),
        registro_dir=(RAIZ / registro) if registro else None,
        vueltas_archivo=(RAIZ / vueltas) if vueltas else None,
        github_token=entorno.get("GITHUB_TOKEN") or None,
        github_repo=repo,
        github_api=entorno.get("GITHUB_API_URL") or github.API_POR_DEFECTO,
        reenvio=config_reenvio,
    )


# ---------------------------------------------------------------- sobres

def crear_sobre(payload: bytes, topic: str, recibido_en: float, n: int) -> dict[str, Any]:
    """Lo que viaja a la web por cada mensaje MQTT, válido o no.

    recibido_en: hora de recepción en ms desde epoch (la pone el puente).
    """
    r = validar(payload)
    return {
        "tipo": "mensaje",
        "n": n,
        "recibido_en": round(recibido_en, 1),
        "topic": topic,
        "raw": payload.decode("utf-8", errors="replace"),
        "valido": r.valido,
        "errores": r.errores,
        "msg": r.mensaje,
    }


# ---------------------------------------------------------------- peticiones de la web

def validar_pd(datos: Any) -> str | None:
    """None si {"kp", "kd"} es válido (números >= 0 o null); si no, el motivo."""
    if not isinstance(datos, dict) or set(datos) != {"kp", "kd"}:
        return "se esperaba {\"kp\": …, \"kd\": …}"
    for k in ("kp", "kd"):
        v = datos[k]
        if v is None:
            continue
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            return f"{k} debe ser un número"
        if v < 0:
            return f"{k} no puede ser negativo"
    return None


async def leer_peticion(request: web.Request) -> tuple[Any, web.Response | None]:
    """Solo acepta JSON enviado desde el propio panel.

    Cualquier web abierta en el navegador podría mandar un POST a localhost:8000;
    por eso se exige que Host sea local y que Origin sea exactamente el del panel
    (protege de CSRF y de DNS rebinding), y Content-Type JSON.
    """
    host = request.host
    nombre = host.rsplit(":", 1)[0] if not host.startswith("[") else host.split("]")[0] + "]"
    if nombre not in {"127.0.0.1", "localhost", "[::1]"}:
        return None, web.json_response({"error": "host no permitido"}, status=403)
    if request.headers.get("Origin") != f"http://{host}":
        return None, web.json_response({"error": "origen no permitido"}, status=403)
    if request.content_type != "application/json":
        return None, web.json_response({"error": "se esperaba application/json"}, status=415)
    try:
        return await request.json(), None
    except ValueError:
        return None, web.json_response({"error": "JSON mal formado"}, status=400)


# ---------------------------------------------------------------- estado compartido

class Puente:
    def __init__(self, config: Config):
        self.config = config
        self.clientes: set[web.WebSocketResponse] = set()
        self.historial: deque[dict[str, Any]] = deque(maxlen=HISTORIAL_MAX)
        self.n = 0
        self.almacen = Almacen(config.vueltas_archivo)
        # las vueltas que llegan por un broker local son del simulador
        origen = "local" if config.mqtt_host in HOSTS_LOCALES else "broker"
        self.ruta_pd = config.vueltas_archivo.parent / "pd.json" if config.vueltas_archivo else None
        self.pd = {"kp": None, "kd": None}
        if self.ruta_pd:
            self.pd = leer_json(self.ruta_pd, self.pd, lambda d: isinstance(d, dict) and validar_pd(d) is None)
        self.seguimiento = Seguimiento(self.almacen.contar_del_dia, lambda: dict(self.pd), origen)
        self.guardando: set[str] = set()  # vueltas con un Issue en camino (evita el doble clic)
        if not config.github_token:
            motivo = "Añade GITHUB_TOKEN a .env y reinicia el puente."
        elif not config.github_repo:
            motivo = "Añade GITHUB_REPO=usuario/repositorio a .env y reinicia el puente."
        else:
            motivo = None
        # lo único de GitHub que ve la web: nunca el token
        self.github = {"activo": motivo is None, "repo": config.github_repo, "motivo": motivo}
        self.estado: dict[str, Any] = {
            "tipo": "estado",
            "mqtt": "conectando",
            "broker": f"{config.mqtt_host}:{config.mqtt_port}",
            "topic": config.mqtt_topic,
            "error": None,
        }
        # copia de solo lectura para el panel publicado (GitHub Pages); ver pitwall/reenvio.py
        self.reenvio = (reenvio.Reenvio(config.reenvio, config.mqtt_topic, self.hola)
                        if config.reenvio else None)

    def hola(self) -> dict[str, Any]:
        """Lo primero que recibe cada página: estado, historial y vueltas."""
        return {"tipo": "hola", "estado": self.estado, "historial": list(self.historial),
                "vueltas": [sin_sobres(v) for v in self.almacen.vueltas], "pd": self.pd,
                "github": self.github}

    async def difundir(self, datos: dict[str, Any]) -> None:
        if self.reenvio:
            self.reenvio.encolar(datos)
        texto = json.dumps(datos, ensure_ascii=False)
        for ws in list(self.clientes):
            try:
                await ws.send_str(texto)
            except (ConnectionResetError, RuntimeError):
                self.clientes.discard(ws)

    async def cambiar_estado(self, mqtt: str, error: str | None = None) -> None:
        if self.estado["mqtt"] == mqtt and self.estado["error"] == error:
            return
        self.estado = {**self.estado, "mqtt": mqtt, "error": error}
        await self.difundir(self.estado)

    async def recibir(self, payload: bytes, topic: str) -> dict[str, Any]:
        self.n += 1
        sobre = crear_sobre(payload, topic, time.time() * 1000, self.n)
        cerradas = self.seguimiento.nueva(sobre)  # si es START_LAP le añade sobre["vuelta"]
        await self._guardar_vueltas(cerradas)
        self.historial.append(sobre)
        self._registrar(sobre)
        await self.difundir(sobre)
        return sobre

    async def _guardar_vueltas(self, cerradas: list[dict]) -> None:
        for v in cerradas:
            self.almacen.anadir(v)
            log.info("vuelta %d cerrada (%s) y guardada", v["num"], v["estado"])
            await self.difundir({"tipo": "vuelta", "vuelta": sin_sobres(v)})

    async def revisar_vueltas(self) -> None:
        """Cierra por tiempo: gracia tras END_LAP, MAX_TIME agotado o silencio."""
        while True:
            await asyncio.sleep(1)
            await self._guardar_vueltas(self.seguimiento.revisar(time.time() * 1000))

    def _registrar(self, sobre: dict[str, Any]) -> None:
        if self.config.registro_dir is None:
            return
        try:
            self.config.registro_dir.mkdir(parents=True, exist_ok=True)
            dia = time.strftime("%Y-%m-%d", time.localtime(sobre["recibido_en"] / 1000))
            with open(self.config.registro_dir / f"sesion-{dia}.jsonl", "a", encoding="utf-8") as f:
                f.write(json.dumps(sobre, ensure_ascii=False) + "\n")
        except OSError as e:
            log.warning("no se pudo guardar el registro: %s", e)

    # ------------------------------------------------------------ MQTT

    async def escuchar_mqtt(self) -> None:
        c = self.config
        espera = REINTENTO_MIN_S
        while True:
            await self.cambiar_estado("conectando")
            try:
                async with aiomqtt.Client(c.mqtt_host, c.mqtt_port) as cliente:
                    await cliente.subscribe(c.mqtt_topic)
                    await self.cambiar_estado("conectado")
                    log.info("suscrito a %s en %s:%s", c.mqtt_topic, c.mqtt_host, c.mqtt_port)
                    espera = REINTENTO_MIN_S
                    async for m in cliente.messages:
                        sobre = await self.recibir(bytes(m.payload), str(m.topic))
                        log.info("#%d %s %s", sobre["n"], "válido" if sobre["valido"] else "INVÁLIDO",
                                 sobre["raw"][:120])
            except aiomqtt.MqttError as e:
                await self.cambiar_estado("desconectado", str(e))
                log.warning("MQTT: %s; reintento en %d s", e, espera)
                await asyncio.sleep(espera)
                espera = min(espera * 2, REINTENTO_MAX_S)

    # ------------------------------------------------------------ web

    async def ws_handler(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=20)
        await ws.prepare(request)
        await ws.send_str(json.dumps(self.hola(), ensure_ascii=False))
        self.clientes.add(ws)
        try:
            async for m in ws:  # la web no manda nada; solo esperamos a que cierre
                if m.type == WSMsgType.ERROR:
                    break
        finally:
            self.clientes.discard(ws)
        return ws

    async def api_pd(self, request: web.Request) -> web.Response:
        """POST /api/pd {"kp": número|null, "kd": número|null}: PD activo para las próximas vueltas."""
        datos, error = await leer_peticion(request)
        if error:
            return error
        problema = validar_pd(datos)
        if problema:
            return web.json_response({"error": problema}, status=400)
        self.pd = {"kp": datos["kp"], "kd": datos["kd"]}
        if self.ruta_pd:
            escribir_json(self.ruta_pd, self.pd)
        log.info("PD activo: Kp %s · Kd %s", self.pd["kp"], self.pd["kd"])
        await self.difundir({"tipo": "pd", **self.pd})
        return web.json_response(self.pd)

    async def api_issue(self, request: web.Request) -> web.Response:
        """POST /api/vueltas/{id}/issue: crea el Issue de una vuelta guardada (una sola vez)."""
        _, error = await leer_peticion(request)
        if error:
            return error
        if not self.github["activo"]:
            return web.json_response({"error": self.github["motivo"]}, status=503)
        id_ = request.match_info["id"]
        vuelta = self.almacen.buscar(id_)
        if vuelta is None:
            return web.json_response({"error": "vuelta no encontrada"}, status=404)
        if vuelta.get("issue"):
            return web.json_response({"error": "esta vuelta ya está en GitHub", "issue": vuelta["issue"]}, status=409)
        if id_ in self.guardando:
            return web.json_response({"error": "ya se está guardando"}, status=409)
        self.guardando.add(id_)
        try:
            c = self.config
            issue = await github.crear_issue(c.github_api, c.github_repo, c.github_token,
                                             github.titulo(vuelta), github.cuerpo(vuelta))
        except github.ErrorGitHub as e:
            log.warning("no se pudo crear el Issue de la vuelta %s: %s", vuelta["num"], e)
            return web.json_response({"error": str(e)}, status=502)
        finally:
            self.guardando.discard(id_)
        issue["fecha"] = round(time.time() * 1000)
        self.almacen.actualizar(id_, {"issue": issue})
        log.info("vuelta %s guardada en GitHub: Issue #%s", vuelta["num"], issue["numero"])
        await self.difundir({"tipo": "vuelta", "vuelta": sin_sobres(vuelta)})
        return web.json_response({"issue": issue})

    def crear_app(self) -> web.Application:
        app = web.Application()
        app.router.add_post("/api/pd", self.api_pd)
        app.router.add_post("/api/vueltas/{id}/issue", self.api_issue)

        async def indice(_request: web.Request) -> web.StreamResponse:
            return web.FileResponse(WEB_DIR / "index.html")

        app.router.add_get("/ws", self.ws_handler)
        app.router.add_get("/", indice)
        app.router.add_static("/", WEB_DIR)

        async def cerrar_ws(_app: web.Application) -> None:
            for ws in list(self.clientes):
                await ws.close()

        app.on_shutdown.append(cerrar_ws)
        return app


# ---------------------------------------------------------------- arranque

async def principal(config: Config) -> None:
    puente = Puente(config)
    runner = web.AppRunner(puente.crear_app())
    await runner.setup()
    await web.TCPSite(runner, config.http_host, config.http_port).start()
    log.info("panel en http://%s:%d", config.http_host, config.http_port)
    tareas = [asyncio.create_task(puente.revisar_vueltas())]
    if puente.reenvio:
        tareas.append(asyncio.create_task(puente.reenvio.ejecutar()))
    try:
        await puente.escuchar_mqtt()
    finally:
        for tarea in tareas:
            tarea.cancel()
        await asyncio.gather(*tareas, return_exceptions=True)
        await runner.cleanup()


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    load_dotenv(RAIZ / ".env")
    try:
        config = leer_config(dict(os.environ))
    except ErrorConfig as e:
        log.error("%s", e)
        return 2
    try:
        asyncio.run(principal(config))
    except KeyboardInterrupt:
        log.info("puente parado")
    except OSError as e:
        log.error("no se pudo abrir http://%s:%d: %s", config.http_host, config.http_port, e)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
