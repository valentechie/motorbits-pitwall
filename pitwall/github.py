"""Crear un Issue en GitHub con el resumen de una vuelta (API REST).

El token solo se usa aquí, en el puente: nunca se manda a la web ni se escribe
en el log. https://docs.github.com/rest/issues/issues#create-an-issue
"""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any

import aiohttp

API_POR_DEFECTO = "https://api.github.com"
REPO_VALIDO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
LIMITE_CUERPO = 60000  # GitHub admite 65 536 caracteres
ESPERA_S = 10

MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto",
         "septiembre", "octubre", "noviembre", "diciembre"]
MESES_CORTOS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"]
ESTADOS = {
    "terminada": "terminada",
    "max_time": "parada por MAX_TIME, sin END_LAP",
    "sin_end_lap": "sin END_LAP (empezó la siguiente)",
    "silencio": "sin END_LAP (dejaron de llegar mensajes)",
}


class ErrorGitHub(Exception):
    pass


def _fmt(x: float | None, d: int = 3) -> str:
    return "—" if x is None else f"{x:.{d}f}".replace(".", ",")


def _texto_seguro(texto: str) -> str:
    """Texto que viene del coche (errores de validación) sin markdown ni @menciones."""
    texto = re.sub(r"([\\`*_\[\]<>|#~])", r"\\\1", str(texto))
    return texto.replace("@", "@\u200b")


def _pd(v: dict) -> str:
    return "sin Kp/Kd" if v.get("kp") is None or v.get("kd") is None else f"Kp {v['kp']} · Kd {v['kd']}"


def titulo(v: dict) -> str:
    t = time.localtime(v["inicio"] / 1000)
    cuando = f"{t.tm_mday} {MESES_CORTOS[t.tm_mon - 1]} {t.tm_hour:02d}:{t.tm_min:02d}"
    resultado = f"{_fmt(v['tiempo'])} s" if v["estado"] == "terminada" else ESTADOS[v["estado"]].split(",")[0].split(" (")[0]
    prefijo = "[Simulada] " if v.get("origen") == "local" else ""
    return f"{prefijo}Vuelta {v['num']} · {cuando} · {resultado} · {_pd(v)}"


def cuerpo(v: dict) -> str:
    t = time.localtime(v["inicio"] / 1000)
    fecha = f"{t.tm_mday} de {MESES[t.tm_mon - 1]} de {t.tm_year}, {t.tm_hour:02d}:{t.tm_min:02d}"
    origen = "simulador (broker local)" if v.get("origen") == "local" else "coche"
    perdidos = ", ".join(f"≈{k * 4000} ms" for k in v["pings_perdidos"])
    filas = [
        ("Estado", ESTADOS.get(v["estado"], v["estado"])),
        ("Tiempo de vuelta", f"{_fmt(v['tiempo'])} s" if v["tiempo"] is not None else "—"),
        ("Parada por MAX_TIME", f"{_fmt(v['parada'])} s" if v.get("parada") is not None else None),
        ("PD", _pd(v)),
        ("Pérdidas de línea", str(v["perdidas"])),
        ("Tiempo buscando", f"{_fmt(v['buscando'])} s"),
        ("Línea visible", f"{_fmt(v['visible'], 2)} %" if v["visible"] is not None else "—"),
        ("Obstáculo", f"{v['obstaculo']} cm" if v["obstaculo"] is not None else "—"),
        ("PING", f"{v['pings_recibidos']} de {v['pings_esperados']}" + (f" (perdidos: {perdidos})" if perdidos else "")),
        ("Mensajes", f"{v['mensajes']} válidos · {v['invalidos']} inválidos"),
        ("Origen", origen),
    ]
    partes = [
        f"Vuelta {v['num']} del {fecha}, guardada desde motorbits-pitwall.",
        "",
        "| | |",
        "|---|---|",
        *[f"| {k} | {x} |" for k, x in filas if x is not None],
    ]
    if v["busquedas"]:
        partes += ["", "### Búsquedas de línea", "",
                   "| # | Inicio (s) | INIT → STOP (s) | Desde la primera lectura sin línea (s) |",
                   "|---|---|---|---|"]
        partes += [f"| {i} | {_fmt(b['ini'])} | {_fmt(b['dur']) if b['dur'] is not None else 'abierta'} | {_fmt(b['total'])} |"
                   for i, b in enumerate(v["busquedas"], 1)]
    partes += ["", "### Avisos", ""]
    if v["avisos"]:
        for a in sorted(v["avisos"], key=lambda a: a["hora"]):
            h = time.strftime("%H:%M:%S", time.localtime(a["hora"] / 1000))
            partes.append(f"- **{a['nivel'].capitalize()}** · {h} · {_texto_seguro(a['titulo'])} {_texto_seguro(a['texto'])}")
    else:
        partes.append("Ninguno.")

    # mensajes tal cual llegaron (sin topic ni broker), en un bloque de código
    crudos = [s["raw"] for s in v.get("sobres", [])]
    if crudos:
        largo = max([0] + [len(m) for m in re.findall(r"~+", "\n".join(crudos))])
        valla = "~" * max(4, largo + 1)
        bloque = [f"<details><summary>Mensajes recibidos ({len(crudos)})</summary>", "", valla + "json"]
        usado = len("\n".join(partes)) + 200
        for i, m in enumerate(crudos):
            if usado + len(m) > LIMITE_CUERPO:
                bloque.append(f"… y {len(crudos) - i} mensajes más (no caben en el Issue)")
                break
            bloque.append(m)
            usado += len(m) + 1
        bloque += [valla, "", "</details>"]
        partes += ["", *bloque]
    return "\n".join(partes)


async def crear_issue(api: str, repo: str, token: str, titulo_: str, cuerpo_: str) -> dict[str, Any]:
    """Devuelve {"numero", "url"}; lanza ErrorGitHub con un texto para la web."""
    url = f"{api.rstrip('/')}/repos/{repo}/issues"
    cabeceras = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "motorbits-pitwall",
    }
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=ESPERA_S)) as s:
            async with s.post(url, json={"title": titulo_, "body": cuerpo_}, headers=cabeceras) as r:
                if r.status == 201:
                    datos = await r.json()
                    return {"numero": datos["number"], "url": datos["html_url"]}
                estado = r.status
    except asyncio.TimeoutError:
        raise ErrorGitHub(f"GitHub no respondió en {ESPERA_S} s") from None
    except aiohttp.ClientError as e:
        raise ErrorGitHub(f"sin conexión con GitHub ({type(e).__name__})") from None

    motivos = {
        401: "token inválido o caducado",
        403: "el token no tiene permiso para crear Issues (o se ha superado el límite de peticiones)",
        404: "repositorio no encontrado o el token no tiene acceso a él",
        410: "los Issues están desactivados en el repositorio",
        422: "GitHub rechazó los datos del Issue",
    }
    raise ErrorGitHub(f"GitHub respondió {estado}: {motivos.get(estado, 'error inesperado')}")
