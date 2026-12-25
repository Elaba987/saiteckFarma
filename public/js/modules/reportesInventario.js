// reportesInventario.js - Reportes de existencias, lotes y caducidades.
// Funciones puras: reciben los datos y devuelven
//   { titulo, nota?, tarjetas: [{etiqueta, valor, clase?}], columnas: string[], filas: Array<Array> }
// Una sola tabla en pantalla y un solo CSV sirven para todos.

import { redondearMoneda, esDevolucion } from './util.js';
import { formatearCaducidad, textoVencimiento, describirParte } from './lotes.js';
import { MOTIVOS_BAJA, TIPOS_MOVIMIENTO } from './inventario.js';
import { registroAntibioticos } from './recetas.js';

export const DIAS_ROTACION = 30;

/** periodo: usa el selector de fechas · permiso: quién lo ve */
export const REPORTES_INVENTARIO = {
    'inv-existencias': { etiqueta: '📦 Existencias',                       permiso: 'reportes_generar' },
    'inv-caducar':     { etiqueta: '📅 Por caducar',                       permiso: 'reportes_ventas' },
    'inv-rotacion':    { etiqueta: '🐢 Baja rotación',                     permiso: 'reportes_generar' },
    'inv-valor':       { etiqueta: '💵 Valor del inventario',              permiso: 'reportes_generar' },
    'inv-perdidas':    { etiqueta: '📉 Pérdidas por caducidad y mermas',   permiso: 'reportes_generar', periodo: true },
    'inv-movimientos': { etiqueta: '🔁 Movimientos',                       permiso: 'reportes_generar', periodo: true },
    'inv-antibioticos': { etiqueta: '💊 Registro de antibióticos',         permiso: 'reportes_ventas',  periodo: true }
};

const dinero = n => `$${redondearMoneda(n).toFixed(2)}`;
const suma   = (lista, f) => lista.reduce((s, x) => s + (Number(f(x)) || 0), 0);
const fechaHora = iso => new Date(iso).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' });
const descripcion = p => [p.nombre, p.concentracion].filter(Boolean).join(' ');

export function reporteExistencias({ productos }) {
    const lista = [...productos].sort((a, b) => a.nombre.localeCompare(b.nombre));
    return {
        titulo: 'Existencias',
        tarjetas: [
            { etiqueta: 'Productos', valor: lista.length },
            { etiqueta: 'Piezas a la venta', valor: suma(lista, p => p.stock) },
            { etiqueta: 'Agotados', valor: lista.filter(p => p.stock === 0).length, clase: 'is-danger' }
        ],
        columnas: ['Código', 'Producto', 'Genérico', 'A la venta', 'Caducado', 'Retirado', 'Total', 'Próxima caducidad'],
        filas: lista.map(p => [p.clave, descripcion(p), p.generico || '', p.stock, p.stockCaducado, p.stockApartado, p.stockTotal,
            p.proximaCaducidad ? formatearCaducidad(p.proximaCaducidad) : '-'])
    };
}

export function reportePorCaducar({ grupos, hoy, alertas }) {
    const estados = [['caducados', 'Caducado'], ['criticos', 'Urgente'], ['proximos', 'Próximo']];
    const lista = estados.flatMap(([grupo, estado]) => grupos[grupo].map(x => ({ ...x, estado })));
    const valor = grupo => dinero(suma(grupos[grupo], x => x.lote.disponible * x.lote.costo));
    return {
        titulo: `Lotes caducados o que vencen en ${alertas.proximo} días`,
        tarjetas: [
            { etiqueta: 'Caducados, a costo', valor: valor('caducados'), clase: 'is-danger' },
            { etiqueta: `Vencen en ${alertas.critico} días, a costo`, valor: valor('criticos'), clase: 'is-warning' },
            { etiqueta: `Vencen en ${alertas.proximo} días, a costo`, valor: valor('proximos') }
        ],
        columnas: ['Producto', 'Lote', 'Caducidad', 'Vence', 'Piezas', 'Costo', 'Estado'],
        filas: lista.map(({ lote, producto, estado }) => [descripcion(producto), lote.numero || 's/n', formatearCaducidad(lote.caducidad),
            textoVencimiento(lote.caducidad, hoy), lote.disponible, dinero(lote.disponible * lote.costo), estado])
    };
}

/** Productos con existencias que casi no se venden, los de más dinero detenido primero */
export function reporteBajaRotacion({ productos, ventas, desde }) {
    const vendido = new Map();
    for (const v of ventas) {
        if (new Date(v.fecha) < desde) continue;
        for (const i of v.items || []) {
            const id = i.producto?.id;
            vendido.set(id, (vendido.get(id) || 0) + (esDevolucion(v) ? -1 : 1) * (Number(i.cantidad) || 0));
        }
    }
    const lentos = productos.filter(p => p.stock > 0)
        .map(p => ({ p, piezas: Math.max(0, vendido.get(p.id) || 0) }))
        .map(x => ({ ...x, dias: x.piezas > 0 ? Math.round(x.p.stock / (x.piezas / DIAS_ROTACION)) : null }))
        .filter(x => x.dias === null || x.dias > 90)
        .sort((a, b) => b.p.valorCosto - a.p.valorCosto);
    return {
        titulo: 'Baja rotación',
        nota: `Productos sin ventas en los últimos ${DIAS_ROTACION} días, o con existencias para más de 90 días al ritmo actual.`,
        tarjetas: [
            { etiqueta: 'Productos', valor: lentos.length },
            { etiqueta: 'Sin ventas', valor: lentos.filter(x => x.piezas === 0).length, clase: 'is-warning' },
            { etiqueta: 'Dinero detenido, a costo', valor: dinero(suma(lentos, x => x.p.valorCosto)) }
        ],
        columnas: ['Producto', 'A la venta', `Vendidas en ${DIAS_ROTACION} días`, 'Alcanza para', 'Valor a costo', 'Próxima caducidad'],
        filas: lentos.map(({ p, piezas, dias }) => [descripcion(p), p.stock, piezas, dias === null ? 'Sin ventas' : `${dias} días`,
            dinero(p.valorCosto), p.proximaCaducidad ? formatearCaducidad(p.proximaCaducidad) : '-'])
    };
}

export function reporteValor({ productos }) {
    const grupos = new Map();
    for (const p of productos) {
        const llave = p.categoria || 'Sin categoría';
        const g = grupos.get(llave) || { productos: 0, piezas: 0, costo: 0, venta: 0 };
        g.productos++; g.piezas += p.stockTotal; g.costo += p.valorCosto; g.venta += p.stock * p.precioVenta;
        grupos.set(llave, g);
    }
    const lista = [...grupos].sort((a, b) => b[1].costo - a[1].costo);
    return {
        titulo: 'Valor del inventario por categoría',
        nota: 'El valor a costo incluye todas las piezas; el valor a la venta, solo las que hoy se pueden vender.',
        tarjetas: [
            { etiqueta: 'Valor a costo', valor: dinero(suma(lista, x => x[1].costo)) },
            { etiqueta: 'Valor a la venta', valor: dinero(suma(lista, x => x[1].venta)), clase: 'is-success' },
            { etiqueta: 'Piezas', valor: suma(lista, x => x[1].piezas) }
        ],
        columnas: ['Categoría', 'Productos', 'Piezas', 'Valor a costo', 'Valor a la venta'],
        filas: lista.map(([nombre, g]) => [nombre, g.productos, g.piezas, dinero(g.costo), dinero(g.venta)])
    };
}

export function reportePerdidas({ bajas, grupos, periodo }) {
    const caducadas = bajas.filter(b => b.motivo === 'caducado');
    return {
        titulo: `Pérdidas por caducidad y mermas: ${periodo}`,
        tarjetas: [
            { etiqueta: 'Perdido por caducidad', valor: dinero(suma(caducadas, b => b.costoPerdido)), clase: 'is-danger' },
            { etiqueta: 'Otras mermas', valor: dinero(suma(bajas, b => b.costoPerdido) - suma(caducadas, b => b.costoPerdido)), clase: 'is-warning' },
            { etiqueta: 'Caducado sin dar de baja', valor: dinero(suma(grupos.caducados, x => x.lote.disponible * x.lote.costo)) }
        ],
        columnas: ['Fecha', 'Producto', 'Lote', 'Caducidad', 'Piezas', 'Costo perdido', 'Motivo', 'Usuario'],
        filas: bajas.map(b => [fechaHora(b.fecha), b.nombre, b.numero || 's/n', formatearCaducidad(b.caducidad), b.cantidad,
            dinero(b.costoPerdido), [MOTIVOS_BAJA[b.motivo]?.split(' (')[0], b.nota].filter(Boolean).join(': '), b.usuario?.nombre || ''])
    };
}

export function reporteMovimientos({ movimientos, ventas, periodo }) {
    const lineas = [];
    for (const m of movimientos) {
        for (const l of m.lineas) {
            lineas.push([m.fecha, TIPOS_MOVIMIENTO[m.tipo]?.etiqueta || m.tipo, l.nombre, describirParte({ ...l, cantidad: '' }).replace(/ ×$/, ''),
                l.cantidad, [m.motivo && (MOTIVOS_BAJA[m.motivo]?.split(' (')[0] || m.motivo), m.nota, m.proveedorNombre].filter(Boolean).join(' · '), m.usuario?.nombre || '']);
        }
    }
    for (const v of ventas) {
        const dev = esDevolucion(v), regresa = !dev || v.reingresa !== false;
        for (const i of v.items || []) for (const l of i.lotes || []) {
            lineas.push([v.fecha, dev ? 'Devolución' : 'Venta', i.producto?.nombre || '', describirParte({ ...l, cantidad: '' }).replace(/ ×$/, ''),
                regresa ? (dev ? l.cantidad : -l.cantidad) : 0,
                [`Ticket ${v.numeroTicket ?? v.ticketProvisional ?? ''}`, v.motivo, !regresa && 'no regresó al inventario'].filter(Boolean).join(' · '), v.usuario?.nombre || '']);
        }
    }
    lineas.sort((a, b) => String(b[0]).localeCompare(String(a[0])));
    return {
        titulo: `Movimientos de inventario: ${periodo}`,
        tarjetas: [
            { etiqueta: 'Piezas que entraron', valor: suma(lineas.filter(l => l[4] > 0), l => l[4]), clase: 'is-success' },
            { etiqueta: 'Piezas que salieron', valor: -suma(lineas.filter(l => l[4] < 0), l => l[4]) },
            { etiqueta: 'Movimientos', valor: lineas.length }
        ],
        columnas: ['Fecha', 'Movimiento', 'Producto', 'Lote', 'Cantidad', 'Detalle', 'Usuario'],
        filas: lineas.map(([fecha, ...resto]) => [fechaHora(fecha), ...resto])
    };
}

export function reporteAntibioticos({ productos, movimientos, ventas, periodo }) {
    const filas = registroAntibioticos({ productos, movimientos, ventas });
    return {
        titulo: `Registro de antibióticos: ${periodo}`,
        nota: 'Apoyo para el registro de control. Las recetas retenidas se conservan 365 días; confirma el formato con tu responsable sanitario.',
        tarjetas: [
            { etiqueta: 'Piezas vendidas', valor: suma(filas.filter(f => f.operacion === 'Venta'), f => f.cantidad) },
            { etiqueta: 'Piezas adquiridas', valor: suma(filas.filter(f => f.operacion === 'Adquisición'), f => f.cantidad) },
            { etiqueta: 'Recetas retenidas', valor: new Set(filas.map(f => f.folio).filter(Boolean)).size }
        ],
        columnas: ['Fecha', 'Operación', 'Denominación distintiva', 'Denominación genérica', 'Presentación', 'Cantidad', 'Lote', 'Caducidad',
            'Folio de receta', 'Médico', 'Cédula', 'Domicilio'],
        filas: filas.map(f => [fechaHora(f.fecha), f.operacion, f.nombre, f.generico, f.presentacion, f.cantidad, f.lote || 's/n',
            formatearCaducidad(f.caducidad), f.folio, f.medico, f.cedula, f.domicilio])
    };
}
