import asyncio
import json
import re
from pathlib import Path

import pytest
from aiohttp.test_utils import TestClient, TestServer

import puente
from pitwall import vueltas as vu
from pitwall.vueltas import Almacen, Seguimiento, resumir

RAIZ = Path(__file__).resolve().parent.parent
FIXTURES = sorted((Path(__file__).parent / "fixtures" / "vueltas").glob("*.json"))
T0 = 1797702124786


def _fixture(ruta):
    return json.loads(ruta.read_text(encoding="utf-8"))


# ---------------------------------------------------------------- mismo resultado que vuelta.js

@pytest.mark.parametrize("ruta", FIXTURES, ids=lambda r: r.stem)
def test_resumen_igual_que_el_panel(ruta):
    fx = _fixture(ruta)
    r = resumir(fx["sobres"], fx["ahora"], fx["interrumpida"])
    e = fx["esperado"]
    for campo in ("estado", "perdidas", "visible", "obstaculo", "pings_recibidos", "pings_esperados", "pings_perdidos"):
        assert r[campo] == e[campo], campo
    for campo in ("tiempo", "parada", "buscando"):
        assert (r[campo] is None) == (e[campo] is None), campo
        if e[campo] is not None:
            assert r[campo] == pytest.approx(e[campo], abs=0.002), campo
    assert [(b["ini"], b["dur"]) for b in r["busquedas"]] == \
        [(pytest.approx(b["ini"], abs=0.002), None if b["dur"] is None else pytest.approx(b["dur"], abs=0.002))
         for b in e["busquedas"]]


def _constante(texto, nombre):
    m = re.search(rf"export const {nombre} = ([^;]+);", texto)
    return eval(m.group(1), {"PING_PERIOD_MS": vu.PING_PERIOD_MS})  # noqa: S307 (expresiones simples del repo)


def test_constantes_iguales_que_en_la_web():
    config = (RAIZ / "web/js/config.js").read_text(encoding="utf-8")
    vuelta = (RAIZ / "web/js/vuelta.js").read_text(encoding="utf-8")
    for n in ("PING_PERIOD_MS", "LINE_TOLERANCE_MS", "MAX_TIME_MS"):
        assert _constante(config, n) == getattr(vu, n), n
    for n in ("GRACIA_VISIBLE_MS", "MARGEN_PING_MS", "SILENCIO_MS"):
        assert _constante(vuelta, n) == getattr(vu, n), n
    assert re.search(rf"const MARGEN_MAX_TIME_MS = {vu.MARGEN_MAX_TIME_MS};", vuelta)


# ---------------------------------------------------------------- cuándo se cierra una vuelta

def _ok(t, action, **extra):
    return {"recibido_en": T0 + t, "valido": True, "errores": [], "raw": "",
            "msg": {"team_name": "MotorBits", "id": "12", "action": action, **extra}}


def _seguimiento(por_dia=0, pd=None):
    return Seguimiento(lambda fecha: por_dia, lambda: pd or {}, "local")


def test_start_lap_recibe_id_num_pd_y_origen():
    s = _seguimiento(por_dia=3, pd={"kp": 190, "kd": 350})
    sobre = _ok(0, "START_LAP")
    assert s.nueva(sobre) == []
    assert sobre["vuelta"]["num"] == 4
    assert (sobre["vuelta"]["kp"], sobre["vuelta"]["kd"], sobre["vuelta"]["origen"]) == (190, 350, "local")


def test_se_cierra_con_visible_line():
    s = _seguimiento()
    for m in [_ok(0, "START_LAP"), _ok(5, "PING", time=5), _ok(24000, "OBSTACLE_DETECTED", distance=11),
              _ok(24013, "END_LAP", time=24013)]:
        assert s.nueva(m) == []
    (v,) = s.nueva(_ok(24026, "VISIBLE_LINE", value=88.5))
    assert (v["estado"], v["tiempo"], v["visible"], v["num"]) == ("terminada", 24.013, 88.5, 1)
    assert len(v["sobres"]) == 5 and s.actual is None


def test_se_cierra_tras_la_gracia_sin_visible_line():
    s = _seguimiento()
    s.nueva(_ok(0, "START_LAP"))
    s.nueva(_ok(20000, "END_LAP", time=20000))
    assert s.revisar(T0 + 21000) == []
    (v,) = s.revisar(T0 + 22500)
    assert v["estado"] == "terminada" and v["visible"] is None
    assert "Vuelta 1 sin VISIBLE_LINE." in [a["titulo"] for a in v["avisos"]]


def test_mensaje_tras_end_lap_cierra_la_vuelta_y_queda_fuera():
    s = _seguimiento()
    s.nueva(_ok(0, "START_LAP"))
    s.nueva(_ok(20000, "END_LAP", time=20000))
    (v,) = s.nueva(_ok(20500, "PING", time=20500))
    assert len(v["sobres"]) == 2 and s.actual is None


def test_start_lap_sin_end_lap_cierra_la_anterior():
    s = _seguimiento()
    s.nueva(_ok(0, "START_LAP"))
    s.nueva(_ok(3, "PING", time=3))
    (v,) = s.nueva(_ok(5000, "START_LAP"))
    assert v["estado"] == "sin_end_lap"
    assert s.actual is not None and len(s.actual) == 1


def test_se_cierra_por_max_time():
    s = _seguimiento()
    for m in [_ok(0, "START_LAP"), _ok(2, "PING", time=2), _ok(3000, "LINE_LOST"), _ok(3002, "INIT_LINE_SEARCH"),
              _ok(4001, "PING", time=4001), _ok(8001, "PING", time=8001)]:
        s.nueva(m)
    assert s.revisar(T0 + 8100) == []  # 8,1 - 2,7 = 5,4 s: aún dentro del margen
    (v,) = s.revisar(T0 + 8300)
    assert v["estado"] == "max_time" and v["parada"] == pytest.approx(7.7)


def test_se_cierra_por_silencio():
    s = _seguimiento()
    s.nueva(_ok(0, "START_LAP"))
    s.nueva(_ok(4, "PING", time=4))
    assert s.revisar(T0 + 10000) == []
    (v,) = s.revisar(T0 + 13000)
    assert v["estado"] == "silencio"


def test_sin_vuelta_abierta_no_hace_nada():
    s = _seguimiento()
    assert s.nueva(_ok(0, "PING", time=0)) == [] and s.revisar(T0) == []


# ---------------------------------------------------------------- archivo

def test_almacen_persiste_y_numera_por_dia(tmp_path):
    ruta = tmp_path / "data" / "vueltas.json"
    a = Almacen(ruta)
    a.anadir({"id": "a", "fecha": "2026-12-19", "num": 1})
    a.anadir({"id": "b", "fecha": "2026-12-19", "num": 2})
    a.anadir({"id": "c", "fecha": "2026-12-17", "num": 1})
    b = Almacen(ruta)
    assert [v["id"] for v in b.vueltas] == ["a", "b", "c"]
    assert b.contar_del_dia("2026-12-19") == 2
    b.actualizar("b", {"issue": {"numero": 7}})
    assert Almacen(ruta).buscar("b")["issue"] == {"numero": 7}
    assert not list(ruta.parent.glob("*.tmp"))


@pytest.mark.parametrize("contenido", ["{roto", "[1, 2]", '{"vueltas": 3}'])
def test_almacen_roto_se_aparta(tmp_path, contenido):
    ruta = tmp_path / "vueltas.json"
    ruta.write_text(contenido, encoding="utf-8")
    a = Almacen(ruta)
    assert a.vueltas == []
    assert len(list(tmp_path.glob("vueltas.json.roto-*"))) == 1


# ---------------------------------------------------------------- integración con el puente

def test_puente_guarda_y_difunde_la_vuelta(tmp_path):
    config = puente.Config("localhost", 1883, "t", "127.0.0.1", 0, None, tmp_path / "vueltas.json")

    async def prueba():
        p = puente.Puente(config)
        async with TestClient(TestServer(p.crear_app())) as cliente:
            ws = await cliente.ws_connect("/ws")
            hola = json.loads((await ws.receive()).data)
            assert hola["vueltas"] == []
            for payload in [b'{"team_name":"MotorBits","id":"12","action":"START_LAP"}',
                            b'{"team_name":"MotorBits","id":"12","action":"END_LAP","time":21000}',
                            b'{"team_name":"MotorBits","id":"12","action":"VISIBLE_LINE","value":90.00}']:
                await p.recibir(payload, "t")
            tipos = [json.loads((await ws.receive()).data) for _ in range(4)]
            start = tipos[0]
            assert start["vuelta"]["num"] == 1 and start["vuelta"]["origen"] == "local"
            vuelta = next(t for t in tipos if t["tipo"] == "vuelta")["vuelta"]
            assert vuelta["estado"] == "terminada" and "sobres" not in vuelta
            await ws.close()

            ws = await cliente.ws_connect("/ws")
            assert len(json.loads((await ws.receive()).data)["vueltas"]) == 1
            await ws.close()

    asyncio.run(prueba())
    guardado = json.loads((tmp_path / "vueltas.json").read_text(encoding="utf-8"))
    assert len(guardado["vueltas"]) == 1 and len(guardado["vueltas"][0]["sobres"]) == 3
