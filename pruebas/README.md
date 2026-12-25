# Pruebas de SaiTeck Farma

Corren contra el emulador de Firestore con datos ficticios. Nunca tocan un proyecto real.

```bash
npm run preparar   # una vez, desde la carpeta principal
npm test           # funciones del servidor y aplicación
```

Requisitos: Node 22.7 o posterior y Java 17 o 21. Cierra antes `npm start`: usan el mismo puerto.

| Archivo | Qué comprueba |
|---|---|
| `farmacia.test.mjs` | Lotes, caducidad, FEFO, recepción, retiros, bajas, trazabilidad, receta, descuentos, reportes, fotos y reglas de esas colecciones |
| `modulos.test.mjs` | Venta, reintento sin duplicar, devoluciones, caja, fiado y venta sin conexión |
| `reglas.test.mjs` | Aislamiento entre cuentas, historial inalterable y permisos por NIP |
| `correcciones.test.mjs` | Que no regresen errores ya corregidos en SaiTeck POS |
| `sincronizacion.test.mjs` | Lectura incremental y borrados desde otro equipo |
| `panel.test.mjs` | Panel de administración, planes y claves de licencia |
| `entorno.mjs` | Conecta los módulos del navegador al emulador |
