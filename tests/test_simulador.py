import json
import random
from pathlib import Path

import pytest

import simulador
from pitwall.validacion import validar
from simulador import ESCENARIOS, ErrorHost, comprobar_host, generar_sesion, generar_vuelta

SEMILLAS = range(20)


def _publicados(eventos):
    return [e for e in eventos if e.publicar and e.payload]


def _acciones(eventos):
    return [json.loads(e.payload)["action"] for e in _publicados(eventos) if validar(e.payload).valido]


def _vuelta(escenario, seed):
    return generar_vuelta(escenario, random.Random(seed))


# ---------------------------------------------------------------- formato

def test_formato_identico_al_esp32():
    assert simulador.accion("START_LAP") == '{"team_name":"MotorBits","id":"12","action":"START_LAP"}'
    assert simulador.accion_int("PING", "time", 8) == \
        '{"team_name":"MotorBits","id":"12","action":"PING","time":8}'
    assert simulador.accion_float("VISIBLE_LINE", "value", 90) == \
        '{"team_name":"MotorBits","id":"12","action":"VISIBLE_LINE","value":90.00}'


@pytest.mark.parametrize("escenario", [e for e in ESCENARIOS if e != "invalidos"])
@pytest.mark.parametrize("seed", SEMILLAS)
def test_todo_lo_publicado_cumple_el_schema(escenario, seed):
    for e in _publicados(_vuelta(escenario, seed)):
        assert validar(e.payload).valido, (e.payload, validar(e.payload).errores)


@pytest.mark.parametrize("seed", SEMILLAS)
def test_invalidos_tiene_exactamente_3_inválidos(seed):
    malos = [e for e in _publicados(_vuelta("invalidos", seed)) if not validar(e.payload).valido]
    assert [e.nota for e in malos] == [
        "inválido: id como número", "inválido: campo de más", "inválido: no es JSON"]


# ---------------------------------------------------------------- orden y tiempos

@pytest.mark.parametrize("escenario", ["limpia", "perdidas", "ping_perdido", "invalidos"])
@pytest.mark.parametrize("seed", SEMILLAS)
def test_vuelta_completa(escenario, seed):
    ev = [e for e in _publicados(_vuelta(escenario, seed)) if validar(e.payload).valido]
    acciones = [json.loads(e.payload)["action"] for e in ev]
    assert acciones[0] == "START_LAP"
    assert acciones[-3:] == ["OBSTACLE_DETECTED", "END_LAP", "VISIBLE_LINE"]

    end = next(e for e in ev if '"END_LAP"' in e.payload)
    assert json.loads(end.payload)["time"] == end.t  # time = ms desde START_LAP
    assert 24000 <= end.t <= 28000
    assert not any('"PING"' in e.payload and e.t > end.t for e in ev)


@pytest.mark.parametrize("seed", SEMILLAS)
def test_pings_cada_4_s_con_time_coherente(seed):
    pings = [e for e in _vuelta("perdidas", seed) if '"PING"' in e.payload]
    assert 0 <= pings[0].t <= 8
    for e in pings:
        assert json.loads(e.payload)["time"] == e.t
    for a, b in zip(pings, pings[1:]):
        assert 3990 <= b.t - a.t <= 4010


@pytest.mark.parametrize("seed", SEMILLAS)
def test_busquedas_emparejadas_y_por_debajo_de_max_time(seed):
    ev = _vuelta("perdidas", seed)
    acciones = [json.loads(e.payload)["action"] for e in ev if '"PING"' not in e.payload]
    busquedas = ["LINE_LOST", "INIT_LINE_SEARCH", "STOP_LINE_SEARCH", "LINE_FOUND"] * 2
    assert acciones == ["START_LAP", *busquedas, "OBSTACLE_DETECTED", "END_LAP", "VISIBLE_LINE"]

    t = {}
    for e in ev:
        t.setdefault(json.loads(e.payload)["action"], []).append(e.t)
    for perdida, fin in zip(t["LINE_LOST"], t["STOP_LINE_SEARCH"]):
        assert fin - perdida + simulador.LINE_TOLERANCE_MS < simulador.MAX_TIME_MS


@pytest.mark.parametrize("seed", SEMILLAS)
def test_ping_perdido(seed):
    ev = _vuelta("ping_perdido", seed)
    perdidos = [e for e in ev if not e.publicar]
    assert len(perdidos) == 1 and '"PING"' in perdidos[0].payload
    pings = [e.t for e in _publicados(ev) if '"PING"' in e.payload]
    huecos = [b - a for a, b in zip(pings, pings[1:])]
    assert sum(h > 6000 for h in huecos) == 1


@pytest.mark.parametrize("seed", SEMILLAS)
def test_max_time_sin_end_lap_y_pings_que_siguen(seed):
    ev = _vuelta("max_time", seed)
    acciones = _acciones(ev)
    assert "END_LAP" not in acciones and "VISIBLE_LINE" not in acciones
    assert "OBSTACLE_DETECTED" not in acciones
    assert acciones.count("INIT_LINE_SEARCH") == 2 and acciones.count("STOP_LINE_SEARCH") == 1

    ultima_perdida = max(e.t for e in ev if '"LINE_LOST"' in e.payload)
    parada = ultima_perdida - simulador.LINE_TOLERANCE_MS + simulador.MAX_TIME_MS
    pings_tras_parar = [e for e in ev if '"PING"' in e.payload and e.t > parada]
    assert len(pings_tras_parar) >= 4


def test_visible_line_coherente():
    ev = _vuelta("limpia", 1)
    v = json.loads(next(e.payload for e in ev if "VISIBLE_LINE" in e.payload))["value"]
    assert 98 < v < 100
    ev = _vuelta("perdidas", 1)
    v = json.loads(next(e.payload for e in ev if "VISIBLE_LINE" in e.payload))["value"]
    assert 80 < v < 95


# ---------------------------------------------------------------- sesión

def test_misma_semilla_misma_sesion():
    assert generar_sesion("perdidas", 2, 10000, 42) == generar_sesion("perdidas", 2, 10000, 42)
    assert generar_sesion("perdidas", 1, 10000, 1) != generar_sesion("perdidas", 1, 10000, 2)


def test_sesion_de_varias_vueltas_ordenada_y_sin_tiempos_negativos():
    ev = generar_sesion("invalidos", 3, 10000, 5)
    assert ev[0].t == 0
    assert [e.t for e in ev] == sorted(e.t for e in ev)
    assert _acciones(ev).count("START_LAP") == 3


# ---------------------------------------------------------------- solo localhost

@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "::1"])
def test_acepta_host_local(host):
    assert comprobar_host(host) == host


@pytest.mark.parametrize("host", ["193.147.79.117", "broker.example.com", "0.0.0.0", "192.168.1.10", ""])
def test_rechaza_host_no_local(host):
    with pytest.raises(ErrorHost):
        comprobar_host(host)


def test_cli_rechaza_host_no_local():
    with pytest.raises(SystemExit) as e:
        simulador.main(["--host", "193.147.79.117", "--seco"])
    assert e.value.code == 2


def test_no_lee_env():
    # El host nunca sale de .env, así no se puede apuntar al broker de clase por despiste
    codigo = Path(simulador.__file__).read_text(encoding="utf-8")
    assert "dotenv" not in codigo and "MQTT_HOST" not in codigo and "os.environ" not in codigo


def test_cli_seco(capsys):
    assert simulador.main(["--escenario", "ping_perdido", "--seed", "3", "--seco"]) == 0
    salida = capsys.readouterr().out
    assert "START_LAP" in salida and "✗" in salida and "perdido por el camino" in salida


@pytest.mark.parametrize("args", [["--velocidad", "0"], ["--velocidad", "-1"], ["--vueltas", "0"],
                                  ["--escenario", "otro"]])
def test_cli_argumentos_incorrectos(args):
    with pytest.raises(SystemExit):
        simulador.main([*args, "--seco"])
