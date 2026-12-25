// recetas.js - Medicamentos que exigen receta: qué se confirma al vender y el
// registro de control de antibióticos. Funciones puras.
//
// La aplicación NO valida recetas ni sustituye los controles sanitarios de la
// farmacia: solo recuerda la revisión y guarda el dato mínimo que pide la norma.
// Nunca se guardan datos del paciente ni el diagnóstico. Fuentes en README.md.

import { errorNegocio, aCSV, esDevolucion } from './util.js';
import { exigirLargo } from './limites.js';

/** Condiciones cuya receta se retiene o deja constancia del médico */
const CON_REGISTRO = ['antibiotico', 'controlado'];

const limpiar = v => String(v ?? '').trim().replace(/\s+/g, ' ');

/** Productos de la venta que necesitan receta, y si alguno exige registro */
export function recetasDeVenta(items) {
    const conReceta = items.filter(i => (i.producto.condicion || 'libre') !== 'libre');
    return { conReceta, exigeRegistro: conReceta.some(i => CON_REGISTRO.includes(i.producto.condicion)) };
}

/**
 * Comprueba lo que confirmó quien atiende.
 * @param {object[]} items  renglones de la venta
 * @param {{revisada?: boolean, retenida?: boolean, folio?: string,
 *          medico?: {nombre, cedula, domicilio}}} [receta]
 *   retenida true  → la receta se queda en la farmacia con su folio consecutivo
 *   retenida false → se devuelve (surtido parcial) y se anotan los datos del médico
 * @returns {{ok: true, datos: object|null} | {ok: false, message: string}}
 */
export function validarReceta(items, receta) {
    const { conReceta, exigeRegistro } = recetasDeVenta(items);
    if (conReceta.length === 0) return { ok: true, datos: null };
    if (receta?.revisada !== true) {
        return { ok: false, message: `Confirma que revisaste la receta de: ${conReceta.map(i => i.producto.nombre).join(', ')}` };
    }
    if (!exigeRegistro) return { ok: true, datos: { revisada: true } };
    try {
        if (receta.retenida === true) {
            const folio = limpiar(receta.folio);
            if (!folio) throw errorNegocio('Escribe el folio con el que se archiva la receta');
            exigirLargo(folio, 20, 'El folio de la receta');
            return { ok: true, datos: { revisada: true, retenida: true, folio, ...(/^\d{1,9}$/.test(folio) && { folioNumero: Number(folio) }) } };
        }
        const medico = { nombre: limpiar(receta.medico?.nombre), cedula: limpiar(receta.medico?.cedula), domicilio: limpiar(receta.medico?.domicilio) };
        if (!medico.nombre || !medico.cedula || !medico.domicilio) {
            throw errorNegocio('Si la receta se devuelve, anota nombre, cédula profesional y domicilio de quien la firma');
        }
        exigirLargo(medico.nombre, 80, 'El nombre'); exigirLargo(medico.cedula, 20, 'La cédula'); exigirLargo(medico.domicilio, 150, 'El domicilio');
        return { ok: true, datos: { revisada: true, retenida: false, medico } };
    } catch (error) {
        return { ok: false, message: error.message };
    }
}

/** Siguiente folio de receta retenida: uno más que el mayor usado en las ventas conocidas */
export function siguienteFolio(ventas) {
    const mayor = ventas.reduce((m, v) => Math.max(m, /^\d+$/.test(v.receta?.folio || '') ? Number(v.receta.folio) : 0), 0);
    return String(mayor + 1);
}

/**
 * Registro de control de antibióticos: adquisiciones, ventas, devoluciones y
 * desechos, en orden de fecha.
 * @param {{productos: object[], movimientos: object[], ventas: object[], enPeriodo: (fechaISO) => boolean}} datos
 */
export function registroAntibioticos({ productos, movimientos, ventas, enPeriodo = () => true }) {
    const catalogo = new Map(productos.filter(p => p.condicion === 'antibiotico').map(p => [p.id, p]));
    const filas = [];
    const agregar = (fecha, operacion, p, cantidad, lote, caducidad, receta) => filas.push({
        fecha, operacion, nombre: p.nombre, generico: p.generico || '',
        presentacion: [p.concentracion, p.presentacion].filter(Boolean).join(' · '), cantidad, lote, caducidad,
        folio: receta?.folio || '', medico: receta?.medico?.nombre || '', cedula: receta?.medico?.cedula || '', domicilio: receta?.medico?.domicilio || ''
    });
    for (const m of movimientos.filter(x => ['entrada', 'baja'].includes(x.tipo) && enPeriodo(x.fecha))) {
        for (const l of m.lineas) {
            const p = catalogo.get(l.productoId);
            if (p) agregar(m.fecha, m.tipo === 'entrada' ? 'Adquisición' : 'Desecho o baja', p, Math.abs(l.cantidad), l.numero, l.caducidad);
        }
    }
    for (const v of ventas.filter(x => enPeriodo(x.fecha))) {
        for (const i of v.items || []) {
            // Lo que era antibiótico al venderse cuenta, aunque hoy el catálogo diga otra cosa
            if (i.producto?.condicion !== 'antibiotico') continue;
            const p = { ...i.producto, ...(catalogo.get(i.producto.id) || {}) };
            for (const l of i.lotes || []) agregar(v.fecha, esDevolucion(v) ? 'Devolución' : 'Venta', p, l.cantidad, l.numero, l.caducidad, v.receta);
        }
    }
    return filas.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
}

export function antibioticosCSV(filas) {
    return aCSV(['Fecha', 'Operación', 'Denominación distintiva', 'Denominación genérica', 'Presentación', 'Cantidad', 'Lote', 'Caducidad',
        'Folio de receta retenida', 'Médico', 'Cédula profesional', 'Domicilio'],
    filas.map(f => [String(f.fecha).slice(0, 10), f.operacion, f.nombre, f.generico, f.presentacion, f.cantidad, f.lote, f.caducidad,
        f.folio, f.medico, f.cedula, f.domicilio]));
}
