// reglas.test.mjs - firestore.rules contra el emulador.
// Cada bloque "Hallazgo …" prueba una protección que el informe de auditoría
// pide; con las reglas anteriores a la auditoría esas pruebas FALLAN.

import { test, before, after } from 'node:test';
import { assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { crearEntorno, usarCuenta, sembrar, claimsDe, uidNuevo } from './entorno.mjs';

let entorno;
before(async () => { entorno = await crearEntorno(); });
after(async () => { await entorno?.cleanup(); });

const marca = () => firebase.firestore.FieldValue.serverTimestamp();
const empleado = () => claimsDe({ perfilId: 'emp1', rol: 'empleado', editar: false, eliminar: false, proveedores: false });

// ─── Aislamiento entre cuentas ───────────────────────────────────────────
test('una cuenta no puede leer ni escribir los datos de otra', async () => {
    const a = uidNuevo('a'), b = uidNuevo('b');
    await sembrar(entorno, db => db.doc(`users/${a}/productos/p1`).set({ nombre: 'Leche', stock: 5 }));
    const dbB = usarCuenta(entorno, b);
    await assertFails(dbB.doc(`users/${a}/productos/p1`).get());
    await assertFails(dbB.doc(`users/${a}/ventas/v1`).set({ total: 1 }));
    const anon = entorno.unauthenticatedContext().firestore();
    await assertFails(anon.doc(`users/${a}/productos/p1`).get());
});

// ─── Plan de la cuenta ───────────────────────────────────────────────────
test('la app solo crea la cuenta como Básico y no puede subirse a Pro', async () => {
    const uid = uidNuevo();
    const db = usarCuenta(entorno, uid);
    await assertFails(db.doc(`users/${uid}`).set({ accesoTotal: true }));
    await assertFails(db.doc(`users/${uid}`).set({ accesoTotal: false, licenciaCompleta: true }));
    await assertFails(db.doc(`users/${uid}`).set({ accesoTotal: false, usuariosExtra: 5 }));
    await assertSucceeds(db.doc(`users/${uid}`).set({ accesoTotal: false, creadoEn: marca() }));
    await assertFails(db.doc(`users/${uid}`).update({ accesoTotal: true }));
    await assertFails(db.doc(`users/${uid}`).update({ licenciaCompleta: true }));
    await assertFails(db.doc(`users/${uid}`).update({ usuariosExtra: 5 }));
    await assertFails(db.doc(`users/${uid}`).delete());
});

// ─── Historial: ventas y auditoría solo se agregan ────────────────────────
test('ventas y auditoría: se crean, nunca se modifican ni se borran', async () => {
    const uid = uidNuevo();
    const db = usarCuenta(entorno, uid, claimsDe());
    const venta = db.doc(`users/${uid}/ventas/v1`);
    const datos = { total: 10, metodoPago: 'efectivo', pago: 10, cambio: 0, lotes: { a: 1 }, items: [{ clave: '1', cantidad: 1 }], updatedAt: marca() };
    await assertSucceeds(venta.set(datos));
    const { lotes, ...sinLotes } = datos;
    await assertFails(db.doc(`users/${uid}/ventas/sinlote`).set(sinLotes));
    // V-02: una venta sin productos (items vacío) se rechaza
    await assertFails(db.doc(`users/${uid}/ventas/vacia`).set({ ...datos, items: [] }));
    await assertFails(venta.update({ total: 1 }));
    await assertFails(venta.delete());
    const aud = db.doc(`users/${uid}/auditoria/a1`);
    await assertSucceeds(aud.set({ tipo: 'X' }));
    await assertFails(aud.update({ tipo: 'Y' }));
    await assertFails(aud.delete());
});

// ─── Productos ───────────────────────────────────────────────────────────
test('productos: precio, condición de venta, control de caducidad y borrar exigen el permiso verificado', async () => {
    const uid = uidNuevo();
    await sembrar(entorno, db => db.doc(`users/${uid}/productos/p1`).set({ nombre: 'Jarabe', condicion: 'antibiotico', precioVenta: 10, precioCompra: 6 }));
    const emp = usarCuenta(entorno, uid, empleado()).doc(`users/${uid}/productos/p1`);
    const cambio = datos => ({ ...datos, updatedAt: marca() });
    await assertSucceeds(emp.update(cambio({ categoria: 'Tos' })));
    await assertFails(emp.update({ categoria: 'Tos', updatedAt: '2030-01-01' }));
    for (const datos of [{ precioVenta: 1 }, { condicion: 'libre' }, { sinCaducidad: true }, { stock: 99 }]) await assertFails(emp.update(cambio(datos)));
    await assertFails(emp.delete());
    await assertFails(usarCuenta(entorno, uid).doc(`users/${uid}/productos/p1`).update(cambio({ precioCompra: 1 })));
    const admin = usarCuenta(entorno, uid, claimsDe()).doc(`users/${uid}/productos/p1`);
    await assertSucceeds(admin.update(cambio({ precioVenta: 12 })));
    await assertFails(usarCuenta(entorno, uid, claimsDe({ horas: -1 })).doc(`users/${uid}/productos/p1`).update(cambio({ precioVenta: 13 })));
    await assertSucceeds(admin.delete());
});

// ─── Perfiles y NIP ──────────────────────────────────────────────────────
test('perfiles: el principal se crea una vez; el NIP nunca se guarda ni se lee', async () => {
    const uid = uidNuevo();
    const db = usarCuenta(entorno, uid);
    await assertFails(db.doc(`users/${uid}/perfiles/principal`).set({ nombre: 'Yo', nip: '1234' }));
    await assertSucceeds(db.doc(`users/${uid}/perfiles/principal`).set({ nombre: 'Yo', esPrincipal: true, rol: 'administrador' }));
    await assertFails(db.doc(`users/${uid}/perfiles/principal`).set({ nombre: 'Otra vez' }));
    await assertFails(db.doc(`users/${uid}/perfiles/emp1`).set({ nombre: 'Empleado', rol: 'administrador' }));
    const emp = usarCuenta(entorno, uid, empleado());
    await assertFails(emp.doc(`users/${uid}/perfiles/principal`).update({ rol: 'empleado' }));
    await assertFails(emp.doc(`users/${uid}/seguridad/principal`).get());
    const admin = usarCuenta(entorno, uid, claimsDe());
    await assertFails(admin.doc(`users/${uid}/seguridad/principal`).get());
    await assertFails(admin.doc(`users/${uid}/perfiles/principal`).update({ esPrincipal: false }));
    await assertFails(admin.doc(`users/${uid}/perfiles/principal`).delete());
});

// ─── Gastos, abonos y retiros: solo se anulan ────────────────────────────
test('gastos: se anulan con el permiso verificado; no se editan ni se borran', async () => {
    const uid = uidNuevo();
    const emp = usarCuenta(entorno, uid, empleado());
    const g = emp.doc(`users/${uid}/gastos/g1`);
    await assertSucceeds(g.set({ monto: 50, concepto: 'Luz', anulado: false }));
    await assertFails(g.update({ monto: 5 }));
    await assertFails(g.update({ anulado: true, anuladoEn: 'x' }));
    await assertFails(g.delete());
    const admin = usarCuenta(entorno, uid, claimsDe());
    await assertFails(admin.doc(`users/${uid}/gastos/g1`).update({ anulado: true, monto: 0 }));
    await assertSucceeds(admin.doc(`users/${uid}/gastos/g1`).update({ anulado: true, anuladoEn: 'x', anuladoPor: { id: 'principal' } }));
    await assertFails(admin.doc(`users/${uid}/gastos/g1`).update({ anulado: false, anuladoEn: 'y' }));
});

// ─── Totales diarios ─────────────────────────────────────────────────────
test('totales diarios: se crean con su día; corregirlos es del administrador', async () => {
    const uid = uidNuevo();
    const emp = usarCuenta(entorno, uid, empleado());
    await assertFails(emp.doc(`users/${uid}/totalesDiarios/2026-01-01`).set({ dia: '2026-01-02' }));
    await assertSucceeds(emp.doc(`users/${uid}/totalesDiarios/2026-01-01`).set({ dia: '2026-01-01', totalVentas: 10 }));
    await assertFails(emp.doc(`users/${uid}/totalesDiarios/2026-01-01`).set({ dia: '2026-01-01', totalVentas: 0 }));
    const admin = usarCuenta(entorno, uid, claimsDe());
    await assertSucceeds(admin.doc(`users/${uid}/totalesDiarios/2026-01-01`).set({ dia: '2026-01-01', totalVentas: 11 }));
});

test('Licencia completa: crea pedidos y proveedores aunque accesoTotal sea false', async () => {
    const uid = uidNuevo();
    await sembrar(entorno, d => d.doc(`users/${uid}`).set({ accesoTotal: false, licenciaCompleta: true }));
    const db = usarCuenta(entorno, uid, claimsDe());
    await assertSucceeds(db.doc(`users/${uid}/pedidos/x`).set({ completado: false }));
    await assertSucceeds(db.doc(`users/${uid}/proveedores/p`).set({ nombre: 'Bimbo' }));
    await sembrar(entorno, d => d.doc(`users/${uid}`).set({ accesoTotal: false, licenciaCompleta: false }));
    await assertFails(db.doc(`users/${uid}/pedidos/y`).set({ completado: false }));
});

// ─── Pedidos ─────────────────────────────────────────────────────────────
test('pedidos: Básico no crea; uno recibido ya no se modifica', async () => {
    const uid = uidNuevo();
    await sembrar(entorno, db => db.doc(`users/${uid}`).set({ accesoTotal: false }));
    const db = usarCuenta(entorno, uid, claimsDe());
    await assertFails(db.doc(`users/${uid}/pedidos/x`).set({ completado: false }));
    await sembrar(entorno, d => d.doc(`users/${uid}`).set({ accesoTotal: true }));
    await assertSucceeds(db.doc(`users/${uid}/pedidos/x`).set({ completado: false }));
    await assertSucceeds(db.doc(`users/${uid}/pedidos/x`).update({ completado: true }));
    await assertFails(db.doc(`users/${uid}/pedidos/x`).update({ total: 0 }));
    await assertFails(db.doc(`users/${uid}/pedidos/x`).delete());
});

// ─── Fotografías ─────────────────────────────────────────────────────────
test('fotos: solo imágenes pequeñas y solo de la propia cuenta', async () => {
    const uid = uidNuevo('a');
    const db = usarCuenta(entorno, uid, empleado()), foto = db.doc(`users/${uid}/fotos/p1`);
    await assertSucceeds(foto.set({ datos: 'data:image/webp;base64,AAAA', v: 1, updatedAt: marca() }));
    await assertFails(foto.set({ datos: 'data:image/svg+xml;base64,AAAA', v: 1 }));
    await assertFails(foto.set({ datos: 'data:image/webp;base64,' + 'A'.repeat(200001), v: 1 }));
    await assertFails(usarCuenta(entorno, uidNuevo('b')).doc(`users/${uid}/fotos/p1`).get());
});

// ═══ Hallazgos de la auditoría (fallan con las reglas anteriores) ═════════

test('Hallazgo A-03: un corte de caja cerrado no se modifica ni se borra', async () => {
    const uid = uidNuevo();
    const emp = usarCuenta(entorno, uid, empleado());
    const t = emp.doc(`users/${uid}/turnosCaja/t1`);
    await assertFails(t.set({ estado: 'cerrado', fondo: 0 }));                 // no nace cerrado
    await assertSucceeds(t.set({ estado: 'abierto', fondo: 500 }));
    await assertSucceeds(t.update({ estado: 'cerrado', contado: 480, esperado: 500, diferencia: -20 }));
    await assertFails(t.update({ diferencia: 0, contado: 500 }));              // maquillar el faltante
    await assertFails(t.update({ estado: 'abierto' }));
    await assertFails(t.delete());
});

test('Hallazgo A-04: el contador de tickets no puede retroceder ni borrarse', async () => {
    const uid = uidNuevo();
    const db = usarCuenta(entorno, uid, empleado());
    const c = db.doc(`users/${uid}/contadores/ventas`);
    await assertSucceeds(c.set({ ultimoTicket: 10 }, { merge: true }));
    await assertSucceeds(c.set({ ultimoTicket: 11 }, { merge: true }));
    await assertFails(c.set({ ultimoTicket: 1 }, { merge: true }));
    await assertFails(c.delete());
    const cod = db.doc(`users/${uid}/contadores/codigosInternos`);
    await assertSucceeds(cod.set({ siguiente: 5 }));
    await assertFails(cod.set({ siguiente: 2 }));
});

test('Hallazgo A-05: una devolución no puede superar lo vendido ni inventarse', async () => {
    const uid = uidNuevo();
    await sembrar(entorno, db => db.doc(`users/${uid}/ventas/v1`).set({ total: 100, metodoPago: 'efectivo', items: [] }));
    const db = usarCuenta(entorno, uid, empleado());
    const dev = (id, total, totalDevuelto, ventaOriginalId = 'v1') => {
        const lote = db.batch();
        lote.set(db.doc(`users/${uid}/ventas/${id}`), { tipo: 'devolucion', ventaOriginalId, total, metodoPago: 'efectivo' });
        lote.set(db.doc(`users/${uid}/devolucionesVenta/${ventaOriginalId}`), { ventaOriginalId, devuelto: {}, totalDevuelto });
        return lote.commit();
    };
    await assertFails(dev('d0', -50, 50, 'no-existe'));     // venta inexistente
    await assertFails(dev('d1', -150, 150));                // más de lo vendido
    await assertSucceeds(dev('d2', -60, 60));
    await assertFails(dev('d3', -60, 60));                  // el control no sube: se repetiría la misma devolución
    await assertFails(dev('d4', -50, 120));                 // supera lo vendido en total
    await assertSucceeds(dev('d5', -40, 100));
    await assertFails(db.doc(`users/${uid}/devolucionesVenta/v1`).delete());
    await assertFails(db.doc(`users/${uid}/devolucionesVenta/v1`).set({ ventaOriginalId: 'v1', devuelto: {}, totalDevuelto: 0 }));
    // Una devolución suelta, sin su registro de control, tampoco
    await assertFails(db.doc(`users/${uid}/ventas/d6`).set({ tipo: 'devolucion', ventaOriginalId: 'v1', total: -1 }));
});

test('Hallazgo A-06: eliminar un cliente exige el permiso verificado (NIP)', async () => {
    const uid = uidNuevo();
    const emp = usarCuenta(entorno, uid, empleado());
    await assertSucceeds(emp.doc(`users/${uid}/clientes/c1`).set({ nombre: 'Ana' }));
    await assertSucceeds(emp.doc(`users/${uid}/clientes/c1`).update({ telefono: '555' }));
    await assertFails(emp.doc(`users/${uid}/clientes/c1`).delete());
    const admin = usarCuenta(entorno, uid, claimsDe());
    await assertSucceeds(admin.doc(`users/${uid}/clientes/c1`).delete());
});

test('Hallazgo A-08: una venta no puede restar dinero (total, pago o cambio inflado)', async () => {
    const uid = uidNuevo();
    const db = usarCuenta(entorno, uid, empleado());
    const v = (id, datos) => db.doc(`users/${uid}/ventas/${id}`).set({ items: [{ clave: '1', cantidad: 1 }], lotes: { a: 1 }, updatedAt: marca(), ...datos });
    await assertSucceeds(v('ok1', { total: 80, metodoPago: 'efectivo', pago: 100, cambio: 20 }));
    await assertSucceeds(v('ok2', { total: 80, metodoPago: 'tarjeta', pago: 80, cambio: 0 }));
    await assertSucceeds(v('ok3', { total: 80, metodoPago: 'fiado', pago: 0, cambio: 0 }));
    await assertFails(v('m1', { total: -500, metodoPago: 'efectivo', pago: -500, cambio: 0 }));
    await assertFails(v('m2', { total: 10, metodoPago: 'efectivo', pago: 100, cambio: 900 }));
    await assertFails(v('m3', { total: 10, metodoPago: 'tarjeta', pago: 10, cambio: 5 }));
    await assertFails(v('m4', { total: '10', metodoPago: 'efectivo' }));
});
