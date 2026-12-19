"""Validación de los mensajes MQTT del coche contra schema/messages.schema.json.

Uso como librería:
    from pitwall.validacion import validar
    r = validar(payload_bytes)
    r.valido, r.mensaje, r.errores

Uso desde la terminal:
    python -m pitwall.validacion '{"team_name":"MotorBits","id":"12","action":"START_LAP"}'
    echo '...' | python -m pitwall.validacion
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, NamedTuple

from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError

RUTA_SCHEMA = Path(__file__).resolve().parent.parent / "schema" / "messages.schema.json"


class Resultado(NamedTuple):
    valido: bool
    mensaje: dict[str, Any] | None  # el JSON ya decodificado, si se pudo leer
    errores: list[str]  # textos en español, vacía si es válido


def _cargar_validador() -> Draft202012Validator:
    schema = json.loads(RUTA_SCHEMA.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


_VALIDADOR = _cargar_validador()

_TIPOS = {
    "string": "string",
    "integer": "entero",
    "number": "número",
    "object": "objeto",
}


def _rechazar_constante(nombre: str) -> None:
    # json.loads acepta NaN e Infinity, que no son JSON estándar
    raise ValueError(f"{nombre} no es un valor JSON válido")


def _decodificar(payload: bytes | str) -> tuple[Any, str | None]:
    if isinstance(payload, bytes):
        try:
            texto = payload.decode("utf-8")
        except UnicodeDecodeError as e:
            return None, f"no es texto UTF-8 (byte inválido en la posición {e.start})"
    else:
        texto = payload

    try:
        return json.loads(texto, parse_constant=_rechazar_constante), None
    except json.JSONDecodeError as e:
        if e.msg == "Expecting value":
            motivo = "carácter inesperado"
        elif e.msg.startswith("Extra data"):
            motivo = "sobra texto tras el JSON"
        else:
            motivo = "JSON mal formado"
        return None, f"no es JSON: {motivo} en la posición {e.pos}"
    except ValueError as e:
        return None, f"no es JSON: {e}"


def _fmt(valor: Any) -> str:
    return json.dumps(valor, ensure_ascii=False)


def _traducir(error: ValidationError, mensaje: Any) -> str:
    """Convierte un error de jsonschema en un texto corto en español."""
    ruta = ".".join(str(p) for p in error.absolute_path)
    campo = f"{ruta}: " if ruta else ""
    v = error.validator

    if v == "type":
        if not ruta:
            return "el mensaje no es un objeto JSON"
        tipo = _TIPOS.get(error.validator_value, error.validator_value)
        return f"{campo}{_fmt(error.instance)} no es de tipo «{tipo}»"
    if v == "required":
        falta = next(c for c in error.validator_value if c not in error.instance)
        return f"falta el campo «{falta}»"
    if v == "const":
        return f"{campo}{_fmt(error.instance)} debería ser {_fmt(error.validator_value)}"
    if v == "enum":
        return f"{campo}{_fmt(error.instance)} no es una acción conocida"
    if v == "additionalProperties":
        sobran = sorted(set(error.instance) - set(error.schema.get("properties", {})))
        return "campo no permitido " + ", ".join(f"«{c}»" for c in sobran)
    if error.schema is False:
        # Campo prohibido para esta acción ("time": false en el schema). jsonschema no
        # rellena la ruta en este caso, así que el campo se busca en la rama del schema.
        accion = mensaje.get("action")
        rama = _VALIDADOR.schema
        for paso in error.absolute_schema_path:
            rama = rama[paso]
        sobran = [c for c, sub in rama.items() if sub is False and c in mensaje]
        return "; ".join(f"sobra el campo «{c}» en {accion}" for c in sobran)
    if v == "minimum":
        return f"{campo}{_fmt(error.instance)} es menor que {error.validator_value}"
    if v == "maximum":
        return f"{campo}{_fmt(error.instance)} es mayor que {error.validator_value}"
    return f"{campo}{error.message}"


def _errores_schema(mensaje: Any) -> list[str]:
    errores = sorted(_VALIDADOR.iter_errors(mensaje), key=lambda e: list(e.absolute_path))
    # Si un campo tiene el tipo mal, los demás fallos de ese campo (const, minimum...) sobran
    con_tipo_mal = {tuple(e.absolute_path) for e in errores if e.validator == "type"}
    textos: list[str] = []
    for e in errores:
        if tuple(e.absolute_path) in con_tipo_mal and e.validator != "type":
            continue
        for texto in _traducir(e, mensaje).split("; "):
            if texto not in textos:
                textos.append(texto)
    return textos


def validar(payload: bytes | str) -> Resultado:
    """Decodifica un payload MQTT y lo valida contra el schema."""
    mensaje, error_json = _decodificar(payload)
    if error_json:
        return Resultado(False, None, [error_json])

    errores = _errores_schema(mensaje)
    return Resultado(not errores, mensaje if isinstance(mensaje, dict) else None, errores)


def main(argv: list[str]) -> int:
    payload = argv[1] if len(argv) > 1 else sys.stdin.read().strip()
    r = validar(payload)
    if r.valido:
        print(f"válido: {r.mensaje['action']}")
        return 0
    print("inválido")
    for e in r.errores:
        print(f"  - {e}")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
