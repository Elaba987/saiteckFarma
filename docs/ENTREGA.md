# Documentación de entrega, V a.1.0

## Funciones terminadas

- **Catálogo:** nombre comercial, principio activo, presentación, concentración, unidad de venta, categoría, códigos, precios, mínimo, proveedor, foto, almacenamiento, condición de venta y notas internas.
- **Búsqueda:** por código, nombre o genérico, y tolera faltas de ortografía.
- **Lotes y caducidades:** varios lotes por producto, FEFO automático, bloqueo de caducados, retiro, ajuste y baja.
- **Entradas:** varios productos y lotes en una sola recepción, y recepción de pedidos por lote.
- **Venta:** efectivo, tarjeta, fiado, descuento con permiso, venta en espera, ticket y devolución al mismo lote.
- **Receta:** confirmación y registro para antibióticos y, si se habilitan, controlados.
- **Alertas:** caducado, urgente, próximo, por agotarse y agotado. Los días se configuran.
- **Proveedores y pedidos:** datos, RFC, visitas, sugerencia de compra y compras recibidas.
- **Trazabilidad:** de cada lote, su origen, sus ventas y sus ajustes, con usuario y fecha.
- **Reportes:** ventas y tickets, existencias, por caducar, baja rotación, valor del inventario, pérdidas, movimientos y registro de antibióticos. Se exportan a CSV.
- **Del POS:** caja y cortes, gastos, fiado, perfiles con NIP, auditoría, etiquetas, planes, licencias y trabajo sin internet.

Los componentes reutilizados y nuevos están en `AUDITORIA.md`; los cambios de arquitectura y base de datos, en `ARQUITECTURA.md`; la configuración, en el `README.md`.

## Pruebas hechas

- 72 pruebas automáticas de la aplicación y 20 de las funciones del servidor, todas correctas.
- Recorrido en navegador de todas las secciones, en computadora y a tamaño de teléfono, en tema claro y oscuro.
- Dos cajas vendiendo a la vez las últimas piezas: una vendió y la otra recibió el aviso.
- Venta sin internet, recarga de la página y sincronización posterior.
- Nueve intentos desde la consola del navegador, con el perfil de una empleada, de saltarse permisos o vender un caducado: todos rechazados por el servidor.

## No se probó

- La publicación en un proyecto de Firebase real. Todo se probó con los emuladores oficiales.
- El escáner con una cámara física, lectores USB ni impresoras.
- El uso prolongado con miles de productos.

## Limitaciones

1. Sin internet, dos equipos pueden entregar físicamente la misma pieza. Al sincronizar, la segunda venta se reasigna o queda por revisar.
2. Sin internet no se venden lotes a menos de 3 días de caducar, ni se aplican descuentos.
3. Las reglas del servidor impiden mover un lote sin registro, pero no pueden sumar los renglones de una venta. Que el total coincida lo valida la aplicación.
4. Los códigos solo numéricos pierden los ceros a la izquierda, igual que en SaiTeck POS. Se encuentran al escanearlos.
5. La baja rotación considera los últimos 30 días.
6. Un empleado ve algunos botones que no puede usar. Al presionarlos se le niega la acción, igual que en SaiTeck POS.
7. El permiso obtenido con el NIP pertenece a la cuenta y dura hasta 2 horas. Si dos perfiles usan la misma cuenta en dos equipos, el último NIP escrito define el permiso en el servidor para ambos. Viene de SaiTeck POS y resolverlo requiere permisos adicionales de Google Cloud.
8. No hay registro de cuentas dentro de la aplicación: las crea el administrador.
9. No hay registro de temperaturas ni conexión con padrones de COFEPRIS.
10. Las tipografías se descargan de Google Fonts, igual que en SaiTeck POS. Sin internet se usa la letra del sistema.

## Errores pendientes

No hay errores conocidos que impidan operar. Al cerrar la demostración con Ctrl+C, las herramientas de Firebase pueden mostrar un aviso de error propio aunque guarden bien.

`npm audit` no reporta avisos altos ni críticos en las dependencias del servidor. Quedan 10 moderados dentro de las bibliotecas oficiales de Firebase, sin corrección compatible por ahora. Los avisos que aparecen al instalar la carpeta principal son de la herramienta de desarrollo `firebase-tools`, que no se publica con la aplicación.

## Propuestas que no se implementaron

- Cobro integrado con terminal bancaria.
- Facturación electrónica (CFDI).
- Catálogo de medicamentos con códigos precargados.
- Avisos de caducidad por correo o WhatsApp.

Todas necesitan un servicio externo o un costo por negocio, así que requieren tu decisión.
