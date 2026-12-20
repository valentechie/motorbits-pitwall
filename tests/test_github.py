"""5c: Issues en GitHub. Todo contra un GitHub falso local: ningún test llama a la API de verdad."""

import asyncio
import json
import logging

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

import puente
from pitwall import github

TOKEN = "github_pat_FALSO_PARA_TESTS_no_es_real"
T0 = 1797702124786


def _resumen(**extra):
    v = {"id": "v1", "num": 4, "fecha": "2026-12-19", "inicio": T0, "estado": "terminada", "origen": "broker",
         "kp": 190, "kd": 350, "tiempo": 26.418, "parada": None, "fin": 26.431, "perdidas": 2, "buscando": 2.853,
         "tolerancia": 0.604, "peor_busqueda": 1.929,
         "busquedas": [{"ini": 6.876, "dur": 1.226, "total": 1.528}, {"ini": 17.393, "dur": 1.627, "total": 1.929}],
         "visible": 86.12, "obstaculo": 11, "pings_recibidos": 6, "pings_esperados": 7, "pings_perdidos": [4],
         "mensajes": 18, "invalidos": 0,
         "avisos": [{"nivel": "alta", "hora": T0 + 17000, "titulo": "PING perdido en la vuelta 4.", "texto": "Tocaba hacia los 16 s."}],
         "issue": None,
         "sobres": [{"raw": '{"team_name":"MotorBits","id":"12","action":"START_LAP"}', "topic": "/SETR/2026/12/"}]}
    v.update(extra)
    return v


# ---------------------------------------------------------------- contenido del Issue

def test_titulo_y_cuerpo():
    v = _resumen()
    assert github.titulo(v).startswith("Vuelta 4 · 19 dic ")
    assert github.titulo(v).endswith(" · 26,418 s · Kp 190 · Kd 350")
    c = github.cuerpo(v)
    assert "| Tiempo de vuelta | 26,418 s |" in c
    assert "| PING | 6 de 7 (perdidos: ≈16000 ms) |" in c
    assert "PING perdido en la vuelta 4." in c
    assert '{"team_name":"MotorBits","id":"12","action":"START_LAP"}' in c
    assert "/SETR/" not in c and "193.147" not in c  # ni topic ni broker


def test_titulo_simulada_e_incompleta():
    v = _resumen(origen="local", estado="max_time", tiempo=None, parada=14.418, kp=None, kd=None)
    assert github.titulo(v).startswith("[Simulada] Vuelta 4")
    assert "parada por MAX_TIME" in github.titulo(v) and "sin Kp/Kd" in github.titulo(v)


def test_texto_del_coche_no_mete_markdown_ni_menciones():
    v = _resumen(avisos=[{"nivel": "media", "hora": T0, "titulo": "Mensaje inválido en la vuelta 4.",
                          "texto": 'action: "@octocat [x](http://y)" no es una acción conocida.'}],
                 sobres=[{"raw": "~~~~ escapar ~~~~~ la valla"}])
    c = github.cuerpo(v)
    assert "@octocat" not in c and "@\u200boctocat" in c
    assert "\\[x\\]" in c
    assert "~~~~~~json" in c  # valla más larga que cualquier ~ del contenido


def test_cuerpo_no_supera_el_limite():
    v = _resumen(sobres=[{"raw": "x" * 1000}] * 200)
    c = github.cuerpo(v)
    assert len(c) <= github.LIMITE_CUERPO + 500
    assert "mensajes más (no caben en el Issue)" in c


# ---------------------------------------------------------------- endpoint con un GitHub falso

def _github_falso(estado=201, retraso=0.0):
    peticiones = []

    async def crear(request):
        peticiones.append({"cabeceras": dict(request.headers), "json": await request.json(),
                           "ruta": request.path})
        await asyncio.sleep(retraso)
        if estado != 201:
            return web.json_response({"message": "x"}, status=estado)
        return web.json_response({"number": 12, "html_url": "https://github.com/o/r/issues/12"}, status=201)

    app = web.Application()
    app.router.add_post("/repos/{o}/{r}/issues", crear)
    return app, peticiones


def _probar(tmp_path, prueba, token=TOKEN, repo="valentechie/motorbits-pitwall", estado=201, retraso=0.0):
    async def ejecutar():
        app_gh, peticiones = _github_falso(estado, retraso)
        async with TestServer(app_gh) as gh:
            config = puente.Config("localhost", 1883, "t", "127.0.0.1", 0, None, tmp_path / "vueltas.json",
                                   github_token=token, github_repo=repo, github_api=str(gh.make_url("")))
            p = puente.Puente(config)
            p.almacen.anadir(_resumen())
            async with TestClient(TestServer(p.crear_app())) as cliente:
                origen = str(cliente.make_url("")).rstrip("/")
                await prueba(p, cliente, origen, peticiones)
    asyncio.run(ejecutar())


def _post(cliente, origen, id_="v1"):
    return cliente.post(f"/api/vueltas/{id_}/issue", json={}, headers={"Origin": origen})


def test_crea_el_issue_y_lo_guarda(tmp_path, caplog):
    caplog.set_level(logging.INFO)
    recibido = []

    async def prueba(p, cliente, origen, peticiones):
        ws = await cliente.ws_connect("/ws")
        hola = (await ws.receive()).data
        recibido.append(hola)
        assert json.loads(hola)["github"] == {"activo": True, "repo": "valentechie/motorbits-pitwall", "motivo": None}

        r = await _post(cliente, origen)
        texto = await r.text()
        recibido.append(texto)
        assert r.status == 200 and json.loads(texto)["issue"]["numero"] == 12
        msg = (await ws.receive()).data
        recibido.append(msg)
        assert json.loads(msg)["vuelta"]["issue"]["url"] == "https://github.com/o/r/issues/12"

        (pet,) = peticiones
        assert pet["ruta"] == "/repos/valentechie/motorbits-pitwall/issues"
        assert pet["cabeceras"]["Authorization"] == f"Bearer {TOKEN}"
        assert pet["cabeceras"]["X-GitHub-Api-Version"] == "2022-11-28"
        assert pet["json"]["title"].startswith("Vuelta 4")

        # una sola vez por vuelta
        r = await _post(cliente, origen)
        assert r.status == 409 and len(peticiones) == 1
        await ws.close()

    _probar(tmp_path, prueba)
    assert json.loads((tmp_path / "vueltas.json").read_text())["vueltas"][0]["issue"]["numero"] == 12
    # el token no sale del puente: ni en el WebSocket, ni en las respuestas, ni en el log
    assert all(TOKEN not in x for x in recibido)
    assert TOKEN not in caplog.text
    assert TOKEN not in repr(puente.leer_config({"MQTT_HOST": "h", "MQTT_PORT": "1", "MQTT_TOPIC": "t",
                                                  "GITHUB_TOKEN": TOKEN}))


def test_doble_clic_solo_crea_un_issue(tmp_path):
    async def prueba(p, cliente, origen, peticiones):
        a, b = await asyncio.gather(_post(cliente, origen), _post(cliente, origen))
        assert sorted([a.status, b.status]) == [200, 409]
        assert len(peticiones) == 1
    _probar(tmp_path, prueba, retraso=0.2)


def test_sin_token_boton_desactivado(tmp_path):
    async def prueba(p, cliente, origen, peticiones):
        ws = await cliente.ws_connect("/ws")
        gh = json.loads((await ws.receive()).data)["github"]
        assert gh["activo"] is False and "GITHUB_TOKEN" in gh["motivo"]
        r = await _post(cliente, origen)
        assert r.status == 503 and "GITHUB_TOKEN" in (await r.json())["error"]
        assert peticiones == []
        await ws.close()
    _probar(tmp_path, prueba, token=None)


@pytest.mark.parametrize("estado, texto", [
    (401, "token inválido"), (403, "permiso"), (404, "no encontrado"), (410, "desactivados"), (422, "rechazó"),
    (500, "inesperado"),
])
def test_errores_de_github(tmp_path, estado, texto):
    async def prueba(p, cliente, origen, peticiones):
        r = await _post(cliente, origen)
        assert r.status == 502 and texto in (await r.json())["error"]
        assert p.almacen.buscar("v1")["issue"] is None  # se puede reintentar
    _probar(tmp_path, prueba, estado=estado)


def test_sin_conexion_con_github(tmp_path):
    async def prueba(p, cliente, origen, peticiones):
        r = await _post(cliente, origen)
        assert r.status == 502 and "sin conexión" in (await r.json())["error"]

    async def ejecutar():
        config = puente.Config("localhost", 1883, "t", "127.0.0.1", 0, None, tmp_path / "vueltas.json",
                               github_token=TOKEN, github_repo="o/r", github_api="http://127.0.0.1:9")
        p = puente.Puente(config)
        p.almacen.anadir(_resumen())
        async with TestClient(TestServer(p.crear_app())) as cliente:
            await prueba(p, cliente, str(cliente.make_url("")).rstrip("/"), [])
    asyncio.run(ejecutar())


def test_otra_web_no_puede_crear_issues(tmp_path):
    async def prueba(p, cliente, origen, peticiones):
        r = await cliente.post("/api/vueltas/v1/issue", json={}, headers={"Origin": "https://evil.example"})
        assert r.status == 403 and peticiones == []
        r = await _post(cliente, origen, "no-existe")
        assert r.status == 404
    _probar(tmp_path, prueba)


def test_repo_mal_escrito_en_env():
    with pytest.raises(puente.ErrorConfig, match="GITHUB_REPO"):
        puente.leer_config({"MQTT_HOST": "h", "MQTT_PORT": "1", "MQTT_TOPIC": "t", "GITHUB_REPO": "https://github.com/x"})
