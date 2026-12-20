"""Reenvío de solo lectura al broker público (pitwall/reenvio.py). Sin red: cliente MQTT falso."""

import asyncio
import json

import pytest

import puente
from pitwall import reenvio
from puente import Config, ErrorConfig, Puente, leer_config

TOPIC = "/SETR/2026/12/"
BASE = {"MQTT_HOST": "193.147.79.117", "MQTT_PORT": "21883", "MQTT_TOPIC": TOPIC}
RELAY = {"RELAY_HOST": "broker.hivemq.com", "RELAY_TOPIC": "motorbits/pitwall/abc123"}
START = b'{"team_name":"MotorBits","id":"12","action":"START_LAP"}'


# ---------------------------------------------------------------- configuración

def test_sin_relay_todo_sigue_igual():
    assert leer_config(BASE).reenvio is None


def test_relay_por_defecto_tls_8883():
    r = leer_config({**BASE, **RELAY}).reenvio
    assert (r.host, r.port, r.topic, r.tls) == ("broker.hivemq.com", 8883, "motorbits/pitwall/abc123", True)


def test_relay_sin_tls_1883():
    r = leer_config({**BASE, **RELAY, "RELAY_TLS": "0"}).reenvio
    assert (r.port, r.tls) == (1883, False)


@pytest.mark.parametrize("extra, texto", [
    ({"RELAY_HOST": "broker.hivemq.com"}, "RELAY_TOPIC"),
    ({"RELAY_TOPIC": "motorbits/pitwall/x"}, "RELAY_HOST"),
    ({**RELAY, "RELAY_HOST": "193.147.79.117"}, "broker del curso"),
    ({**RELAY, "RELAY_HOST": "LOCALHOST", "MQTT_HOST": "localhost"}, "broker del curso"),
    ({**RELAY, "RELAY_HOST": "127.0.0.1", "MQTT_HOST": "localhost"}, "broker del curso"),
    ({**RELAY, "RELAY_TOPIC": "motorbits/#"}, "RELAY_TOPIC"),
    ({**RELAY, "RELAY_TOPIC": "/motorbits/pitwall/x"}, "RELAY_TOPIC"),
    ({**RELAY, "RELAY_TOPIC": "solo"}, "RELAY_TOPIC"),
    ({**RELAY, "MQTT_TOPIC": "/SETR/2026/#"}, "comodines"),
    ({**RELAY, "MQTT_TOPIC": "/SETR/+/12/"}, "comodines"),
    ({**RELAY, "RELAY_PORT": "web"}, "RELAY_PORT"),
    ({**RELAY, "RELAY_TLS": "quizá"}, "RELAY_TLS"),
])
def test_relay_mal_configurado(extra, texto):
    with pytest.raises(ErrorConfig, match=texto):
        leer_config({**BASE, **extra})


# ---------------------------------------------------------------- qué sale y qué no

def _sobre(n, topic=TOPIC, relleno=""):
    s = puente.crear_sobre(START, topic, 1797702124786.0 + n, n)
    s["raw"] += relleno
    return s


def test_solo_se_reenvia_el_topic_del_equipo():
    assert reenvio.para_reenviar(_sobre(1), TOPIC) is not None
    assert reenvio.para_reenviar(_sobre(2, "/SETR/2026/13/"), TOPIC) is None
    assert reenvio.para_reenviar(_sobre(3, "/SETR/2026/12/otro"), TOPIC) is None


def test_estado_sin_broker_del_curso_y_tipos_desconocidos_fuera():
    e = reenvio.para_reenviar({"tipo": "estado", "mqtt": "conectado", "broker": "193.147.79.117:21883",
                               "topic": TOPIC, "error": None}, TOPIC)
    assert e["broker"] is None and e["mqtt"] == "conectado"
    assert reenvio.para_reenviar({"tipo": "hola"}, TOPIC) is None
    assert reenvio.para_reenviar({"tipo": "otra_cosa"}, TOPIC) is None
    assert reenvio.para_reenviar({"tipo": "pd", "kp": 1, "kd": 2}, TOPIC) is not None


def _hola(sobres, vueltas=()):
    return {"tipo": "hola", "estado": {"tipo": "estado", "mqtt": "conectado", "broker": "193.147.79.117:21883",
                                       "topic": TOPIC, "error": None},
            "historial": sobres, "vueltas": list(vueltas), "pd": {"kp": None, "kd": None},
            "github": {"activo": True, "repo": "valentechie/motorbits-pitwall", "motivo": None}}


def test_foto_sin_broker_ni_github_y_solo_nuestro_topic():
    texto, info = reenvio.foto(_hola([_sobre(1), _sobre(2, "/otro/"), _sobre(3)]), TOPIC, 5.0, "abcd")
    d = json.loads(texto)
    assert (d["tipo"], d["enviado_en"], d["sesion"]) == ("hola", 5.0, "abcd")
    assert d["estado"]["broker"] is None
    assert "193.147.79.117" not in texto.decode()
    assert d["github"] == {"activo": False, "repo": None, "motivo": "Panel de solo lectura."}
    assert "valentechie/motorbits-pitwall" not in texto.decode()
    assert [s["n"] for s in d["historial"]] == [1, 3]
    assert info == {"kb": info["kb"], "sobres": 2, "vueltas": 0, "recortada": False}


def test_foto_se_recorta_por_los_sobres_mas_antiguos():
    sobres = [_sobre(n, relleno=" " * 900) for n in range(1, 151)]  # ~1 KB cada uno
    texto, info = reenvio.foto(_hola(sobres), TOPIC, 0, "s", max_kb=64)
    d = json.loads(texto)
    assert len(texto) <= 64 * 1024
    assert info["recortada"] and info["sobres"] == len(d["historial"]) < 150
    assert d["historial"][-1]["n"] == 150  # lo último siempre se queda


def test_foto_tope_de_sobres_y_vueltas():
    sobres = [_sobre(n) for n in range(1, reenvio.FOTO_SOBRES + 51)]
    vueltas = [{"id": f"v{i}", "num": i} for i in range(reenvio.FOTO_VUELTAS + 10)]
    _, info = reenvio.foto(_hola(sobres, vueltas), TOPIC, 0)
    assert (info["sobres"], info["vueltas"]) == (reenvio.FOTO_SOBRES, reenvio.FOTO_VUELTAS)


# ---------------------------------------------------------------- integración con el puente

class ClienteFalso:
    def __init__(self):
        self.publicado = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    async def publish(self, topic, payload=None, qos=0, retain=False):
        if isinstance(payload, bytes):
            payload = payload.decode()
        self.publicado.append((topic, payload, retain))


def test_puente_reenvia_al_broker_publico(tmp_path, monkeypatch, caplog):
    monkeypatch.setattr(reenvio, "FOTO_CADA_S", 0.0)
    cfg_relay = reenvio.ConfigReenvio("broker.hivemq.com", 8883, "motorbits/pitwall/abc123")
    config = Config("193.147.79.117", 21883, TOPIC, "127.0.0.1", 0, None, reenvio=cfg_relay)
    falso = ClienteFalso()
    caplog.set_level("INFO", logger="puente.reenvio")

    async def ejecutar():
        p = Puente(config)
        p.reenvio._crear_cliente = lambda: falso
        tarea = asyncio.create_task(p.reenvio.ejecutar())
        await asyncio.sleep(0.05)
        await p.recibir(START, TOPIC)
        await p.difundir(_sobre(99, "/SETR/2026/13/"))  # de otro equipo: no debe salir
        await p.cambiar_estado("conectado")
        await asyncio.sleep(0.7)
        tarea.cancel()
        await asyncio.gather(tarea, return_exceptions=True)

    asyncio.run(ejecutar())
    base = "motorbits/pitwall/abc123/"
    topics = [t for t, _, _ in falso.publicado]
    assert all(t.startswith(base) for t in topics)
    assert falso.publicado[0] == (base + "puente", "online", True)
    assert falso.publicado[-1] == (base + "puente", "offline", True)
    ws = [json.loads(p) for t, p, _ in falso.publicado if t == base + "ws"]
    assert [d["tipo"] for d in ws] == ["mensaje", "estado"]
    assert ws[0]["topic"] == TOPIC and isinstance(ws[0]["enviado_en"], float)
    sesiones = {json.loads(p)["sesion"] for t, p, _ in falso.publicado if t != base + "puente"}
    assert len(sesiones) == 1 and len(sesiones.pop()) == 8
    assert ws[1]["broker"] is None
    fotos = [(json.loads(p), r) for t, p, r in falso.publicado if t == base + "hola"]
    assert len(fotos) >= 2 and all(r for _, r in fotos)
    assert [s["n"] for s in fotos[-1][0]["historial"]] == [1]
    assert any(t == base + "reloj" for t in topics)
    assert not any("193.147.79.117" in p for _, p, _ in falso.publicado)
    assert "foto hola:" in caplog.text and "KB" in caplog.text


def test_cliente_real_con_last_will_y_tls():
    cfg = reenvio.ConfigReenvio("broker.hivemq.com", 8883, "motorbits/pitwall/abc123")

    async def crear():
        return reenvio.Reenvio(cfg, TOPIC, dict)._cliente_mqtt()  # no conecta hasta el async with

    paho = asyncio.run(crear())._client
    assert (paho._will_topic, paho._will_payload, paho._will_retain) == (
        b"motorbits/pitwall/abc123/puente", b"offline", True)
    assert paho._ssl is True and paho._ssl_context.verify_mode.name == "CERT_REQUIRED"


def test_puente_py_sigue_sin_publicar():
    codigo = (puente.RAIZ / "puente.py").read_text(encoding="utf-8")
    assert ".publish(" not in codigo
