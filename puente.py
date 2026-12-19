"""Puente MQTT -> WebSocket del panel motorbits-pitwall.

- Se suscribe al topic del coche (solo escucha: nunca publica nada).
- Valida cada mensaje con pitwall.validacion y lo envuelve en un "sobre"
  con la hora de recepción, porque los mensajes del coche no traen hora.
- Reenvía los sobres a las páginas abiertas por WebSocket (/ws).
- Sirve la carpeta web/ en http://127.0.0.1:8000.

La configuración (broker, puerto, topic) se lee de .env; ver .env.example.

    python puente.py
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import aiomqtt
from aiohttp import WSMsgType, web
from dotenv import load_dotenv

from pitwall.validacion import validar

RAIZ = Path(__file__).resolve().parent
WEB_DIR = RAIZ / "web"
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

    registro = entorno.get("REGISTRO_DIR", "data")
    return Config(
        mqtt_host=entorno["MQTT_HOST"],
        mqtt_port=puerto("MQTT_PORT"),
        mqtt_topic=entorno["MQTT_TOPIC"],
        http_host=entorno.get("HTTP_HOST") or "127.0.0.1",
        http_port=puerto("HTTP_PORT", "8000"),
        registro_dir=(RAIZ / registro) if registro else None,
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


# ---------------------------------------------------------------- estado compartido

class Puente:
    def __init__(self, config: Config):
        self.config = config
        self.clientes: set[web.WebSocketResponse] = set()
        self.historial: deque[dict[str, Any]] = deque(maxlen=HISTORIAL_MAX)
        self.n = 0
        self.estado: dict[str, Any] = {
            "tipo": "estado",
            "mqtt": "conectando",
            "broker": f"{config.mqtt_host}:{config.mqtt_port}",
            "topic": config.mqtt_topic,
            "error": None,
        }

    async def difundir(self, datos: dict[str, Any]) -> None:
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
        self.historial.append(sobre)
        self._registrar(sobre)
        await self.difundir(sobre)
        return sobre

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
        await ws.send_str(json.dumps(
            {"tipo": "hola", "estado": self.estado, "historial": list(self.historial)},
            ensure_ascii=False,
        ))
        self.clientes.add(ws)
        try:
            async for m in ws:  # la web no manda nada; solo esperamos a que cierre
                if m.type == WSMsgType.ERROR:
                    break
        finally:
            self.clientes.discard(ws)
        return ws

    def crear_app(self) -> web.Application:
        app = web.Application()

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
    try:
        await puente.escuchar_mqtt()
    finally:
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
