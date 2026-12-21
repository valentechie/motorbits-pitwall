# MotorBits pitwall

> Panel de telemetría para [MotorBits](https://github.com/valentechie/MotorBits), nuestro coche sigue-líneas

Lo creamos porque necesitábamos guardar los datos de cada vuelta y saber con qué KP y KD la habíamos hecho. El panel recibe los mensajes MQTT del coche, muestra la vuelta en directo y la guarda en un historial.

> [!NOTE]
> Funciona solo en local: hay que ejecutarlo en el ordenador y abrirlo en `http://localhost:8000`.

![Vuelta e historial](docs/panel.png)
*Última vuelta e historial de las pruebas en el circuito (21 de diciembre)*

![Ajuste del PD y mensajes](docs/ajuste.png)
*KP y KD asociados a cada vuelta, y avisos cuando falta un mensaje*

## Instalación y uso

```bash
git clone https://github.com/valentechie/motorbits-pitwall.git
cd motorbits-pitwall
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # rellenar MQTT_HOST, MQTT_PORT y MQTT_TOPIC
python puente.py        # abrir http://localhost:8000
```

Para probarlo sin el coche hace falta Mosquitto en local (`sudo apt install mosquitto`) y estos valores en `.env`:

```bash
MQTT_HOST=localhost
MQTT_PORT=1883
MQTT_TOPIC=/SETR/2026/12/
```

Después, en otra terminal:

```bash
source .venv/bin/activate
python simulador.py --velocidad 4
```

## Guardar vueltas en GitHub

Con el botón **Guardar**, el resumen de una vuelta se publica como Issue en GitHub. Para ello usamos un token personal con permiso solo para los Issues de este repositorio, que se configura en `.env`:

    GITHUB_TOKEN=tu_token
    GITHUB_REPO=valentechie/motorbits-pitwall

El token se queda en local y no se sube al repositorio. Es opcional, sin él, el botón aparece desactivado y el resto del panel funciona igual.

## Uso de IA

El código de esta herramienta lo generó **Claude Code** siguiendo nuestras guías e instrucciones. Nosotras definimos la idea, el diseño y las reglas, revisamos el plan de cada fase y lo probamos con el simulador y con el coche.
