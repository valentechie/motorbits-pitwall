import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from pitwall.validacion import RUTA_SCHEMA, main, validar

FIXTURES = Path(__file__).parent / "fixtures"


def _lineas(nombre):
    return [l for l in (FIXTURES / nombre).read_text(encoding="utf-8").splitlines() if l.strip()]


def test_el_schema_es_un_schema_valido():
    Draft202012Validator.check_schema(json.loads(RUTA_SCHEMA.read_text(encoding="utf-8")))


@pytest.mark.parametrize("payload", _lineas("validos.jsonl"))
def test_validos(payload):
    r = validar(payload.encode("utf-8"))
    assert r.valido, r.errores
    assert r.errores == []
    assert r.mensaje == json.loads(payload)


@pytest.mark.parametrize("caso", [json.loads(l) for l in _lineas("invalidos.jsonl")],
                         ids=lambda c: c["payload"][:50] or "(vacío)")
def test_invalidos(caso):
    r = validar(caso["payload"].encode("utf-8"))
    assert not r.valido
    assert caso["error"] in r.errores, r.errores


def test_bytes_no_utf8():
    r = validar(b"\xff\xfe")
    assert not r.valido and r.mensaje is None
    assert r.errores == ["no es texto UTF-8 (byte inválido en la posición 0)"]


def test_id_numerico_da_un_solo_error():
    # tipo mal + const mal sobre el mismo campo: solo se informa del tipo
    r = validar('{"team_name":"MotorBits","id":12,"action":"START_LAP"}')
    assert r.errores == ["id: 12 no es de tipo «string»"]


def test_invalido_por_schema_conserva_el_mensaje():
    # el panel necesita el JSON aunque sea inválido para enseñarlo en la tabla
    r = validar('{"team_name":"MotorBits","id":12,"action":"START_LAP"}')
    assert r.mensaje == {"team_name": "MotorBits", "id": 12, "action": "START_LAP"}


def test_acepta_str_ademas_de_bytes():
    assert validar('{"team_name":"MotorBits","id":"12","action":"LINE_FOUND"}').valido


def test_cli(capsys):
    assert main(["x", '{"team_name":"MotorBits","id":"12","action":"START_LAP"}']) == 0
    assert "válido: START_LAP" in capsys.readouterr().out
    assert main(["x", "prueba"]) == 1
    assert "carácter inesperado" in capsys.readouterr().out
