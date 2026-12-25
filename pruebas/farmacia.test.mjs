// farmacia.test.mjs - Lotes, caducidades, FEFO, recetas, descuentos y sus reglas.
// Módulos reales del navegador contra el emulador, con las reglas reales.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import {
    crearEntorno, usarCuenta, sembrar, claimsDe, uidNuevo, perfilEnUso, modulo, cargarModulos, farmaciaEn, dentroDe, lote, PARA
} from './entorno.mjs';

let entorno, m;
before(async () => {
    entorno = await crearEntorno();
    m = await cargarModulos('storage.js', 'recetas.js', 'reportesInventario.js', 'busqueda.js', 'reposicion.js');
});
after(async () => { await entorno?.cleanup(); });
beforeEach(() => { globalThis.localStorage.clear(); delete globalThis.configuracionManager; perfilEnUso(); });

const marca = () => firebase.firestore.FieldValue.serverTimestamp();
const espera = ms => new Promise(r => setTimeout(r, ms));
const farmacia = opciones => farmaciaEn(entorno, opciones);
const vender = async (f, id, n, pago = { metodoPago: 'tarjeta' }) => {
    const r = f.vm.agregarConValidacion(f.pm.obtenerPorId(id), { cantidad: n });
    if (!r.success) return r;
    return f.vm.finalizarVenta({ montoCobrado: f.vm.calcularTotal(), ...pago });
};

// ─── Lotes y entradas ────────────────────────────────────────────────────
test('alta con existencias: crea producto, lote y movimiento; otra entrada no duplica el producto', async () => {
    const f = await farmacia({ productos: {} });
    const r = await f.pm.agregar({ ...PARA, codigoInterno: 'A-01', stock: 10, lote: 'l1 ', caducidad: dentroDe(200) });
    assert.equal(r.success, true, r.message);
    await f.recargar();
    let p = f.pm.obtenerPorId(r.id);
    assert.equal(p.stock, 10);
    const r2 = await f.pm.registrarLlegada([
        { productoId: r.id, cantidad: 5, lote: 'L2', caducidad: dentroDe(400), costo: 33, actualizarCosto: true },
        { productoId: r.id, cantidad: 2, lote: 'L1', caducidad: dentroDe(200), costo: 30 }
    ], { proveedorNombre: 'Distribuidora de Ejemplo' });
    assert.equal(r2.success, true, r2.message);
    await f.recargar();
    p = f.pm.obtenerPorId(r.id);
    assert.deepEqual([f.pm.obtenerTodos().length, f.inv.lotes.length, p.stock, p.precioCompra], [1, 2, 17, 33]);
    assert.equal(f.inv.lotes.find(l => l.numero === 'L1').disponible, 12);
    const t = await f.inv.obtenerTrazabilidad(r.id);
    assert.deepEqual([t.renglones.length, t.existencia, t.diferencia], [3, 17, 0]);
});

test('entrada: exige lote y caducidad, rechaza lote vencido, fecha imposible y fecha distinta para el mismo lote', async () => {
    const f = await farmacia({ lotes: { a: lote('p1', 'L1', 100, 3) } });
    const entrar = x => f.pm.registrarLlegada([{ productoId: 'p1', cantidad: 1, lote: 'N', caducidad: dentroDe(90), ...x }]);
    for (const malo of [{ lote: '' }, { caducidad: '' }, { caducidad: '2027-02-31' }, { caducidad: dentroDe(-1) },
        { cantidad: 0 }, { cantidad: 1.5 }, { cantidad: -2 }, { costo: -1 }, { lote: 'L1', caducidad: dentroDe(101) }]) {
        const r = await entrar(malo);
        assert.equal(r.success, false, JSON.stringify(malo)); assert.ok(r.message);
    }
    assert.equal((await f.lista('movimientosInventario')).length, 0);
    assert.equal((await entrar({ caducidad: dentroDe(0) })).success, true, 'el día de su caducidad aún es vigente');
});

test('códigos repetidos: ni el código de barras ni el interno se duplican', async () => {
    const f = await farmacia({ productos: {} });
    assert.equal((await f.pm.agregar({ ...PARA, codigoInterno: 'A-01' })).success, true);
    await f.recargar();
    assert.equal((await f.pm.agregar({ ...PARA, nombre: 'Otro' })).claveEnUso, true);
    assert.match((await f.pm.agregar({ ...PARA, clave: 99, nombre: 'Otro', codigoInterno: 'a-01' })).message, /código interno/);
});

// ─── FEFO ────────────────────────────────────────────────────────────────
test('FEFO: sale primero lo que caduca antes, sigue con el siguiente y la venta dice qué lotes usó', async () => {
    const f = await farmacia({ lotes: {
        lejano: lote('p1', 'LEJ', 300, 10, { costo: 40 }), cerca: lote('p1', 'CER', 20, 3), vencido: lote('p1', 'VEN', -1, 50), fuera: lote('p1', 'APA', 5, 50, { apartado: true })
    } });
    assert.equal(f.pm.obtenerPorId('p1').stock, 13);
    const r = await vender(f, 'p1', 5);
    assert.equal(r.success, true, r.message);
    const [v] = await f.lista('ventas');
    assert.deepEqual(v.lotes, { cerca: 3, lejano: 2 });
    assert.deepEqual(v.items[0].lotes.map(l => [l.numero, l.cantidad]), [['CER', 3], ['LEJ', 2]]);
    assert.equal(v.items[0].producto.precioCompra, 34);
    assert.deepEqual([(await f.leer('lotes/cerca')).disponible, (await f.leer('lotes/lejano')).disponible, (await f.leer('lotes/vencido')).disponible], [0, 8, 50]);
    assert.match(f.vm.generarTicket(v), /Lote CER/);
});

test('el mismo producto en dos renglones del carrito no vende dos veces la misma pieza', async () => {
    const f = await farmacia({ lotes: { a: lote('p1', 'A', 50, 5) } });
    f.vm.agregarConValidacion(f.pm.obtenerPorId('p1'), { cantidad: 3 });
    f.vm.ventaActual.push({ producto: { ...f.vm.ventaActual[0].producto }, cantidad: 2, subtotal: 100 });
    const r = await f.vm.finalizarVenta({ metodoPago: 'tarjeta', montoCobrado: f.vm.calcularTotal() });
    assert.equal(r.success, true, r.message);
    assert.equal((await f.leer('lotes/a')).disponible, 0);
});

test('un caducado no se vende: ni por código, ni por nombre, ni con la pantalla desactualizada, ni directo a la base', async () => {
    const f = await farmacia({ lotes: { v: lote('p1', 'V', -1, 9) } });
    const porCodigo = f.vm.resolverEntrada('7501');
    const r = f.vm.agregarConValidacion(porCodigo.producto || f.pm.obtenerPorId('p1'), { cantidad: 1 });
    assert.equal(r.success, false); assert.match(r.message, /caduc/);
    // Una caja con el dato viejo (cree que el lote sigue vigente)
    const viejo = f.inv.lotes[0]; f.inv._recibirLotes([{ ...viejo, caducidad: dentroDe(60) }]); f.pm.invalidarExistencias();
    assert.equal((await vender(f, 'p1', 1)).success, false);
    // Sin pasar por la aplicación
    const b = f.db.batch(), ref = f.doc('ventas/x1');
    b.set(ref, { total: 50, metodoPago: 'tarjeta', items: [{}], lotes: { v: 1 } });
    b.update(f.doc('lotes/v'), { disponible: 8, operacion: { tipo: 'ventas', id: 'x1' }, updatedAt: marca() });
    await assertFails(b.commit());
    assert.equal((await f.lista('ventas')).length, 0);
});

test('dos cajas a la vez no venden las mismas piezas', async () => {
    const f = await farmacia({ lotes: { a: lote('p1', 'A', 50, 5), b: lote('p1', 'B', 90, 1) } });
    const cajas = await Promise.all(Array.from({ length: 6 }, () => f.equipo()));
    const r = await Promise.all(cajas.map(c => vender(c, 'p1', 2)));
    assert.equal(r.filter(x => x.success).length, 3, r.map(x => x.message).join('|'));
    assert.deepEqual([(await f.leer('lotes/a')).disponible, (await f.leer('lotes/b')).disponible], [0, 0]);
    const tickets = (await f.lista('ventas')).map(v => v.numeroTicket);
    assert.equal(new Set(tickets).size, 3);
});

test('venta con 45 lotes distintos: cabe en una operación', async () => {
    const lotes = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`l${i}`, lote('p1', `N${i}`, 10 + i, 1)]));
    const f = await farmacia({ lotes });
    const r = await vender(f, 'p1', 45);
    assert.equal(r.success, true, r.message);
    assert.ok((await f.lista('lotes')).every(l => l.disponible === 0));
});

// ─── Devoluciones ────────────────────────────────────────────────────────
test('devolución: regresa a su lote, respeta el descuento, no pasa de lo vendido y puede no reingresar', async () => {
    const f = await farmacia({ lotes: { a: lote('p1', 'A', 50, 2), b: lote('p1', 'B', 90, 5) } });
    f.vm.agregarConValidacion(f.pm.obtenerPorId('p1'), { cantidad: 3 });
    assert.equal((await f.vm.aplicarDescuento({ tipo: 'monto', valor: 10 })).success, true);
    assert.equal((await f.vm.finalizarVenta({ metodoPago: 'tarjeta', montoCobrado: 140 })).success, true);
    const [v] = await f.lista('ventas');
    assert.deepEqual([v.total, v.descuento], [140, 10]);
    const r1 = await f.vm.devolverVenta(v.id, [{ indice: 0, loteId: 'a', cantidad: 1 }]);
    assert.equal(r1.success, true, r1.message);
    const r2 = await f.vm.devolverVenta(v.id, [{ indice: 0, loteId: 'b', cantidad: 1 }], { reingresa: false });
    assert.equal(r2.success, true, r2.message);
    assert.equal((await f.vm.devolverVenta(v.id, [{ indice: 0, loteId: 'b', cantidad: 1 }])).success, false);
    assert.equal((await f.vm.devolverVenta(v.id, [{ indice: 0, loteId: 'a', cantidad: 1 }])).success, true);
    const ventas = await f.lista('ventas');
    assert.equal(Math.round(ventas.reduce((s, x) => s + x.total, 0) * 100), 0, 'devolver todo regresa exactamente lo cobrado');
    assert.deepEqual([(await f.leer('lotes/a')).disponible, (await f.leer('lotes/b')).disponible], [2, 4]);
});

// ─── Bajas, ajustes, retiros y correcciones ──────────────────────────────
test('bajas, conteo, retiro y corrección quedan en la historia con motivo; el histórico no se altera', async () => {
    const f = await farmacia({ lotes: { a: lote('p1', 'A', 50, 9), v: lote('p1', 'V', -3, 4) } });
    assert.equal((await f.inv.registrarBaja([{ loteId: 'a', cantidad: 1 }], { motivo: 'caducado' })).success, false, 'a no ha caducado');
    assert.equal((await f.inv.registrarBaja([{ loteId: 'a', cantidad: 10 }], { motivo: 'danado' })).success, false);
    assert.equal((await f.inv.registrarBaja([{ loteId: 'v', cantidad: 4 }], { motivo: 'caducado' })).success, true);
    assert.equal((await f.inv.ajustarLote('a', 7, '')).success, false, 'exige motivo');
    assert.equal((await f.inv.ajustarLote('a', 7, 'Conteo')).success, true);
    assert.equal((await f.inv.apartarLote('a', true, 'Alerta sanitaria')).success, true);
    await f.recargar();
    assert.equal(f.pm.obtenerPorId('p1').stock, 0);
    assert.equal((await vender(f, 'p1', 1)).success, false);
    assert.equal((await f.inv.apartarLote('a', false, 'Aclarado')).success, true);
    assert.equal((await f.inv.corregirLote('a', { numero: 'A2', caducidad: dentroDe(40) }, 'Captura')).success, true);
    await f.recargar();
    assert.equal(f.inv.costoMermasDelDia(new Date()), 120);
    const [mov] = await f.lista('movimientosInventario');
    await assertFails(f.doc(`movimientosInventario/${mov.id}`).update({ nota: 'x' }));
    await assertFails(f.doc(`movimientosInventario/${mov.id}`).delete());
    await assertFails(f.doc('lotes/a').delete());
    await assertFails(f.doc('lotes/a').update({ disponible: 99, updatedAt: marca() }));
});

test('permisos: un empleado sin autorización no ajusta, corrige, libera ni descuenta; sí vende y retira', async () => {
    const claims = claimsDe({ perfilId: 'e', rol: 'empleado', editar: false, eliminar: false, proveedores: false, descuento: false });
    const f = await farmacia({ claims, lotes: { a: lote('p1', 'A', 50, 9), r: lote('p1', 'R', 60, 3, { apartado: true }) } });
    assert.equal((await f.inv.ajustarLote('a', 100, 'x')).success, false);
    assert.equal((await f.inv.corregirLote('a', { numero: 'Z', caducidad: dentroDe(900) }, 'x')).success, false);
    assert.equal((await f.inv.apartarLote('r', false, 'x')).success, false);
    assert.equal((await f.inv.apartarLote('a', true, 'dudoso')).success, true);
    const g = await farmacia({ claims, lotes: { a: lote('p1', 'A', 50, 9) } });
    g.vm.agregarConValidacion(g.pm.obtenerPorId('p1'), { cantidad: 1 });
    await g.vm.aplicarDescuento({ tipo: 'porcentaje', valor: 50 });
    assert.equal((await g.vm.finalizarVenta({ metodoPago: 'tarjeta', montoCobrado: g.vm.calcularTotal() })).success, false, 'las reglas lo rechazan');
    g.vm.quitarDescuento();
    assert.equal((await g.vm.finalizarVenta({ metodoPago: 'tarjeta', montoCobrado: 50 })).success, true);
    await assertFails(g.doc('productos/p1').update({ condicion: 'libre', updatedAt: marca() }));
});

test('reglas: un lote no cambia sin su registro nuevo ni por otra cantidad', async () => {
    const f = await farmacia({ lotes: { a: lote('p1', 'A', 50, 9) }, otros: { 'ventas/vieja': { total: 50, metodoPago: 'tarjeta', items: [{}], lotes: { a: 1 } } } });
    await assertFails(f.doc('lotes/a').update({ disponible: 8, operacion: { tipo: 'ventas', id: 'vieja' }, updatedAt: marca() }));
    const intento = (venta, cambios) => {
        const b = f.db.batch(), ref = f.doc(`ventas/${uidNuevo('v')}`);
        b.set(ref, { total: 50, metodoPago: 'tarjeta', items: [{}], ...venta });
        b.update(f.doc('lotes/a'), { operacion: { tipo: 'ventas', id: ref.id }, updatedAt: marca(), ...cambios });
        return b.commit();
    };
    await assertFails(intento({ lotes: { a: 1 } }, { disponible: 5 }));
    await assertFails(intento({ lotes: { a: 1 } }, { disponible: 10 }));
    await assertFails(intento({ lotes: { a: 1 } }, { disponible: 8, caducidad: '2099-01-01' }));
    await assertFails(intento({ lotes: { a: 10 } }, { disponible: -1 }));
    await assertFails(intento({}, { disponible: 8 }));
    await assertSucceeds(intento({ lotes: { a: 1 } }, { disponible: 8 }));
    await assertFails(f.doc('lotes/nuevo').set({ ...lote('p1', 'X', 50, 5), updatedAt: marca() }));
});

// ─── Recetas y controlados ───────────────────────────────────────────────
test('receta: se confirma al vender; antibiótico con folio o médico; controlado bloqueado', async () => {
    const f = await farmacia({
        productos: { p1: { ...PARA, condicion: 'receta' }, ab: { ...PARA, clave: 2, nombre: 'Amoxil', condicion: 'antibiotico' }, ct: { ...PARA, clave: 3, nombre: 'Clonazepam', condicion: 'controlado' } },
        lotes: { a: lote('p1', 'A', 50, 9), b: lote('ab', 'B', 50, 9), c: lote('ct', 'C', 50, 9) }
    });
    assert.equal((await vender(f, 'p1', 1)).requiereReceta, true);
    assert.equal((await f.vm.finalizarVenta({ metodoPago: 'tarjeta', montoCobrado: 50, receta: { revisada: true } })).success, true);
    const antibiotico = receta => f.vm.finalizarVenta({ metodoPago: 'tarjeta', montoCobrado: 50, receta });
    f.vm.agregarConValidacion(f.pm.obtenerPorId('ab'), { cantidad: 1 });
    assert.equal((await antibiotico({ revisada: true })).success, false);
    assert.equal((await antibiotico({ revisada: true, retenida: true, folio: '' })).success, false);
    assert.equal((await antibiotico({ revisada: true, retenida: true, folio: '7' })).success, true);
    assert.match(f.vm.agregarConValidacion(f.pm.obtenerPorId('ct'), { cantidad: 1 }).message, /controlado/);
    await f.recargar();
    assert.equal(m.siguienteFolio(f.vm.ventas), '8');
    const filas = m.registroAntibioticos({ productos: f.pm.productos, movimientos: f.inv.movimientos, ventas: f.vm.ventas });
    assert.deepEqual(filas.map(x => [x.operacion, x.lote, x.folio]), [['Venta', 'B', '7']]);
});

// ─── Sin conexión ────────────────────────────────────────────────────────
test('sin conexión: usa lotes seguros, y si otra caja los agotó se reasigna al siguiente lote al volver la red', async () => {
    const f = await farmacia({ lotes: { pronto: lote('p1', 'HOY', 1, 5), a: lote('p1', 'A', 50, 2), b: lote('p1', 'B', 90, 5) } });
    const carrito = f.vm; carrito.agregarConValidacion(f.pm.obtenerPorId('p1'), { cantidad: 2 });
    const hayRed = m.StorageManager.hayRed;
    m.StorageManager.hayRed = () => false;
    await f.db.disableNetwork();
    const r = await carrito.finalizarVenta({ metodoPago: 'efectivo', pagoCliente: 100 });
    assert.equal(r.success, true, r.message);
    await sembrar(entorno, db => db.doc(`users/${f.uid}/lotes/a`).update({ disponible: 1 }));   // otra caja vendió
    m.StorageManager.hayRed = hayRed;
    await f.db.enableNetwork();
    let ventas = [];
    for (let i = 0; i < 100 && ventas.length === 0; i++) {
        await espera(100);
        await sembrar(entorno, async db => { ventas = (await db.collection(`users/${f.uid}/ventas`).get()).docs.map(d => d.data()); });
    }
    assert.equal(ventas.length, 1);
    assert.equal(ventas[0].reasignada, true);
    assert.equal(ventas[0].total, 100);
    assert.equal(Object.values(ventas[0].lotes).reduce((a, b) => a + b, 0), 2);
    await espera(300);
    assert.deepEqual(carrito.obtenerPendientesLocales(), []);
});

test('sin conexión no se vende un lote que caduca en menos de 3 días', async () => {
    const f = await farmacia({ lotes: { pronto: lote('p1', 'HOY', 1, 5) } });
    f.vm.agregarConValidacion(f.pm.obtenerPorId('p1'), { cantidad: 1 });
    const hayRed = m.StorageManager.hayRed; m.StorageManager.hayRed = () => false;
    const r = await f.vm.finalizarVenta({ metodoPago: 'efectivo', pagoCliente: 100 });
    m.StorageManager.hayRed = hayRed;
    assert.equal(r.success, false); assert.match(r.message, /internet/);
});

// ─── Pedidos, búsqueda y reposición ──────────────────────────────────────
test('recibir un pedido crea los lotes con su caducidad y queda en el historial de compras', async () => {
    const f = await farmacia({ otros: { 'pedidos/x': {
        proveedorId: 'n', proveedorNombre: 'Distribuidora de Ejemplo', completado: false, total: 60, fechaCreacion: '2026-01-01T00:00:00.000Z',
        items: [{ productoId: 'p1', productoClave: 7501, productoNombre: 'Dolorín', cantidad: 2, precioCompra: 30, subtotal: 60 }]
    } } });
    f.pedidos.pedidos = await f.lista('pedidos');
    const fila = { productoId: 'p1', productoClave: 7501, recibido: true, cantidadRecibida: 2, precioRecibido: 30, cantidad: 2, precioCompra: 30, precio: 30 };
    const sin = await f.pedidos.completarPedido('x', [fila]);
    assert.equal(sin.success, false, 'sin lote ni caducidad no se recibe');
    const r = await f.pedidos.completarPedido('x', [{ ...fila, lote: 'P1', caducidad: dentroDe(300) }]);
    assert.equal(r.success, true, r.message);
    await f.recargar();
    assert.equal(f.pm.obtenerPorId('p1').stock, 2);
    assert.equal(f.inv.movimientos[0].pedidoId, 'x');
});

test('búsqueda: tolera errores, encuentra por genérico, y una coincidencia aproximada nunca se agrega sola', async () => {
    const f = await farmacia({ productos: { p1: PARA, i: { ...PARA, clave: 8, nombre: 'Flexinal', generico: 'Ibuprofeno', codigoInterno: 'IBU-1' } }, lotes: {} });
    const nombres = t => m.buscarProductos(f.pm.obtenerTodos(), t, 5).map(p => p.nombre);
    assert.deepEqual(nombres('parasetamol'), ['Dolorín']);
    assert.deepEqual(nombres('ibuprofen'), ['Flexinal']);
    assert.deepEqual(nombres('ibu-1'), ['Flexinal']);
    assert.notEqual(f.vm.resolverEntrada('parasetanol').tipo, 'agregar');
});

test('por pedir: lo caducado no cuenta como existencia', () => {
    const { total } = m.calcularPorPedir({ productos: [{ id: 'x', nombre: 'X', stock: 0, stockTotal: 50, stockMinimo: 5 }], ventas: [], proveedores: [] });
    assert.equal(total, 1);
});

test('un pedido que llega en dos lotes suma en el mismo renglón del pedido', async () => {
    const f = await farmacia({ otros: { 'pedidos/x': {
        proveedorId: 'n', proveedorNombre: 'Distribuidora de Ejemplo', completado: false, total: 300, fechaCreacion: '2026-01-01T00:00:00.000Z',
        items: [{ productoId: 'p1', productoClave: 7501, productoNombre: 'Dolorín', cantidad: 10, precioCompra: 30, subtotal: 300 }]
    } } });
    f.pedidos.pedidos = await f.lista('pedidos');
    const fila = { productoId: 'p1', productoClave: 7501, recibido: true, cantidad: 10, precioCompra: 30, precioRecibido: 30 };
    const r = await f.pedidos.completarPedido('x', [
        { ...fila, cantidad: 6, lote: 'P1', caducidad: dentroDe(300) },
        { ...fila, cantidad: 4, lote: 'P2', caducidad: dentroDe(400), otroLote: true }
    ]);
    assert.equal(r.success, true, r.message);
    await f.recargar();
    assert.deepEqual(f.inv.lotes.map(l => [l.numero, l.disponible]).sort(), [['P1', 6], ['P2', 4]]);
    assert.equal(f.inv.movimientos.length, 1);
});

test('reportes: caducado sin baja, baja rotación, valor y registro de antibióticos salen de los datos reales', async () => {
    const f = await farmacia({
        productos: { p1: PARA, a: { ...PARA, clave: 9, nombre: 'Amoxilab', generico: 'Amoxicilina', condicion: 'antibiotico' } },
        lotes: { v: lote('p1', 'VEN', -3, 4), b: lote('p1', 'BUE', 300, 10), x: lote('a', 'AX', 300, 5) }
    });
    const venta = await vender(f, 'a', 2, { metodoPago: 'tarjeta', receta: { revisada: true, retenida: true, folio: '7' } });
    assert.equal(venta.success, true, venta.message);
    await f.recargar();
    const productos = f.pm.obtenerTodos(), grupos = f.inv.clasificarLotes(), alertas = f.inv.alertas();
    const periodo = { enPeriodo: () => true, etiqueta: 'Hoy' };
    const caducar = m.reportePorCaducar({ grupos, hoy: m.hoyMexico(new Date()), alertas });
    assert.deepEqual(caducar.filas.map(x => [x[1], x[4], x[6]]), [['VEN', 4, 'Caducado']]);
    const lentos = m.reporteBajaRotacion({ productos, ventas: f.vm.ventas, desde: new Date(Date.now() - 30 * 864e5) });
    assert.ok(JSON.stringify(lentos.filas).includes('Dolorín'));
    const valor = m.reporteValor({ productos });
    assert.equal(valor.tarjetas[0].valor, '$510.00', '17 piezas a $30, incluidas las caducadas');
    assert.equal(valor.tarjetas[1].valor, '$650.00', 'solo las 13 que se pueden vender, a $50');
    const anti = m.reporteAntibioticos({ productos, movimientos: f.inv.movimientos, ventas: f.vm.ventas, periodo });
    assert.equal(anti.filas.length, 1);
    assert.ok(anti.filas[0].includes('7') && anti.filas[0].includes('AX'));
});
