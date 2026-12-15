import { isDevMode } from '@angular/core';

// En producción se silencian console.log/debug/info (trazas de depuración de la
// app y de las librerías del workspace); warn y error se conservan. Va en un
// módulo aparte, importado primero en main.ts, para que aplique antes de que
// se evalúen los demás módulos (algunos registran al cargarse).
if (!isDevMode()) {
  const noop = () => {};
  console.log = noop;
  console.debug = noop;
  console.info = noop;
}
