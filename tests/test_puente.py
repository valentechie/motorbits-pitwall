import asyncio
import json

import pytest
from aiohttp.test_utils import TestClient, TestServer

import puente
from puente import Config, ErrorConfig, Puente, crear_sobre, leer_config

ENTORNO = {"MQTT_HOST": "localhost", "MQTT_PORT": "1883", "MQTT_TOPIC": "/SETR/2026/12/"}
VALIDO = b'{"team_name":"MotorBits","id":"12","action":"START_LAP"}'


# ---------------------------------------------------------------- configuración

def test_config_minima_con_valores_por_defecto():
    c = leer_config(ENTORNO)
    assert (c.mqtt_host, c.mqtt_port, c.mqtt_topic) == ("localhost", 1883, "/SETR/2026/12/")
    assert (c.http_host, c.http_port) == ("127.0.0.1", 8000)
    assert c.registro_dir == puente.RAIZ / "data"


def test_config_sin_registro():
    assert leer_config({**ENTORNO, "REGISTRO_DIR": ""}).registro_dir is None


@pytest.mark.parametrize("falta", ["MQTT_HOST", "MQTT_PORT", "MQTT_TOPIC"])
def test_config_falta_variable(falta):
    entorno = {k: v for k, v in ENTORNO.items() if k != falta}
    with pytest.raises(ErrorConfig, match=falta):
        leer_config(entorno)


@pytest.mark.parametrize("valor", ["abc", "0", "70000"])
def test_config_puerto_incorrecto(valor):
    with pytest.raises(ErrorConfig, match="MQTT_PORT"):
        leer_config({**ENTORNO, "MQTT_PORT": valor})


# ---------------------------------------------------------------- sobres

def test_sobre_valido():
    s = crear_sobre(VALIDO, "/SETR/2026/12/", 1766166124786.0, 1)
    assert s == {
        "tipo": "mensaje", "n": 1, "recibido_en": 1766166124786.0, "topic": "/SETR/2026/12/",
        "raw": VALIDO.decode(), "valido": True, "errores": [],
        "msg": {"team_name": "MotorBits", "id": "12", "action": "START_LAP"},
    }


def test_sobre_no_json():
    s = crear_sobre(b"prueba", "t", 0, 2)
    assert not s["valido"] and s["msg"] is None and s["raw"] == "prueba"
    assert s["errores"] == ["no es JSON: carácter inesperado en la posición 0"]


def test_sobre_bytes_no_utf8_no_rompe():
    s = crear_sobre(b"\xff", "t", 0, 3)
    assert not s["valido"] and s["raw"] == "\ufffd"


# ---------------------------------------------------------------- web y WebSocket

def _config(tmp_path):
    return Config("localhost", 1883, "/SETR/2026/12/", "127.0.0.1", 0, tmp_path / "data")


def _con_cliente(tmp_path, prueba):
    async def ejecutar():
        p = Puente(_config(tmp_path))
        async with TestClient(TestServer(p.crear_app())) as cliente:
            await prueba(p, cliente)
    asyncio.run(ejecutar())


def test_sirve_la_pagina(tmp_path):
    async def prueba(_p, cliente):
        r = await cliente.get("/")
        assert r.status == 200 and "<html" in await r.text()
        assert (await cliente.get("/no-existe.js")).status == 404
    _con_cliente(tmp_path, prueba)


def test_ws_historial_estado_y_mensajes(tmp_path):
    async def prueba(p, cliente):
        await p.recibir(VALIDO, "/SETR/2026/12/")          # llega antes de abrir la página

        ws = await cliente.ws_connect("/ws")
        hola = json.loads((await ws.receive()).data)
        assert hola["tipo"] == "hola"
        assert hola["estado"]["broker"] == "localhost:1883"
        assert [s["n"] for s in hola["historial"]] == [1]

        await p.cambiar_estado("conectado")
        assert json.loads((await ws.receive()).data)["mqtt"] == "conectado"

        await p.recibir(b"prueba", "/SETR/2026/12/")
        s = json.loads((await ws.receive()).data)
        assert (s["tipo"], s["n"], s["valido"]) == ("mensaje", 2, False)
        await ws.close()
    _con_cliente(tmp_path, prueba)


def test_registro_jsonl(tmp_path):
    async def prueba(p, _cliente):
        await p.recibir(VALIDO, "t")
        await p.recibir(b"prueba", "t")
    _con_cliente(tmp_path, prueba)
    (archivo,) = (tmp_path / "data").glob("sesion-*.jsonl")
    lineas = [json.loads(l) for l in archivo.read_text(encoding="utf-8").splitlines()]
    assert [l["valido"] for l in lineas] == [True, False]


def test_estado_repetido_no_se_reenvia(tmp_path):
    async def prueba(p, cliente):
        ws = await cliente.ws_connect("/ws")
        await ws.receive()  # hola
        await p.cambiar_estado("conectando")  # ya estaba así: no se envía
        await p.cambiar_estado("desconectado", "sin broker")
        e = json.loads((await ws.receive()).data)
        assert (e["mqtt"], e["error"]) == ("desconectado", "sin broker")
        await ws.close()
    _con_cliente(tmp_path, prueba)


def test_el_puente_no_publica():
    # Regla del proyecto: el puente solo escucha.
    codigo = (puente.RAIZ / "puente.py").read_text(encoding="utf-8")
    assert ".publish(" not in codigo
