# MotorBits pitwall

> Panel de telemetría en directo para el coche sigue-líneas MotorBits

![captura del panel](docs/panel.png)

## Funciones

- Validación con JSON Schema
- Línea de tiempo de la vuelta
- Historial y comparador de Kp/Kd
- Guardar vuelta en GitHub (Issues)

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

## Uso de IA

El código de esta herramienta de apoyo lo generó **Claude Code** (los commits llevan la firma `Co-Authored-By: Claude`). **Nosotras definimos la idea, el diseño y las reglas, revisamos el plan de cada fase y lo probamos con Mosquitto y el simulador.**
