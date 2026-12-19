import asyncio
import json

import pytest
from aiohttp.test_utils import TestClient, TestServer

import puente
from puente import validar_pd

START = b'{"team_name":"MotorBits","id":"12","action":"START_LAP"}'


@pytest.mark.parametrize("datos", [{"kp": 190, "kd": 350}, {"kp": 0, "kd": 12.5}, {"kp": None, "kd": None}])
def test_pd_valido(datos):
    assert validar_pd(datos) is None


@pytest.mark.parametrize("datos, motivo", [
    ({"kp": -1, "kd": 3}, "negativo"),
    ({"kp": "190", "kd": 3}, "número"),
    ({"kp": True, "kd": 3}, "número"),
    ({"kp": float("nan"), "kd": 3}, "número"),
    ({"kp": 1}, "se esperaba"),
    ({"kp": 1, "kd": 2, "ki": 3}, "se esperaba"),
    ([1, 2], "se esperaba"),
])
def test_pd_invalido(datos, motivo):
    assert motivo in validar_pd(datos)


def _con_puente(tmp_path, prueba):
    config = puente.Config("localhost", 1883, "t", "127.0.0.1", 0, None, tmp_path / "vueltas.json")

    async def ejecutar():
        p = puente.Puente(config)
        async with TestClient(TestServer(p.crear_app())) as cliente:
            origen = str(cliente.make_url("")).rstrip("/")
            await prueba(p, cliente, origen)
    asyncio.run(ejecutar())


def test_post_pd_guarda_difunde_y_se_asigna_en_el_start_lap(tmp_path):
    async def prueba(p, cliente, origen):
        ws = await cliente.ws_connect("/ws")
        assert json.loads((await ws.receive()).data)["pd"] == {"kp": None, "kd": None}

        r = await cliente.post("/api/pd", json={"kp": 190, "kd": 350}, headers={"Origin": origen})
        assert r.status == 200 and await r.json() == {"kp": 190, "kd": 350}
        assert json.loads((await ws.receive()).data) == {"tipo": "pd", "kp": 190, "kd": 350}

        sobre = await p.recibir(START, "t")
        assert (sobre["vuelta"]["kp"], sobre["vuelta"]["kd"]) == (190, 350)

        # cambiarlo a mitad de vuelta no toca la vuelta en curso
        await cliente.post("/api/pd", json={"kp": 170, "kd": 350}, headers={"Origin": origen})
        assert p.seguimiento.actual[0]["vuelta"]["kp"] == 190
        await ws.close()

    _con_puente(tmp_path, prueba)
    assert json.loads((tmp_path / "pd.json").read_text()) == {"kp": 170, "kd": 350}

    # al reiniciar el puente, el PD activo sigue ahí
    config = puente.Config("localhost", 1883, "t", "127.0.0.1", 0, None, tmp_path / "vueltas.json")
    assert puente.Puente(config).pd == {"kp": 170, "kd": 350}


@pytest.mark.parametrize("cabeceras, estado", [
    ({}, 403),                                              # sin Origin
    ({"Origin": "https://evil.example"}, 403),              # otra web (CSRF)
    ({"Origin": "ORIGEN", "Host": "evil.example"}, 403),    # DNS rebinding
])
def test_post_pd_rechaza_origenes_ajenos(tmp_path, cabeceras, estado):
    async def prueba(p, cliente, origen):
        h = {k: (origen if v == "ORIGEN" else v) for k, v in cabeceras.items()}
        r = await cliente.post("/api/pd", json={"kp": 1, "kd": 2}, headers=h)
        assert r.status == estado
        assert p.pd == {"kp": None, "kd": None}
    _con_puente(tmp_path, prueba)


def test_post_pd_errores_de_formato(tmp_path):
    async def prueba(p, cliente, origen):
        r = await cliente.post("/api/pd", data="kp=1", headers={"Origin": origen, "Content-Type": "text/plain"})
        assert r.status == 415
        r = await cliente.post("/api/pd", data="{roto", headers={"Origin": origen, "Content-Type": "application/json"})
        assert r.status == 400
        r = await cliente.post("/api/pd", json={"kp": -3, "kd": 2}, headers={"Origin": origen})
        assert r.status == 400 and "negativo" in (await r.json())["error"]
    _con_puente(tmp_path, prueba)
