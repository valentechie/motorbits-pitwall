// Constantes del coche que usa el panel. Copiadas a mano de ../MotorBits:
// si cambian allí, hay que cambiarlas aquí.

// P4_esp32/P4_esp32.ino, línea 22: const unsigned long PING_PERIOD = 4000;
// (no está en config.h: los PING los genera el ESP32)
export const PING_PERIOD_MS = 4000;

// P4_arduinoUNO/config.h, línea 73: #define LINE_TOLERANCE 300
export const LINE_TOLERANCE_MS = 300;

// P4_arduinoUNO/config.h, línea 74: #define MAX_TIME 5000
export const MAX_TIME_MS = 5000;

// P4_arduinoUNO/config.h, línea 32: #define SLOW_DISTANCE 35
export const SLOW_DISTANCE_CM = 35;

// P4_arduinoUNO/config.h, línea 33: #define STOP_DISTANCE 16
export const STOP_DISTANCE_CM = 16;

// P4_arduinoUNO/config.h, línea 35: #define OBSTACLE_CONFIRM 2
export const OBSTACLE_CONFIRM = 2;

// P4_arduinoUNO/config.h, línea 36: #define STOP_SETTLE 150
export const STOP_SETTLE_MS = 150;

// P4_arduinoUNO/config.h, línea 29: #define ECHO_TIMEOUT_US 4000 ("unos 68 cm")
// y línea 30: V_SOUND_AIR = 0.0343 cm/µs  ->  4000 · 0.0343 / 2 ≈ 68 cm
export const ALCANCE_CM = Math.round(4000 * 0.0343 / 2);
