"""Reenvío de solo lectura a un broker público, para el panel publicado en GitHub Pages.

El puente escucha el broker del curso (solo se suscribe a MQTT_TOPIC, sin
comodines) y aquí publica, en OTRO broker público con WebSocket+TLS, una copia
de lo que ya manda a la web por su WebSocket. Todo cuelga de RELAY_TOPIC:

  <RELAY_TOPIC>/hola    foto retenida: estado, últimos sobres y vueltas
  <RELAY_TOPIC>/ws      cada mensaje de difundir(): sobre, estado, vuelta o pd
  <RELAY_TOPIC>/reloj   {"enviado_en", "sesion"} cada pocos segundos: el navegador corrige su reloj
  <RELAY_TOPIC>/puente  "online" / "offline" (retenido; "offline" también como last will)

Reglas:
- Nunca publica en el broker del curso (RELAY_HOST distinto de MQTT_HOST).
- Solo reenvía sobres de MQTT_TOPIC; cualquier otro topic se descarta.
- La foto no lleva la dirección del broker del curso ni nada de GitHub
  (solo los enlaces a Issues que ya forman parte del resumen de cada vuelta).
- Sin credenciales: el broker público no las pide y el panel tampoco las tiene.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import secrets
import socket
import ssl
import time
from dataclasses import dataclass
from typing import Any, Callable

import aiomqtt

log = logging.getLogger("puente.reenvio")

# Foto …/hola. 64 KB caben de sobra en cualquier broker público y bajan rápido
# en el móvil; son unos 190 sobres (~10 vueltas de ~19 mensajes).
FOTO_MAX_KB = 64
FOTO_SOBRES = 200   # tope por número antes de mirar el tamaño
FOTO_VUELTAS = 50
FOTO_CADA_S = 2.0   # como mucho una foto nueva cada 2 s, y solo si algo cambió
RELOJ_CADA_S = 5.0
COLA_MAX = 500
REINTENTO_MIN_S = 1
REINTENTO_MAX_S = 30

TOPIC_VALIDO = re.compile(r"^[A-Za-z0-9_\-]+(/[A-Za-z0-9_\-]+)+$")
SI = {"1", "true", "si", "sí", "yes"}
NO = {"0", "false", "no"}
GITHUB_SOLO_LECTURA = {"activo": False, "repo": None, "motivo": "Panel de solo lectura."}


def _ips(host: str) -> set[str]:
    try:
        return {info[4][0] for info in socket.getaddrinfo(host, None)}
    except (OSError, UnicodeError):
        return set()  # sin red o nombre desconocido: se queda solo la comparación por nombre


def mismo_broker(a: str, b: str) -> bool:
    """¿Son el mismo servidor? Por nombre o por IP (localhost y 127.0.0.1 lo son)."""
    a, b = a.strip().lower(), b.strip().lower()
    return a == b or bool(_ips(a) & _ips(b))


@dataclass(frozen=True)
class ConfigReenvio:
    host: str
    port: int
    topic: str
    tls: bool = True


def leer_config(entorno: dict[str, str], mqtt_host: str, mqtt_topic: str) -> ConfigReenvio | None:
    """None si el reenvío está apagado (sin RELAY_HOST ni RELAY_TOPIC). ValueError si está mal."""
    host = (entorno.get("RELAY_HOST") or "").strip()
    topic = (entorno.get("RELAY_TOPIC") or "").strip()
    if not host and not topic:
        return None
    if not host or not topic:
        raise ValueError("para reenviar hacen falta RELAY_HOST y RELAY_TOPIC (o ninguno de los dos)")
    if mismo_broker(host, mqtt_host):
        raise ValueError("RELAY_HOST no puede ser el broker del curso (MQTT_HOST): ahí el puente solo escucha")
    if not TOPIC_VALIDO.match(topic):
        raise ValueError(f"RELAY_TOPIC debe ser del tipo motorbits/pitwall/<id>, sin comodines ni / inicial, "
                         f"no {topic!r}")
    if "+" in mqtt_topic or "#" in mqtt_topic:
        raise ValueError("con el reenvío activo, MQTT_TOPIC no puede llevar comodines (+ o #): "
                         "solo se reenvía el topic del equipo")

    tls_texto = (entorno.get("RELAY_TLS") or "1").strip().lower()
    if tls_texto not in SI | NO:
        raise ValueError(f"RELAY_TLS debe ser 1 o 0, no {tls_texto!r}")
    tls = tls_texto in SI
    puerto_texto = (entorno.get("RELAY_PORT") or ("8883" if tls else "1883")).strip()
    try:
        puerto = int(puerto_texto)
    except ValueError:
        raise ValueError(f"RELAY_PORT debe ser un número de puerto, no {puerto_texto!r}") from None
    if not 1 <= puerto <= 65535:
        raise ValueError(f"RELAY_PORT fuera de rango: {puerto}")
    return ConfigReenvio(host=host, port=puerto, topic=topic, tls=tls)


def _ahora_ms() -> float:
    return round(time.time() * 1000, 1)


def _json(datos: Any) -> bytes:
    return json.dumps(datos, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def para_reenviar(datos: dict[str, Any], mqtt_topic: str) -> dict[str, Any] | None:
    """Lo que sale al broker público por cada mensaje de difundir(), o None si no sale."""
    tipo = datos.get("tipo")
    if tipo == "mensaje":
        return datos if datos.get("topic") == mqtt_topic else None
    if tipo == "estado":
        return {**datos, "broker": None}  # la dirección del broker del curso no se publica
    if tipo in ("vuelta", "pd"):
        return datos
    return None


def foto(hola: dict[str, Any], mqtt_topic: str, ahora: float, sesion: str = "",
         max_kb: float = FOTO_MAX_KB) -> tuple[bytes, dict[str, Any]]:
    """Foto para …/hola: la misma forma que el «hola» del WebSocket, recortada a max_kb.

    Si pasa del límite se quitan primero los sobres más antiguos y después las
    vueltas más antiguas. Devuelve los bytes y un resumen para el log.
    """
    historial = [s for s in hola["historial"] if s.get("topic") == mqtt_topic][-FOTO_SOBRES:]
    vueltas = list(hola["vueltas"])[-FOTO_VUELTAS:]
    base = {
        "tipo": "hola",
        "estado": {**hola["estado"], "broker": None},
        "pd": hola.get("pd"),
        "github": GITHUB_SOLO_LECTURA,
        "enviado_en": ahora,
        "sesion": sesion,
    }
    limite = max_kb * 1024
    recortada = False
    while True:
        texto = _json({**base, "historial": historial, "vueltas": vueltas})
        if len(texto) <= limite or (not historial and not vueltas):
            break
        recortada = True
        if historial:
            historial = historial[max(1, len(historial) // 4):]
        else:
            vueltas = vueltas[max(1, len(vueltas) // 4):]
    info = {"kb": round(len(texto) / 1024, 1), "sobres": len(historial), "vueltas": len(vueltas),
            "recortada": recortada}
    return texto, info


class Reenvio:
    """Publica en el broker público lo que el puente difunde. Nunca se suscribe a nada."""

    def __init__(self, config: ConfigReenvio, mqtt_topic: str, hola: Callable[[], dict[str, Any]],
                 crear_cliente: Callable[[], Any] | None = None):
        self.config = config
        self.mqtt_topic = mqtt_topic
        self.hola = hola
        self.cola: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=COLA_MAX)
        self.foto_pendiente = True
        self.ultima_foto: dict[str, Any] | None = None
        # cambia en cada arranque: el panel no mezcla la numeración ni fotos de otra sesión
        self.sesion = secrets.token_hex(4)
        self._crear_cliente = crear_cliente or self._cliente_mqtt

    def topic(self, sub: str) -> str:
        return f"{self.config.topic}/{sub}"

    def encolar(self, datos: dict[str, Any]) -> None:
        """Lo llama difundir(): no espera a la red. Si la cola se llena, la foto lo recupera."""
        self.foto_pendiente = True
        r = para_reenviar(datos, self.mqtt_topic)
        if r is None:
            return
        try:
            self.cola.put_nowait(r)
        except asyncio.QueueFull:
            log.warning("reenvío: cola llena, se descarta un mensaje (irá en la próxima foto)")

    def _cliente_mqtt(self) -> aiomqtt.Client:
        c = self.config
        return aiomqtt.Client(
            c.host, c.port,
            identifier=f"motorbits-pitwall-{secrets.token_hex(4)}",
            will=aiomqtt.Will(self.topic("puente"), "offline", qos=1, retain=True),
            tls_context=ssl.create_default_context() if c.tls else None,  # verifica el certificado
        )

    async def publicar_foto(self, cliente: Any) -> None:
        texto, info = foto(self.hola(), self.mqtt_topic, _ahora_ms(), self.sesion)
        self.foto_pendiente = False
        await cliente.publish(self.topic("hola"), texto, qos=1, retain=True)
        self.ultima_foto = info
        if info["recortada"]:
            log.warning("foto hola: %.1f KB (recortada a %d sobres y %d vueltas para no pasar de %d KB)",
                        info["kb"], info["sobres"], info["vueltas"], FOTO_MAX_KB)
        else:
            log.info("foto hola: %.1f KB (%d sobres, %d vueltas)", info["kb"], info["sobres"], info["vueltas"])

    async def ejecutar(self) -> None:
        c = self.config
        espera = REINTENTO_MIN_S
        while True:
            try:
                async with self._crear_cliente() as cliente:
                    try:
                        await cliente.publish(self.topic("puente"), "online", qos=1, retain=True)
                        while not self.cola.empty():  # lo atrasado ya va en la foto
                            self.cola.get_nowait()
                        await self.publicar_foto(cliente)
                        log.info("reenvío de solo lectura activo: %s:%d %s/# (solo %s)",
                                 c.host, c.port, c.topic, self.mqtt_topic)
                        espera = REINTENTO_MIN_S
                        await self._bucle(cliente)
                    except asyncio.CancelledError:
                        with contextlib.suppress(Exception):
                            await asyncio.wait_for(
                                cliente.publish(self.topic("puente"), "offline", qos=1, retain=True), 2)
                        raise
            except aiomqtt.MqttError as e:
                log.warning("reenvío: %s; reintento en %d s", e, espera)
                await asyncio.sleep(espera)
                espera = min(espera * 2, REINTENTO_MAX_S)

    async def _bucle(self, cliente: Any) -> None:
        ultima_foto = time.monotonic()
        ultimo_reloj = 0.0
        while True:
            try:
                datos = await asyncio.wait_for(self.cola.get(), timeout=0.5)
            except asyncio.TimeoutError:
                datos = None
            if datos is not None:
                await cliente.publish(self.topic("ws"), _json({**datos, "enviado_en": _ahora_ms(), "sesion": self.sesion}), qos=0)
            t = time.monotonic()
            if self.foto_pendiente and t - ultima_foto >= FOTO_CADA_S:
                await self.publicar_foto(cliente)
                ultima_foto = t
            if t - ultimo_reloj >= RELOJ_CADA_S:
                await cliente.publish(self.topic("reloj"), _json({"enviado_en": _ahora_ms(), "sesion": self.sesion}), qos=0)
                ultimo_reloj = t
