# SaiTeck Farma

**El control de tu farmacia, sin complicaciones.**

Punto de venta e inventario por lotes para farmacias pequeñas. Parte del código de SaiTeck POS V 1.7 y es una aplicación independiente: tiene su propia base de datos, sus propias cuentas y no comparte nada con SaiTeck POS.

## 1. Probarla en tu computadora

No necesitas cuenta de Firebase ni configurar nada. Todo corre en tu equipo con datos ficticios.

**Requisitos**

- Node.js 22.7 o posterior: https://nodejs.org
- Java 17 o 21 (lo usa el emulador de la base de datos): https://adoptium.net
- Internet la primera vez, para descargar dependencias y el emulador.

**Instalar y ejecutar**, desde la carpeta de este archivo:

```bash
npm run preparar
npm start
```

Cuando la terminal muestre los datos de acceso, abre **http://127.0.0.1:5080**

| | |
|---|---|
| Correo | `demo@saiteckfarma.test` |
| Contraseña | `farma123` |
| NIP del dueño | `1234` |
| NIP de Lupita (empleada) | `5678` |

Estos accesos solo existen en la farmacia de prueba. Para terminar, presiona Ctrl+C una sola vez y espera a que cierre. Los cambios se conservan para la próxima vez. Al cerrar, las herramientas de Firebase pueden mostrar "An unexpected error has occurred" aunque los datos sí se guardaron.

Para volver a los datos iniciales: `npm run reiniciar-demo`.

**Qué probar primero**

1. En Dashboard, abre la caja.
2. En Realizar Venta, escribe `parasetamol` con la falta de ortografía, agrégalo y cobra.
3. Busca un antibiótico: antes de cobrar pide los datos de la receta.
4. En Caducidades, revisa lo caducado y dalo de baja.
5. En Productos, usa Llegó mercancía para registrar un lote.
6. En Productos, el botón Lotes muestra de dónde vino y a qué ventas se fue cada lote.

## 2. Publicarla con tu propio Firebase

SaiTeck Farma necesita **su propio proyecto de Firebase**. No uses el de SaiTeck POS ni el de
otra app de la familia: las reglas y funciones de una reemplazarían a las de la otra.

Necesitas Node.js 22 o más nuevo y una cuenta de Google. Desde esta carpeta, en PowerShell:

```powershell
npm.cmd run configurar
```

(En Mac o Linux: `npm run configurar`). El asistente instala lo que falte, inicia tu sesión,
crea el proyecto, llena `public/js/config-proyecto.js` y `.firebaserc`, crea la base de datos,
publica reglas, funciones y página, y al final comprueba cada parte. Pregunta antes de crear
el proyecto y se niega a usar uno que ya sea de SaiTeck POS o de otra app de la familia.

Hay cosas que se hacen en la página de Firebase. El asistente abre el enlace, espera y comprueba:

1. **Plan Blaze** (pago por uso). Lo exigen las Cloud Functions; pon una alerta de presupuesto.
2. **Acceso con correo y contraseña**: encender un interruptor.
3. **Tu cuenta de administración** (opcional), para usar el Panel SaiTeck.

Si se interrumpe o algo falla, ejecuta el mismo comando: sigue desde donde se quedó y no
duplica ni borra nada. No usa gcloud. Con una cuenta de Google de empresa u organización,
puede hacer falta dar un permiso a mano; si pasa, el asistente dice cuál y dónde.

| Para | Comando |
| --- | --- |
| Revisar cómo está todo, sin cambiar nada | `npm.cmd run configurar -- --revisar` |
| Publicar cambios después | `npm.cmd run deploy` |

**Dar de alta una farmacia**

1. En Authentication crea el usuario con su correo y contraseña.
2. La primera vez que entre, la aplicación crea su espacio con el plan Básico y pide al dueño su perfil y su NIP.
3. Para darle el plan Pro, cambia `accesoTotal` a `true` en Firestore, documento `users/{uid}`, o usa el panel de administración si configuraste el paso 5.

El plan Básico incluye Dashboard, Productos, Caducidades, Venta, Reportes de ventas y de antibióticos, Configuración y un usuario adicional. El plan Pro incluye todo y tres usuarios adicionales. La licencia completa es igual al Pro, sin mensualidad y con cinco.

## 3. Pruebas

```bash
npm test
```

Cierra antes `npm start`, porque usan el mismo puerto. Corre las pruebas de las funciones y las de la aplicación contra un emulador. Detalle en `pruebas/README.md`.

## 4. Lo que debes saber antes de usarla con clientes

**Vender sin internet**

- La venta se guarda en el equipo y se sincroniza al volver la conexión.
- Dos equipos sin internet no se ven entre sí. Si los dos venden la última pieza, al sincronizar la segunda venta toma otro lote vigente. Si no hay, se rechaza y queda en la lista de ventas por revisar, aunque la pieza ya se haya entregado.
- Sin internet no se venden lotes a los que les falten menos de 3 días para caducar, por si el reloj del equipo está mal.
- Los descuentos y los cambios de inventario necesitan internet.

**Cobro con tarjeta.** La aplicación no se conecta con ninguna terminal ni pasarela. Cobras en la terminal del banco y registras aquí que el pago fue aprobado.

**Datos de pacientes.** En antibióticos y controlados se guarda solo el folio de la receta que se queda en la farmacia o, si se devuelve, el nombre, la cédula y el domicilio del médico. No se pide nombre, padecimiento ni datos del paciente. En Clientes, para fiado, basta un nombre o apodo.

## 5. Aspectos sanitarios que debe confirmar tu responsable sanitario

SaiTeck Farma ayuda a llevar el control, pero **no certifica el cumplimiento sanitario** ni sustituye los libros autorizados.

| Tema | Qué hace la aplicación | Qué debes confirmar |
|---|---|---|
| Antibióticos | Exige datos de receta, lleva el registro y lo exporta a CSV | Que el formato sirva a tu autoridad sanitaria, y la conservación de recetas y registros por 365 días [1] |
| Controlados (fracciones I, II y III) | Vienen bloqueados. El administrador puede activarlos y entonces exige receta | Que tengas licencia sanitaria, responsable y libros autorizados. El registro de la aplicación no los reemplaza [2][3] |
| Clasificación de cada producto | Guarda la condición de venta que tú captures | Que coincida con la etiqueta. La aplicación no la consulta en ningún padrón |
| Caducados | Impide venderlos y registra la baja | El lugar separado y la destrucción autorizada |
| Devoluciones | Regresan al mismo lote; uno caducado no vuelve a la venta | Si tu farmacia puede aceptar esa devolución. El medicamento debe volver íntegro y vigente [3] |
| Refrigeración | Marca los productos que la necesitan | El registro diario de temperatura, que la aplicación no lleva |

Fuentes consultadas:

1. Acuerdo sobre venta de antibióticos, DOF 27 de mayo de 2010: https://farmacopea.org.mx/Repositorio/LegislacionFiles/Acuerdoantibiotic27may10.pdf
2. Ley General de Salud, artículos 226, 227 y 233: https://mexico.justia.com/federales/leyes/ley-general-de-salud/titulo-decimo-segundo/capitulo-iv
3. Acta de verificación de COFEPRIS para farmacias, AC-03: https://www.gob.mx/cms/uploads/attachment/file/172742/AC-03__Farmacias__boticas_y_droguerias.pdf

Las normas cambian. Verifica la versión vigente.

## 6. Contenido

| Carpeta o archivo | Qué es |
|---|---|
| `public/` | La aplicación: pantallas, estilos, imágenes y módulos |
| `functions/` | Funciones del servidor: NIP y permisos, paquetes y panel |
| `firestore.rules`, `firestore.indexes.json` | Seguridad e índices de la base de datos |
| `local/` | Farmacia ficticia para `npm start` |
| `pruebas/` | Pruebas automáticas |
| `docs/AUDITORIA.md` | Qué se reutilizó de SaiTeck POS, qué se adaptó y qué es nuevo |
| `docs/ARQUITECTURA.md` | Módulos, base de datos, reglas de lotes y migraciones |
| `docs/PARIDAD.md` | Comparación visual con SaiTeck POS, con cada diferencia justificada |
| `docs/ENTREGA.md` | Funciones, limitaciones, pruebas y pendientes |
| `DICCIONARIO-ERRORES.md` | Significado de los códigos de error |
