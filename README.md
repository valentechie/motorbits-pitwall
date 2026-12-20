# MotorBits pitwall

> Panel de telemetría en directo para el coche sigue-líneas MotorBits

![captura del panel](docs/panel.png)

## Funciones

- Validación con JSON Schema
- Línea de tiempo de la vuelta
- Historial y comparador de Kp/Kd
- Guardar vuelta en GitHub (Issues)
- Panel en vivo de solo lectura en GitHub Pages (opcional)

## Instalación y uso

```bash
# 1. Clonar el repositorio
git clone https://github.com/valentechie/motorbits-pitwall.git
cd motorbits-pitwall

# 2. Crear el entorno virtual e instalar dependencias
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# 3. Instalar y arrancar Mosquitto (para pruebas en local)
sudo apt install mosquitto mosquitto-clients

# 4. Abre http://localhost:8000 en el navegador y arrancar el panel
python puente.py

# 5. Simular una vuelta (en otra terminal)
source .venv/bin/activate
python simulador.py --velocidad 4
```

## Panel en vivo en GitHub Pages

https://valentechie.github.io/motorbits-pitwall/ es el mismo panel en solo lectura
(sin PD ni Issues). El navegador no puede hablar con el broker del curso, así que
el puente reenvía lo que ve a un broker público con WebSocket+TLS y la página
escucha ahí. Para activarlo, en `.env`:

```bash
RELAY_HOST=broker.hivemq.com
RELAY_TOPIC=motorbits/pitwall/26964da6ddcb138b   # el mismo TOPIC que web/js/envivo.js
```

El directo solo funciona mientras el puente está encendido. Si no, la página
enseña la última foto como «Sin conexión con el puente». Cualquiera que conozca
el topic puede leerlo, y también publicar en él: el panel descarta lo que no
tiene la forma de un sobre del puente. Para cambiar de topic, genera uno con
`python -c "import secrets; print(secrets.token_hex(8))"` y cámbialo en los dos
sitios.

## Uso de IA

El código de esta herramienta de apoyo lo generó **Claude Code** (los commits llevan la firma `Co-Authored-By: Claude`). **Nosotras definimos la idea, el diseño y las reglas, revisamos el plan de cada fase y lo probamos con Mosquitto y el simulador.**
