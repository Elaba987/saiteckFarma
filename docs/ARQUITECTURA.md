# Arquitectura y base de datos

## Cómo está armada

- **Navegador:** módulos JavaScript sin compilación. Cada módulo de negocio tiene su clase o sus funciones y la pantalla los usa.
- **Servidor:** Firebase Authentication, Firestore con reglas de seguridad y cuatro Cloud Functions: NIP y permisos, paquetes de productos, panel de administración y solicitudes de una página de ventas.
- **Sin internet:** Firestore guarda una copia local y el archivo `sw.js` guarda la aplicación. En `localhost` este último no se activa, para no estorbar al desarrollar.

## Cambio principal: las existencias viven en los lotes

En SaiTeck POS el producto guarda un número de stock. En Farma el producto **no** guarda existencias: son la suma de sus lotes vigentes. Así no hay dos cifras que puedan contradecirse.

| Colección en `users/{uid}/` | Contenido | ¿Se puede alterar? |
|---|---|---|
| `lotes` | Producto, número, caducidad, costo, proveedor, recibido, disponible, retirado | Solo junto con un registro que lo explique. No se borra |
| `movimientosInventario` | Entradas, bajas, ajustes, retiros, reingresos y correcciones, con usuario y fecha | No |
| `ventas` | Lo del POS, más `lotes` (cuánto salió de cada uno), `receta` y `descuento` | No |
| `devolucionesVenta` | Lo del POS, más lo devuelto por lote | Solo aumenta |
| `fotos` | Fotografía reducida del producto, máximo 200 KB | Sí |
| `productos` | Lo del POS sin stock ni granel, más principio activo, presentación, concentración, categoría, almacenamiento, condición de venta y código interno | Según permiso |

Las demás colecciones son las de SaiTeck POS.

## Reglas de lotes

1. **Primero en caducar, primero en salir (FEFO).** La venta reparte sola entre los lotes vigentes, del que vence antes al que vence después.
2. **Un caducado no se vende.** Se comprueba al buscar, al agregar, al cobrar y otra vez en `firestore.rules` con la hora del servidor. Cambiar el reloj del equipo no lo evita.
3. **El último día impreso cuenta como vigente.** Si la caja solo trae mes y año, vale hasta el último día del mes. El día se calcula con la hora de la Ciudad de México.
4. **Cada cambio de existencias tiene explicación.** El lote apunta al registro que lo cambió, y las reglas comprueban que la cantidad coincida.
5. **Dos cajas a la vez.** La venta es una transacción. Si otra caja se llevó la pieza, se reasigna a otro lote vigente o se rechaza. Nunca queda en negativo.

## Fotografías

Se reducen en el navegador y se guardan en Firestore. Se eligió así para no activar otro servicio ni otro costo.

## Migraciones

Farma empieza con una base nueva, así que **no requiere migración**. Los índices adicionales no son necesarios (`firestore.indexes.json` está vacío a propósito).

Los productos de SaiTeck POS no se importan automáticamente, porque les faltan el lote y la caducidad, y suponerlos sería inseguro. Un catálogo se puede cargar con un paquete de productos; las existencias se capturan después con Llegó mercancía.
