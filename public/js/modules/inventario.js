// inventario.js - Existencias por lote y movimientos de inventario con Firestore.
//
// Las existencias viven SOLO en los lotes (users/{uid}/lotes). El producto no
// guarda un total: se calcula sumando sus lotes, así nunca se contradicen.
//
// Todo cambio de un lote va acompañado, en la misma transacción, del registro
// que lo explica: una venta o devolución (ventas) o un movimiento
// (movimientosInventario). firestore.rules rechaza un lote modificado sin su
// registro, y ninguno de los dos registros puede editarse ni borrarse después.

import { StorageManager, STORAGE_KEYS } from './storage.js';
import { Reloj } from './reloj.js';
import {
    leerNumero, redondearMoneda, errorNegocio, resultadoError, sinDuplicar,
    exigirAutorizacion, perfilActual, mismoDia, esDevolucion
} from './util.js';
import { LIMITES, exigirLargo, exigirTope } from './limites.js';
import {
    hoyMexico, leerCaducidad, idDeLote, normalizarNumeroLote, asignarFEFO, lotesVendibles, resumirLotes,
    estaCaducado, compararFEFO, formatearCaducidad, situacionLote, diasParaCaducar,
    MARGEN_SIN_CONEXION_DIAS, ALERTAS_CADUCIDAD
} from './lotes.js';

/** Motivos de una baja de inventario (mermas) */
export const MOTIVOS_BAJA = {
    caducado: 'Caducado',
    danado:   'Dañado',
    consumo:  'Consumo propio',
    otro:     'Otro (explica en la nota)'
};

export const TIPOS_MOVIMIENTO = {
    entrada:    { etiqueta: 'Entrada',             icono: '📥' },
    baja:       { etiqueta: 'Baja',                icono: '🗑️' },
    ajuste:     { etiqueta: 'Ajuste por conteo',   icono: '⚖️' },
    correccion: { etiqueta: 'Corrección de lote',  icono: '✏️' },
    apartar:    { etiqueta: 'Retirado de la venta', icono: '⛔' },
    liberar:    { etiqueta: 'Regresó a la venta',  icono: '✅' },
    venta:      { etiqueta: 'Venta',               icono: '💰' },
    devolucion: { etiqueta: 'Devolución',          icono: '↩️' }
};

/** Lotes distintos que caben en una sola operación (tope de las reglas de Firestore) */
export const MAXIMO_LOTES_POR_OPERACION = 60;

const limpiar = v => String(v ?? '').trim().replace(/\s+/g, ' ');

export class InventarioManager {
    constructor() {
        this.lotes       = [];
        this.movimientos = [];
        this._porProducto = new Map();
        this._auditoria  = null;
        this._productos  = null;
        this._enCurso    = new Set();
        this.unsubscribe = null;
    }

    setAuditoriaManager(mgr) { this._auditoria = mgr; }
    setProductosManager(mgr) { this._productos = mgr; }

    // ─── LECTURA ──────────────────────────────────────────────────────────

    /** Lotes y movimientos en vivo; la promesa se cumple con la primera carga */
    iniciarEscucha(callback) {
        const lotes = StorageManager.escuchar(STORAGE_KEYS.LOTES, (lista) => {
            this._recibirLotes(lista);
            callback?.();
        }, { incremental: STORAGE_KEYS.LOTES });
        const movimientos = StorageManager.escuchar(STORAGE_KEYS.MOVIMIENTOS, (lista) => {
            this.movimientos = lista;
            callback?.();
        }, { incremental: STORAGE_KEYS.MOVIMIENTOS });
        this.unsubscribe = () => { lotes.detener(); movimientos.detener(); };
        return Promise.all([lotes.primera, movimientos.primera]);
    }

    detenerEscucha() { this.unsubscribe?.(); this.unsubscribe = null; }

    _recibirLotes(lista) {
        this.lotes = lista;
        this._porProducto = new Map();
        for (const l of lista) {
            if (!this._porProducto.has(l.productoId)) this._porProducto.set(l.productoId, []);
            this._porProducto.get(l.productoId).push(l);
        }
        for (const propios of this._porProducto.values()) propios.sort(compararFEFO);
    }

    /** Hoy en la Ciudad de México, con el reloj corregido por el servidor */
    hoy() { return hoyMexico(Reloj.ahora()); }

    /** Días de aviso que eligió el administrador */
    alertas() { return window.configuracionManager?.alertasCaducidad?.() || ALERTAS_CADUCIDAD; }

    obtenerLote(id)          { return this.lotes.find(l => l.id === id); }
    lotesDe(productoId)      { return this._porProducto.get(productoId) || []; }
    lotesConExistencias(id)  { return this.lotesDe(id).filter(l => Number(l.disponible) > 0); }
    resumenDe(productoId)    { return resumirLotes(this.lotesDe(productoId), this.hoy()); }

    /**
     * Lotes con existencias que necesitan atención, lo más urgente primero.
     * @returns {{ caducados, criticos, proximos, apartados, vigentes: object[] }}
     */
    clasificarLotes() {
        const hoy = this.hoy(), alertas = this.alertas();
        const grupos = { caducados: [], criticos: [], proximos: [], apartados: [], vigentes: [] };
        const destino = { caducado: 'caducados', critico: 'criticos', proximo: 'proximos', apartado: 'apartados', vigente: 'vigentes' };
        for (const lote of this.lotes) {
            const grupo = destino[situacionLote(lote, hoy, alertas)];
            const producto = grupo && this._productos?.obtenerPorId(lote.productoId);
            if (!producto) continue;
            grupos[grupo].push({ lote, producto, dias: diasParaCaducar(lote.caducidad, hoy) });
        }
        for (const lista of Object.values(grupos)) lista.sort((a, b) => compararFEFO(a.lote, b.lote));
        return grupos;
    }

    // ─── VENTA: QUÉ LOTES SALEN (FEFO) ────────────────────────────────────

    /** Reparto previsto con lo que este equipo conoce, para mostrarlo en el carrito */
    planFEFO(productoId, cantidad) {
        return asignarFEFO(this.lotesDe(productoId), cantidad, this.hoy());
    }

    /**
     * Sin internet no se tocan lotes a punto de vencer: la venta podría llegar
     * al servidor cuando el lote ya caducó.
     */
    planSinConexion(productoId, cantidad) {
        const hoy = this.hoy();
        const seguros = this.lotesDe(productoId).filter(l => {
            const dias = diasParaCaducar(l.caducidad, hoy);
            return dias === null || dias >= MARGEN_SIN_CONEXION_DIAS;
        });
        return asignarFEFO(seguros, cantidad, hoy);
    }

    /**
     * Dentro de una transacción: lee los lotes vigentes del producto en orden
     * FEFO y reparte la cantidad con las existencias REALES del servidor. Si
     * otro equipo vende el mismo lote a la vez, Firestore repite la transacción.
     */
    async asignarEnTransaccion(tx, productoId, cantidad) {
        const hoy = this.hoy();
        const candidatos = lotesVendibles(this.lotesDe(productoId), hoy);
        const leidos = [];
        let encontrado = 0;
        for (const { id } of candidatos) {
            if (encontrado >= cantidad) break;
            const snap = await tx.get(StorageManager.getDocRef(STORAGE_KEYS.LOTES, id));
            if (!snap.exists) continue;
            const lote = { ...snap.data(), id };
            leidos.push(lote);
            if (!estaCaducado(lote, hoy) && lote.apartado !== true) encontrado += Number(lote.disponible) || 0;
        }
        return asignarFEFO(leidos, cantidad, hoy);
    }

    /** Lote tal como queda dentro de la venta o del movimiento */
    static copiaDeParte({ lote, cantidad }) {
        return {
            loteId: lote.id, numero: lote.numero || '', caducidad: lote.caducidad || '',
            cantidad, costo: Number(lote.costo) || 0
        };
    }

    // ─── ENTRADAS ─────────────────────────────────────────────────────────

    /**
     * Valida lo que se recibe de un producto y calcula su lote.
     * @param {object} producto  con id, nombre, precioCompra, sinCaducidad
     * @param {{cantidad, numero, caducidad, costo?}} datos
     */
    validarEntrada(producto, { cantidad, numero, caducidad, costo }) {
        const nombre = `"${producto.nombre}"`;
        const n = leerNumero(cantidad);
        if (!Number.isInteger(n) || n <= 0) throw errorNegocio(`La cantidad de ${nombre} debe ser un número entero mayor a 0`);
        exigirTope(n, LIMITES.cantidad, `La cantidad de ${nombre}`);

        const lote = normalizarNumeroLote(numero);
        exigirLargo(lote, LIMITES.numeroLote, `El lote de ${nombre}`);
        let vence = '';
        if (producto.sinCaducidad === true) {
            if (String(caducidad ?? '').trim()) vence = leerCaducidad(caducidad);
        } else {
            if (!lote) throw errorNegocio(`Escribe el número de lote de ${nombre}`);
            if (!String(caducidad ?? '').trim()) throw errorNegocio(`Escribe la fecha de caducidad de ${nombre}`);
            vence = leerCaducidad(caducidad);
        }
        if (vence === null) throw errorNegocio(`La caducidad de ${nombre} no es una fecha válida`);
        if (vence && vence < this.hoy()) {
            throw errorNegocio(`El lote ${lote} de ${nombre} ya caducó (${formatearCaducidad(vence)}). No lo recibas ni lo registres como existencia.`);
        }

        const sinCosto = costo === undefined || costo === null || String(costo).trim() === '';
        const importe = sinCosto ? Number(producto.precioCompra) || 0 : leerNumero(costo);
        if (!(importe >= 0)) throw errorNegocio(`El costo de ${nombre} debe ser un número mayor o igual a 0`);
        exigirTope(importe, LIMITES.precio, `El costo de ${nombre}`);

        const distinto = lote && this.lotesDe(producto.id).find(l => l.numero === lote && (l.caducidad || '') !== vence);
        if (distinto) {
            throw errorNegocio(`El lote ${lote} de ${nombre} ya está registrado con caducidad ${formatearCaducidad(distinto.caducidad)}. ` +
                'Revisa la fecha en la caja; si la registrada está mal, corrígela en Caducidades.');
        }
        return {
            productoId: producto.id, clave: producto.clave ?? null, nombre: producto.nombre,
            cantidad: n, numero: lote, caducidad: vence, costo: redondearMoneda(importe)
        };
    }

    /** Junta los renglones que caen en el mismo lote */
    _agruparEntradas(lineas) {
        const porLote = new Map();
        for (const l of lineas) {
            const loteId = idDeLote(l);
            const previo = porLote.get(loteId);
            if (previo) previo.cantidad += l.cantidad;
            else porLote.set(loteId, { ...l, loteId });
        }
        if (porLote.size > MAXIMO_LOTES_POR_OPERACION) {
            throw errorNegocio(`Registra hasta ${MAXIMO_LOTES_POR_OPERACION} lotes por entrada; divide el resto en otra.`);
        }
        return [...porLote.values()];
    }

    /**
     * Entrada dentro de una transacción ajena (alta de producto, llegada de
     * mercancía, pedido recibido). Primero lee; devuelve la función que escribe,
     * porque Firestore exige todas las lecturas antes de la primera escritura.
     * @param {object[]} lineas  resultado de validarEntrada
     * @param {{motivo?, proveedorId?, proveedorNombre?, pedidoId?}} datos
     */
    async prepararEntrada(tx, lineas, datos = {}) {
        const entradas = this._agruparEntradas(lineas);
        const lecturas = [];
        for (const e of entradas) {
            let ref, snap;
            for (let intento = 1; ; intento++) {
                const id = intento === 1 ? e.loteId : `${idDeLote(e)}_${intento}`;
                ref  = StorageManager.getDocRef(STORAGE_KEYS.LOTES, id);
                snap = await tx.get(ref);
                e.loteId = id;
                // Un lote corregido conserva su id: si ya describe otro lote, se usa el siguiente
                if (!snap.exists || (snap.data().numero === e.numero && (snap.data().caducidad || '') === e.caducidad)) break;
            }
            if (snap.exists && snap.data().apartado === true) {
                throw errorNegocio(`El lote ${e.numero} de "${e.nombre}" está retirado de la venta. Revísalo en Caducidades antes de recibir más.`);
            }
            lecturas.push({ e, ref, antes: snap.exists ? snap.data() : null });
        }
        return () => this._escribirMovimiento(tx, {
            tipo: 'entrada', ...datos,
            lineas: lecturas.map(({ e, antes }) => ({
                ...e, existenciaAntes: Number(antes?.disponible) || 0,
                existenciaDespues: (Number(antes?.disponible) || 0) + e.cantidad
            }))
        }, (operacion) => {
            for (const { e, ref, antes } of lecturas) {
                if (antes) {
                    tx.update(ref, {
                        recibido:   (Number(antes.recibido) || 0) + e.cantidad,
                        disponible: (Number(antes.disponible) || 0) + e.cantidad,
                        operacion, updatedAt: StorageManager.marcaServidor()
                    });
                } else {
                    tx.set(ref, {
                        productoId: e.productoId, numero: e.numero, caducidad: e.caducidad, costo: e.costo,
                        recibido: e.cantidad, disponible: e.cantidad, apartado: false,
                        ingreso: Reloj.ahora().toISOString(),
                        proveedorId: datos.proveedorId ?? null, proveedorNombre: datos.proveedorNombre ?? null,
                        operacion, createdAt: StorageManager.marcaServidor(), updatedAt: StorageManager.marcaServidor()
                    });
                }
            }
        });
    }

    /** Escribe el movimiento y, con su referencia, los lotes que toca */
    _escribirMovimiento(tx, { tipo, lineas, motivo = '', nota = '', proveedorId = null, proveedorNombre = null, pedidoId = null }, escribirLotes) {
        const ref = StorageManager.getDocRef(STORAGE_KEYS.MOVIMIENTOS);
        const documento = {
            tipo,
            fecha: Reloj.ahora().toISOString(),
            dia: this.hoy(),
            usuario: perfilActual(),
            ...(motivo && { motivo }), ...(nota && { nota }),
            ...(proveedorId && { proveedorId }), ...(proveedorNombre && { proveedorNombre }),
            ...(pedidoId && { pedidoId }),
            productoIds: [...new Set(lineas.map(l => l.productoId))],
            lineas,
            lotes: Object.fromEntries(lineas.map(l => [l.loteId, l.cantidad])),
            importe: redondearMoneda(lineas.reduce((s, l) => s + Math.abs(l.cantidad) * (Number(l.costo) || 0), 0))
        };
        escribirLotes({ tipo: STORAGE_KEYS.MOVIMIENTOS, id: ref.id });
        tx.set(ref, { ...documento, createdAt: StorageManager.marcaServidor(), updatedAt: StorageManager.marcaServidor() });
        return { ...documento, id: ref.id };
    }

    // ─── BAJAS, AJUSTES Y CORRECCIONES DE UN LOTE ─────────────────────────

    /** Lee un lote y su producto dentro de la transacción */
    async _leerLote(tx, loteId) {
        const ref  = StorageManager.getDocRef(STORAGE_KEYS.LOTES, loteId);
        const snap = await tx.get(ref);
        if (!snap.exists) throw errorNegocio('Ese lote ya no existe');
        const lote = { ...snap.data(), id: loteId };
        const producto = this._productos?.obtenerPorId(lote.productoId);
        return { ref, lote, clave: producto?.clave ?? null, nombre: producto?.nombre ?? 'Producto eliminado' };
    }

    _linea({ lote, clave, nombre }, cantidad) {
        const antes = Number(lote.disponible) || 0;
        return {
            productoId: lote.productoId, clave, nombre, loteId: lote.id, numero: lote.numero, caducidad: lote.caducidad,
            cantidad, costo: Number(lote.costo) || 0, existenciaAntes: antes, existenciaDespues: antes + cantidad
        };
    }

    _exigirNota(nota, etiqueta = 'El motivo') {
        const detalle = limpiar(nota);
        exigirLargo(detalle, LIMITES.motivo, etiqueta);
        return detalle;
    }

    _exigirRed() {
        if (!StorageManager.hayRed()) throw errorNegocio('Para cambiar el inventario necesitas conexión a internet. Inténtalo cuando vuelva la red.');
    }

    /**
     * Da de baja piezas de uno o varios lotes (dañadas, caducadas, consumo…).
     * @param {Array<{loteId: string, cantidad: number|string}>} partes
     * @param {{motivo: keyof typeof MOTIVOS_BAJA, nota?: string}} datos
     */
    async registrarBaja(partes, { motivo, nota = '' } = {}) {
        return sinDuplicar(this._enCurso, 'baja', async () => {
            try {
                this._exigirRed();
                if (!Object.hasOwn(MOTIVOS_BAJA, motivo ?? '')) throw errorNegocio('Elige el motivo de la baja');
                const detalle = this._exigirNota(nota, 'La nota');
                if (motivo === 'otro' && !detalle) throw errorNegocio('Explica el motivo en la nota');
                if (!Array.isArray(partes) || partes.length === 0) throw errorNegocio('Elige el lote que vas a dar de baja');
                if (partes.length > MAXIMO_LOTES_POR_OPERACION) throw errorNegocio(`Da de baja hasta ${MAXIMO_LOTES_POR_OPERACION} lotes a la vez`);
                const pedidas = partes.map(p => ({ loteId: p.loteId, cantidad: leerNumero(p.cantidad) }));
                if (pedidas.some(p => !Number.isInteger(p.cantidad) || p.cantidad <= 0)) {
                    throw errorNegocio('La cantidad debe ser un número entero mayor a 0');
                }

                const movimiento = await StorageManager.transaccionDeLotes(async tx => {
                    const leidos = [];
                    for (const p of pedidas) {
                        const dato = await this._leerLote(tx, p.loteId);
                        const hay = Number(dato.lote.disponible) || 0;
                        if (p.cantidad > hay) throw errorNegocio(`Del lote ${dato.lote.numero || 's/n'} de "${dato.nombre}" solo hay ${hay}`);
                        if (motivo === 'caducado' && !estaCaducado(dato.lote, this.hoy())) {
                            throw errorNegocio(`El lote ${dato.lote.numero} de "${dato.nombre}" todavía no caduca. Elige otro motivo.`);
                        }
                        leidos.push({ ...dato, cantidad: p.cantidad });
                    }
                    const lineas = leidos.map(d => this._linea(d, -d.cantidad));
                    const doc = this._escribirMovimiento(tx, { tipo: 'baja', motivo, nota: detalle, lineas }, operacion => {
                        leidos.forEach((d, i) => tx.update(d.ref, {
                            disponible: lineas[i].existenciaDespues, operacion, updatedAt: StorageManager.marcaServidor()
                        }));
                    });
                    this._auditoria?.registrarEn(tx, 'BAJA_INVENTARIO', {
                        producto: lineas.map(l => `${l.nombre} ×${-l.cantidad} (lote ${l.numero || 's/n'})`).join(', ').slice(0, 300),
                        motivo: MOTIVOS_BAJA[motivo], ...(detalle && { nota: detalle }),
                        costoPerdido: `$${doc.importe.toFixed(2)}`
                    }, doc.usuario);
                    return doc;
                });
                const piezas = movimiento.lineas.reduce((s, l) => s - l.cantidad, 0);
                return {
                    success: true, movimiento,
                    message: `Baja registrada: ${piezas} pieza(s), $${movimiento.importe.toFixed(2)} de costo`
                };
            } catch (error) {
                return resultadoError(error, 'No se pudo registrar la baja', 'INV-001');
            }
        });
    }

    /** Conteo físico: deja el lote con lo que de verdad hay y anota la diferencia */
    async ajustarLote(loteId, contado, motivo) {
        const denegado = await exigirAutorizacion('editarProductos', 'ajustar existencias');
        if (denegado) return denegado;
        return this._cambiarLote(loteId, 'ajuste', motivo, 'INV-002', (dato) => {
            const n = leerNumero(contado);
            if (!Number.isInteger(n) || n < 0) throw errorNegocio('Escribe cuántas piezas contaste (un número entero, 0 o más)');
            exigirTope(n, LIMITES.cantidad, 'La cantidad');
            const diferencia = n - (Number(dato.lote.disponible) || 0);
            if (diferencia === 0) throw errorNegocio('El conteo coincide con lo registrado: no hay nada que ajustar');
            return {
                cambios: { disponible: n }, linea: this._linea(dato, diferencia),
                auditoria: ['INVENTARIO_AJUSTE', { existencias: `${dato.lote.disponible} → ${n}` }]
            };
        });
    }

    /** Retira un lote de la venta (o lo regresa) sin cambiar sus existencias */
    async apartarLote(loteId, apartar, motivo) {
        if (!apartar) {
            const denegado = await exigirAutorizacion('editarProductos', 'regresar un lote a la venta');
            if (denegado) return denegado;
        }
        return this._cambiarLote(loteId, apartar ? 'apartar' : 'liberar', motivo, 'INV-003', (dato, detalle) => {
            if (dato.lote.apartado === apartar) throw errorNegocio(apartar ? 'El lote ya estaba retirado de la venta' : 'El lote ya estaba a la venta');
            return {
                cambios: { apartado: apartar, motivoApartado: apartar ? detalle : null }, linea: this._linea(dato, 0),
                auditoria: ['LOTE_APARTADO', { accion: apartar ? 'Retirado de la venta' : 'Regresó a la venta' }]
            };
        });
    }

    /**
     * Corrige el número o la caducidad mal capturados. Solo un administrador,
     * con motivo; el movimiento conserva lo que decía antes.
     */
    async corregirLote(loteId, { numero, caducidad }, motivo) {
        const usuarios = window.appInstance?.usuariosManager;
        if (usuarios?.asegurarAdministrador) {
            const auth = await usuarios.asegurarAdministrador('corregir un lote');
            if (!auth.ok) return { success: false, message: auth.message };
        }
        return this._cambiarLote(loteId, 'correccion', motivo, 'INV-004', (dato) => {
            const producto = this._productos?.obtenerPorId(dato.lote.productoId);
            const lote = normalizarNumeroLote(numero);
            exigirLargo(lote, LIMITES.numeroLote, 'El número de lote');
            const vacia = !String(caducidad ?? '').trim();
            const vence = vacia ? '' : leerCaducidad(caducidad);
            if (vence === null) throw errorNegocio('La caducidad no es una fecha válida');
            if (producto?.sinCaducidad !== true && (!lote || !vence)) throw errorNegocio('El lote y la caducidad son obligatorios');
            if (lote === dato.lote.numero && vence === (dato.lote.caducidad || '')) throw errorNegocio('No hay ningún cambio que guardar');
            const linea = this._linea(dato, 0);
            linea.antes   = { numero: dato.lote.numero, caducidad: dato.lote.caducidad };
            linea.despues = { numero: lote, caducidad: vence };
            const texto = l => `${l.numero || 's/n'} · ${formatearCaducidad(l.caducidad)}`;
            return {
                cambios: { numero: lote, caducidad: vence }, linea,
                auditoria: ['LOTE_CORREGIDO', { antes: texto(linea.antes), despues: texto(linea.despues) }]
            };
        });
    }

    /** Un lote, un cambio, su movimiento y su auditoría en la misma transacción */
    async _cambiarLote(loteId, tipo, motivo, codigo, calcular) {
        return sinDuplicar(this._enCurso, `lote:${loteId}`, async () => {
            try {
                this._exigirRed();
                const detalle = this._exigirNota(motivo);
                if (!detalle) throw errorNegocio('Escribe el motivo del cambio');
                const movimiento = await StorageManager.transaccionDeLotes(async tx => {
                    const dato = await this._leerLote(tx, loteId);
                    const { cambios, linea, auditoria: [tipoAuditoria, detalles] } = calcular(dato, detalle);
                    const doc = this._escribirMovimiento(tx, { tipo, nota: detalle, lineas: [linea] }, operacion =>
                        tx.update(dato.ref, { ...cambios, operacion, updatedAt: StorageManager.marcaServidor() }));
                    this._auditoria?.registrarEn(tx, tipoAuditoria, {
                        producto: dato.nombre, lote: dato.lote.numero || 's/n', ...detalles, motivo: detalle
                    }, doc.usuario);
                    return doc;
                });
                return { success: true, movimiento, message: 'Cambio guardado' };
            } catch (error) {
                return resultadoError(error, 'No se pudo guardar el cambio del lote', codigo);
            }
        });
    }

    // ─── CONSULTAS ────────────────────────────────────────────────────────

    /** Bajas como renglones sueltos (uno por lote), las más recientes primero */
    obtenerBajas(filtro = () => true) {
        return this.movimientos
            .filter(m => m.tipo === 'baja' && filtro(m))
            .flatMap(m => m.lineas.map(l => ({
                ...l, cantidad: -l.cantidad, fecha: m.fecha, motivo: m.motivo, nota: m.nota, usuario: m.usuario,
                costoPerdido: redondearMoneda(-l.cantidad * (Number(l.costo) || 0))
            })))
            .sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
    }

    obtenerBajasPorFecha(fecha = new Date()) { return this.obtenerBajas(m => mismoDia(m.fecha, fecha)); }

    /** Costo que se perdió en bajas de un día */
    costoMermasDelDia(fecha = new Date()) {
        return redondearMoneda(this.obtenerBajasPorFecha(fecha).reduce((s, b) => s + b.costoPerdido, 0));
    }

    /**
     * Compras registradas sin pedido (Llegó mercancía o alta con existencias),
     * con la misma forma que un pedido recibido, para el historial y los reportes.
     */
    comprasDirectas() {
        return this.movimientos.filter(m => m.tipo === 'entrada' && !m.pedidoId).map(m => ({
            id: m.id, esEntrada: true, completado: true, fechaCompletado: m.fecha, fechaCreacion: m.fecha,
            proveedorId: m.proveedorId ?? null, proveedorNombre: m.proveedorNombre || 'Sin proveedor',
            total: m.importe,
            items: m.lineas.map(l => ({
                productoId: l.productoId, productoClave: l.clave, productoNombre: l.nombre,
                cantidad: l.cantidad, precioCompra: l.costo, subtotal: redondearMoneda(l.cantidad * l.costo),
                lote: l.numero, caducidad: l.caducidad
            }))
        }));
    }

    /**
     * Historia completa de un producto: entradas, ventas, devoluciones, bajas,
     * ajustes y correcciones, con el saldo que quedó después de cada una.
     * @returns {Promise<{renglones: object[], existencia: number, diferencia: number}>}
     *   diferencia ≠ 0: los registros no explican la existencia actual
     */
    async obtenerTrazabilidad(productoId) {
        const consultar = async coleccion => (await StorageManager.getUserCollection(coleccion)
            .where('productoIds', 'array-contains', productoId).get()).docs.map(d => ({ ...d.data(), id: d.id }));
        const [movimientos, ventas] = await Promise.all([consultar(STORAGE_KEYS.MOVIMIENTOS), consultar(STORAGE_KEYS.VENTAS)]);

        const renglones = [];
        for (const m of movimientos) {
            for (const l of m.lineas.filter(x => x.productoId === productoId)) {
                renglones.push({
                    fecha: m.fecha, tipo: m.tipo, cantidad: l.cantidad, numero: l.numero, caducidad: l.caducidad,
                    usuario: m.usuario?.nombre || '', motivo: m.tipo === 'baja'
                        ? [MOTIVOS_BAJA[m.motivo]?.split(' (')[0], m.nota].filter(Boolean).join(': ')
                        : [m.nota || m.motivo, m.proveedorNombre].filter(Boolean).join(' · '),
                    antes: l.antes, despues: l.despues
                });
            }
        }
        for (const v of ventas) {
            const signo = esDevolucion(v) ? 1 : -1;
            for (const item of (v.items || []).filter(i => i.producto?.id === productoId)) {
                const ticket = v.numeroTicket ?? v.ticketProvisional;
                const comun = { fecha: v.fecha, tipo: signo > 0 ? 'devolucion' : 'venta', ticket, usuario: v.usuario?.nombre || '',
                    motivo: [`Ticket ${ticket}`, v.motivo, signo > 0 && v.reingresa === false && 'no regresó al inventario'].filter(Boolean).join(' · ') };
                if (signo > 0 && v.reingresa === false) renglones.push({ ...comun, cantidad: 0, numero: '', caducidad: '' });
                else (item.lotes || []).forEach(p => renglones.push({ ...comun, cantidad: signo * p.cantidad, numero: p.numero, caducidad: p.caducidad }));
            }
        }
        renglones.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
        let saldo = 0;
        for (const r of renglones) { saldo += r.cantidad; r.saldo = saldo; }
        const existencia = resumirLotes(this.lotesDe(productoId), this.hoy()).total;
        return { renglones: renglones.reverse(), existencia, diferencia: existencia - saldo };
    }
}
