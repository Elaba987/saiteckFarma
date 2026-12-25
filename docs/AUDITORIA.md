# Auditoría del código de SaiTeck POS

Base analizada: SaiTeck POS V 1.7, rama principal, commit `582ce8a`. El original no se modificó.

| # | Área | Qué se encontró | Clasificación | Qué se hizo en Farma |
|---|---|---|---|---|
| 1 | Arquitectura general | Aplicación web sin compilación, módulos JavaScript, Firebase y Cloud Functions | Reutilizable | Se conserva igual |
| 2 | Estructura de carpetas | `public`, `functions`, `pruebas` | Reutilizable | Igual, más `local` y `docs` |
| 3 | Componentes | Tarjetas, tablas, modales, avisos y diálogos propios | Reutilizable | Las pantallas nuevas usan los mismos |
| 4 | Navegación | Menú lateral con permisos por sección | Reutilizable | Una entrada nueva: Caducidades |
| 5 | Usuarios, roles y permisos | Perfiles con NIP y permisos por plan, verificados en el servidor | Adaptable | Se añadió el permiso Aplicar Descuentos |
| 6 | Ventas | Carrito, espera, efectivo, tarjeta, fiado, devoluciones y venta sin internet | Adaptable | La venta descuenta de lotes, pide receta y admite descuento |
| 7 | Productos | Clave, nombre, precios, stock y granel | Adaptable | Ficha de farmacia; se quitó granel |
| 8 | Inventario | Un número de existencias dentro del producto | Nueva | Existencias por lote y movimientos inalterables |
| 9 | Reportes | Ventas, tickets, utilidad y pedidos | Adaptable | Se conservan y se suman siete de farmacia |
| 10 | Configuración | Tarjetas de cuenta, meta, colores, respaldo y opciones | Adaptable | Igual, más avisos de caducidad y medicamentos controlados |
| 11 | Persistencia y sincronización | Lectura incremental con copia local | Reutilizable | Igual, extendida a lotes y movimientos |
| 12 | Integraciones | Mercado Pago, escáner, impresión y Firebase | Adaptable | Se retiró Mercado Pago; lo demás se conserva |
| 13 | Reglas de negocio | Caja, cortes, fiado, límites de captura y auditoría | Reutilizable | Igual; se añadieron FEFO, caducidad y receta |
| 14 | Estilos | Variables de color, tema claro y oscuro | Adaptable | Cambian los valores de las variables, no la estructura |
| 15 | Adaptable a farmacia | Proveedores, pedidos, reposición, bajas y códigos | Adaptable | Los pedidos se reciben por lote y las bajas señalan su lote |

## Módulos

**Reutilizados sin cambios:** `caja`, `clientes`, `codigos`, `descargas`, `dialogos`, `escaner`, `fechasUtil`, `gastos`, `historial`, `totales`.

**Adaptados:** `adminPanel`, `auditoria`, `cajaUI`, `cierre`, `configuracion`, `dashboard`, `errores`, `limites`, `panelSaiTeck`, `paquetes`, `pedidos`, `planes`, `productos`, `proveedores`, `reloj`, `reportes`, `reposicion`, `servidor`, `storage`, `tema`, `ui`, `usuarios`, `util`, `ventas`, `version`.

**Nuevos:** `lotes`, `inventario`, `busqueda`, `farmaciaUI`, `fotos`, `recetas`, `reportesInventario`, y `config-proyecto.js`.

**Retirados:** `mercadopago`, `mpConexion`, `terminales` y sus funciones de servidor.
