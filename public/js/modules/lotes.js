// lotes.js - Reglas de lotes, caducidad y FEFO (primero en caducar, primero en salir).
//
// Funciones puras (sin Firestore ni pantalla): reciben los datos y devuelven el
// resultado. Las usan la venta, el inventario, las alertas y los reportes, para
// que todos decidan igual qué lote está vigente.
//
// Un lote:
//   { id, productoId, numero, caducidad, recibido, disponible, apartado, costo, ... }
//   caducidad: 'YYYY-MM-DD', último día en que puede venderse; '' = el producto no caduca.
//   apartado:  true = retirado de la venta (dañado, en revisión, alerta sanitaria…).

const MS_DIA = 24 * 60 * 60 * 1000;
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Horas de la Ciudad de México respecto a UTC (sin horario de verano desde 2022) */
const DESFASE_MEXICO_H = 6;

/** Días antes de caducar en que un lote ya no se vende SIN internet (ver README, límites) */
export const MARGEN_SIN_CONEXION_DIAS = 3;

/** Avisos de caducidad, en días. El administrador los cambia en Configuración. */
export const ALERTAS_CADUCIDAD = Object.freeze({ critico: 30, proximo: 90 });

/**
 * Hoy en la Ciudad de México, 'YYYY-MM-DD'. No usa la zona horaria del equipo:
 * firestore.rules calcula el mismo día con la hora del servidor.
 */
export function hoyMexico(ahora = new Date()) {
    return new Date(ahora.getTime() - DESFASE_MEXICO_H * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const ultimoDiaDelMes = (anio, mes) => new Date(Date.UTC(anio, mes, 0)).getUTCDate();
const dos = n => String(n).padStart(2, '0');

/**
 * Lee una caducidad como viene en la caja y la convierte a 'YYYY-MM-DD'.
 * Con mes y año, el producto sirve hasta el último día de ese mes.
 * Acepta 2027-03, 2027-03-15, 03/2027, 03/27, 15/03/2027. Devuelve null si no es válida.
 */
export function leerCaducidad(texto) {
    const t = String(texto ?? '').trim().replace(/[.\s]+/g, '/');
    let anio, mes, dia = null, m;
    if ((m = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(t))) [anio, mes, dia] = [+m[1], +m[2], m[3] ? +m[3] : null];
    else if ((m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/.exec(t))) [dia, mes, anio] = [+m[1], +m[2], +m[3]];
    else if ((m = /^(\d{1,2})[/-](\d{4}|\d{2})$/.exec(t))) [mes, anio] = [+m[1], +m[2]];
    else return null;
    if (anio < 100) anio += 2000;
    if (anio < 2000 || anio > 2099 || mes < 1 || mes > 12) return null;
    const ultimo = ultimoDiaDelMes(anio, mes);
    if (dia === null) dia = ultimo;
    if (dia < 1 || dia > ultimo) return null;
    return `${anio}-${dos(mes)}-${dos(dia)}`;
}

/** Días que faltan para la caducidad (0 = vence hoy, negativo = ya venció, null = no caduca) */
export function diasParaCaducar(caducidad, hoy) {
    if (!caducidad) return null;
    const m = ISO.exec(caducidad), h = ISO.exec(hoy);
    if (!m || !h) return null;
    return Math.round((Date.UTC(+m[1], m[2] - 1, +m[3]) - Date.UTC(+h[1], h[2] - 1, +h[3])) / MS_DIA);
}

/** El último día impreso todavía se puede vender; al siguiente ya no */
export const estaCaducado = (lote, hoy) => Boolean(lote?.caducidad) && lote.caducidad < hoy;

/** ¿De este lote se puede vender hoy? */
export const esVendible = (lote, hoy) =>
    Number(lote?.disponible) > 0 && lote.apartado !== true && !estaCaducado(lote, hoy);

/**
 * Situación de un lote para alertas y colores:
 * 'agotado' | 'caducado' | 'apartado' | 'critico' | 'proximo' | 'vigente'
 */
export function situacionLote(lote, hoy, alertas = ALERTAS_CADUCIDAD) {
    if (!(Number(lote.disponible) > 0)) return 'agotado';
    if (estaCaducado(lote, hoy)) return 'caducado';
    if (lote.apartado === true) return 'apartado';
    const dias = diasParaCaducar(lote.caducidad, hoy);
    if (dias !== null && dias <= alertas.critico) return 'critico';
    if (dias !== null && dias <= alertas.proximo) return 'proximo';
    return 'vigente';
}

/** Orden FEFO: caduca antes, sale antes. Sin caducidad al final; a igual fecha, el más antiguo. */
export function compararFEFO(a, b) {
    return (a.caducidad || '9999').localeCompare(b.caducidad || '9999')
        || String(a.ingreso || '').localeCompare(String(b.ingreso || ''))
        || String(a.id || '').localeCompare(String(b.id || ''));
}

/** Lotes que se pueden vender hoy, en orden FEFO */
export function lotesVendibles(lotes, hoy) {
    return lotes.filter(l => esVendible(l, hoy)).sort(compararFEFO);
}

/**
 * Reparte una cantidad entre los lotes vigentes, empezando por el que caduca
 * antes y siguiendo con el próximo cuando se termina.
 * @returns {{ partes: Array<{lote, cantidad}>, faltante: number }}
 */
export function asignarFEFO(lotes, cantidad, hoy) {
    const partes = [];
    let faltante = cantidad;
    for (const lote of lotesVendibles(lotes, hoy)) {
        if (faltante <= 0) break;
        const toma = Math.min(faltante, Number(lote.disponible));
        partes.push({ lote, cantidad: toma });
        faltante -= toma;
    }
    return { partes, faltante: Math.max(0, faltante) };
}

/** Existencias de un producto desglosadas. `vendible` es lo único que puede cobrarse. */
export function resumirLotes(lotes, hoy) {
    const r = { vendible: 0, caducado: 0, apartado: 0, total: 0, proximaCaducidad: '', valorCosto: 0 };
    for (const l of lotes) {
        const n = Number(l.disponible) || 0;
        if (!(n > 0)) continue;
        r.total += n;
        r.valorCosto += n * (Number(l.costo) || 0);
        if (estaCaducado(l, hoy)) r.caducado += n;
        else if (l.apartado === true) r.apartado += n;
        else {
            r.vendible += n;
            if (l.caducidad && (!r.proximaCaducidad || l.caducidad < r.proximaCaducidad)) r.proximaCaducidad = l.caducidad;
        }
    }
    r.valorCosto = Math.round((r.valorCosto + Number.EPSILON) * 100) / 100;
    return r;
}

/** Costo por unidad de lo que salió de varios lotes */
export function costoPonderado(partes) {
    const unidades = partes.reduce((s, p) => s + p.cantidad, 0);
    if (!(unidades > 0)) return 0;
    const importe = partes.reduce((s, p) => s + p.cantidad * (Number(p.lote?.costo ?? p.costo) || 0), 0);
    return Math.round((importe / unidades + Number.EPSILON) * 10000) / 10000;
}

/** Número de lote como se compara: sin espacios de más y en mayúsculas */
export const normalizarNumeroLote = v => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();

/**
 * Id fijo del lote. Dos equipos que reciben a la vez el mismo lote escriben en el
 * mismo documento y sus piezas se suman. Un costo distinto es otro documento,
 * para que la utilidad y las pérdidas se calculen con lo que de verdad costó.
 */
export function idDeLote({ productoId, numero, caducidad, costo }) {
    const centavos = Math.round((Number(costo) || 0) * 100);
    return `${productoId}_${encodeURIComponent(normalizarNumeroLote(numero)) || 'SL'}_${caducidad || 'SC'}_${centavos}`;
}

/** '2027-03-31' → '31/03/2027'; '' → 'No caduca' */
export function formatearCaducidad(caducidad) {
    const m = ISO.exec(caducidad || '');
    return m ? `${m[3]}/${m[2]}/${m[1]}` : 'No caduca';
}

/** Texto corto de los días que faltan: 'vence hoy', 'vence en 12 días', 'venció hace 3 días' */
export function textoVencimiento(caducidad, hoy) {
    const d = diasParaCaducar(caducidad, hoy);
    if (d === null) return 'no caduca';
    if (d === 0) return 'vence hoy';
    const plural = Math.abs(d) === 1 ? 'día' : 'días';
    return d > 0 ? `vence en ${d} ${plural}` : `venció hace ${-d} ${plural}`;
}

/** 'Lote A123 (31/03/2027) ×2' para tickets, carrito y trazabilidad */
export const describirParte = p =>
    `Lote ${p.numero || 's/n'}${p.caducidad ? ` (${formatearCaducidad(p.caducidad)})` : ''} ×${p.cantidad}`;
