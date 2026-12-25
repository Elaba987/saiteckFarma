# Auditoría de paridad con SaiTeck POS

Se abrieron SaiTeck POS V 1.7 y SaiTeck Farma en el mismo navegador, ambos con datos ficticios, y se midieron 2,023 propiedades de estilo (tamaños, márgenes, bordes, tipografías y animaciones) en las pantallas equivalentes. Hubo 11 diferencias y ninguna es un cambio de diseño: cinco son anchos que se ajustan al texto y seis vienen de comparar el primer campo de Configuración, que en uno es un selector de color y en el otro un número de días. Los colores se excluyen porque cambian a propósito.

| # | Punto | Resultado | Diferencia y motivo |
|---|---|---|---|
| 1 | Menú lateral y navegación | Igual | Una entrada nueva, Caducidades. La sección activa lleva un filo amarillo |
| 2 | Tarjetas y componentes | Igual | Mismo tamaño, radio y sombra |
| 3 | Dashboard | Igual | Tarjeta y bloque Por caducar, pedidos en las alertas |
| 4 | Formularios | Igual | El alta de producto tiene campos de farmacia; los poco usados van plegados |
| 5 | Tablas | Igual | Existencias muestra la próxima caducidad y hay un botón Lotes |
| 6 | Modales | Igual | Tres nuevos con el mismo diseño: receta, movimiento de lote y trazabilidad |
| 7 | Configuración | Igual | Se añaden avisos de caducidad y medicamentos controlados. Se quitan Mercado Pago y Vender sin existencias |
| 8 | Cuentas | Igual | Ninguna |
| 9 | Usuarios, roles y permisos | Igual | Un permiso nuevo: Aplicar Descuentos |
| 10 | Autenticación y NIP | Igual | Ninguna |
| 11 | Adaptable a teléfono | Igual | Revisado a 390 píxeles, sin desbordes |
| 12 | Consistencia visual | Igual | Paleta verde y amarilla aplicada con las variables de tema existentes |

## Lo que se quitó y por qué

- **Mercado Pago y pestaña de terminales:** la directriz del proyecto lo excluye. El botón Cobrar con Tarjeta sigue y registra un pago hecho en la terminal del banco.
- **Vender sin existencias:** permitiría vender una pieza sin lote conocido, y con eso un caducado.
- **Venta a granel:** no se pidió para farmacia y no es compatible con piezas enteras por lote.
