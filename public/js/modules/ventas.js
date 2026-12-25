// ventas.js - Módulo para gestión de ventas con Firestore
//
// Qué resuelve este módulo (primera fase de cambios):
//   K-01  El carrito sobrevive a una recarga y la venta puede cobrarse SIN
//         conexión: se guarda en el dispositivo y Firestore la envía sola al
//         volver el internet. Los lotes se descuentan con incrementos y el ticket
//         lleva una serie provisional por dispositivo (ej. K7F-0012).
//   FEFO  Las existencias salen de los lotes vigentes, primero el que caduca
//         antes (inventario.js). Un lote caducado o retirado nunca se vende: lo
//         impide este módulo y, aparte, firestore.rules al guardar.
//         La venta anota de qué lotes salió cada producto.
//   K-03  Devoluciones: una venta de tipo «devolucion» ligada al ticket
//         original. Repone stock y resta de reportes y de caja sin modificar
//         el registro original (la colección ventas es solo de agregar).
//   UX-01 El lector de códigos agrega solo: «3*código» fija la cantidad.
//   UX-02 Un solo cuadro de búsqueda (código o nombre) con sugerencias.
//   UX-03 Código desconocido → «No registrado» (la pantalla ofrece darlo de alta).
//   UX-04 Billetes de $50/$100/$200/$500 y pago exacto.
//   UX-05 Hasta tres ventas en espera, guardadas en el dispositivo.
//   N-01  Venta «a fiado»: método de pago 'fiado' con el cliente anotado. No es
//         efectivo ni tarjeta: no entra a la caja, y sube el saldo del cliente.
//   K-06  La auditoría se escribe DENTRO de la misma transacción (o lote) que
//         la venta, la devolución y el ajuste de stock.
//   A-02  (auditoría) Una venta hecha sin conexión que el servidor rechaza ya
//         no se pierde: su detalle queda en el dispositivo y puede volver al
//         carrito para registrarla de nuevo.

import { StorageManager, STORAGE_KEYS } from './storage.js';
import { descargarArchivoTexto } from './descargas.js';
import { Reloj } from './reloj.js';
import { mensajeDeError, codigoCompleto } from './errores.js';
import { VENTANA_VENTAS_DIAS, primerDiaDeVentana, inicioDeVentanaISO } from './historial.js';
import {
    leerNumero, redondearMoneda, cantidadValida, errorNegocio, exigirAutorizacion,
    esDevolucion, esErrorDeRed, stockVisible, fechaDeVenta
} from './util.js';
import { InventarioManager, MAXIMO_LOTES_POR_OPERACION } from './inventario.js';
import { costoPonderado, describirParte } from './lotes.js';
import { esCoincidenciaClara } from './busqueda.js';
import { validarReceta } from './recetas.js';

const METODOS_PAGO = ['efectivo', 'tarjeta', 'fiado'];

const MENSAJE_BLOQUEADO = 'No se puede modificar el carrito mientras hay un cobro en proceso';

/** Colección donde se lleva cuánto se ha devuelto de cada venta */
const COLECCION_DEVOLUCIONES = 'devolucionesVenta';

/** Segundos que se espera antes de dar por rechazada una venta sin conexión */
const GRACIA_SINCRONIZACION_MS = 15000;

// ─────────────────────────────────────────────────────────────────────────────
// ALMACENAMIENTO LOCAL (carrito, serie del dispositivo, ventas por sincronizar)
// ─────────────────────────────────────────────────────────────────────────────
const CLAVE_CARRITO      = uid => `saiteck-farma.carrito.${uid}`;
const CLAVE_PENDIENTES   = uid => `saiteck-farma.ventasPendientes.${uid}`;
const CLAVE_CONTADOR_TKT = uid => `saiteck-farma.ticketProvisional.${uid}`;
const CLAVE_DISPOSITIVO  = 'saiteck-farma.dispositivo';
const CLAVE_ESPERA       = uid => `saiteck-farma.ventasEspera.${uid}`;
const CLAVE_RECHAZADAS   = uid => `saiteck-farma.ventasRechazadas.${uid}`;

/** Ventas rechazadas que se conservan en el dispositivo (las más recientes) */
const MAXIMO_RECHAZADAS = 20;

/** Ventas que pueden quedar en espera a la vez (UX-05) */
export const MAXIMO_EN_ESPERA = 3;

/** Billetes del mostrador (UX-04) */
export const BILLETES = [50, 100, 200, 500];

const MAXIMO_MULTIPLICADOR = 999;

/**
 * Entrada del cuadro de venta. «3*7501055300000» o «3×leche» → cantidad 3.
 * Solo * y × cuentan como multiplicador: una «x» suelta puede ser parte de un
 * nombre («2x1», «Maxi x6»).
 * @returns {{cantidad: number, termino: string, explicita: boolean}}
 */
export function interpretarEntrada(texto) {
    const crudo = String(texto ?? '').trim();
    const m = crudo.match(/^(\d{1,3})\s*[*×]\s*(.+)$/);
    if (m) {
        const cantidad = Number(m[1]);
        if (cantidad >= 1 && cantidad <= MAXIMO_MULTIPLICADOR) {
            return { cantidad, termino: m[2].trim(), explicita: true };
        }
    }
    return { cantidad: 1, termino: crudo, explicita: false };
}

// Sin 0/O ni 1/I/L: la serie se lee y se dicta en el mostrador
const ALFABETO_SERIE = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function leerLocal(clave, porDefecto = null) {
    try {
        const texto = localStorage.getItem(clave);
        return texto === null ? porDefecto : JSON.parse(texto);
    } catch (_) {
        return porDefecto;
    }
}

function escribirLocal(clave, valor) {
    try {
        if (valor === null || valor === undefined) localStorage.removeItem(clave);
        else localStorage.setItem(clave, JSON.stringify(valor));
        return true;
    } catch (_) {
        return false; // almacenamiento lleno o bloqueado: nunca debe romper una venta
    }
}

/** Tres caracteres fijos por dispositivo; evita que dos cajas repitan ticket */
export function serieDelDispositivo() {
    let serie = leerLocal(CLAVE_DISPOSITIVO);
    if (typeof serie !== 'string' || !/^[A-Z2-9]{3}$/.test(serie)) {
        const bytes = crypto.getRandomValues(new Uint8Array(3));
        serie = Array.from(bytes, b => ALFABETO_SERIE[b % ALFABETO_SERIE.length]).join('');
        escribirLocal(CLAVE_DISPOSITIVO, serie);
    }
    return serie;
}

/** Renglón del carrito guardado: descarta datos dañados en lugar de romper la app */
function renglonValido(item) {
    if (!item || typeof item !== 'object' || !item.producto) return false;
    if (item.producto.clave === undefined || !Number.isFinite(item.subtotal)) return false;
    return Number.isInteger(item.cantidad) && item.cantidad > 0;
}

/** Huella del contenido de una venta: detecta reintentos del MISMO cobro */
function firmaVenta(items, total, metodoPago, clienteId = null) {
    return JSON.stringify([
        items.map(i => [i.producto.id || i.producto.clave, i.cantidad, i.subtotal]),
        total, metodoPago, clienteId
    ]);
}



export class VentasManager {
    constructor() {
        this.ventas      = [];   // ventas recientes (ventana de T-01)
        this.ventasFiado = [];   // TODAS las ventas a fiado (de ahí sale el saldo de cada cliente)
        this.ventaActual = [];
        this.descuento   = null;   // { tipo: 'porcentaje'|'monto', valor } de la venta en curso
        this.unsubscribe = null;
        this._auditoria  = null;
        this._productosManager = null;
        this._inventario       = null;

        this._procesando       = false; // hay una venta guardándose
        this._devolviendo      = false; // hay una devolución guardándose
        this._ventaPendienteId = null;  // id reservado al intentar cobrar
        this._idCarrito        = null;  // C-05: id del carrito, fijado al primer producto
        this._carritoRehecho   = false; // se vació con un id aún sin confirmar
        this._envios           = new Set(); // ventas sin conexión cuyo envío vigila esta sesión

        // Estado de sincronización de la escucha en tiempo real
        this.estadoSync = { pendientes: 0, desdeCache: false };

        // Ventas en espera (UX-05): [{ id, creadaEn, items }]
        this.ventasEnEspera = [];
    }

    setAuditoriaManager(mgr)  { this._auditoria = mgr; }
    setProductosManager(mgr)  { this._productosManager = mgr; }
    setInventarioManager(mgr) { this._inventario = mgr; }

    /**
     * Escucha las ventas de los últimos VENTANA_VENTAS_DIAS días (T-01): ya no
     * se baja todo el historial. Lo anterior se consulta en los totales
     * diarios (totales.js). Aparte se escuchan las ventas a fiado de siempre,
     * porque el saldo de un cliente depende de todas ellas.
     *
     * La primera carga ES la lectura inicial: la promesa se cumple cuando llegó.
     * @param {(ventas, estado) => void} callback  estado = { pendientes, idsPendientes, desdeCache }
     */
    iniciarEscucha(callback) {
        const claveVentana = `ventas:ventana${VENTANA_VENTAS_DIAS}`, claveFiado = 'ventas:fiado';
        // B-06: las dos escuchas piden los mismos cambios; en grupo se cobran una sola vez
        const grupo = { nombre: 'ventas', claves: [claveVentana, claveFiado] };
        this.primerDia = primerDiaDeVentana(Reloj.ahora());
        const recientes = StorageManager.escuchar(STORAGE_KEYS.VENTAS, (ventas, estado) => {
            this.ventas     = ventas;
            this.estadoSync = estado;
            if (callback) callback(ventas, estado);
        }, {
            metadata: true,
            donde: [['fecha', '>=', inicioDeVentanaISO(Reloj.ahora())]],
            orden: ['fecha', 'desc'],
            grupo,
            incremental: claveVentana   // solo se cobra lo nuevo (las ventas no se modifican ni se borran)
        });
        const fiado = StorageManager.escuchar(STORAGE_KEYS.VENTAS, (ventas) => {
            this.ventasFiado = ventas;
            if (callback) callback(this.ventas, this.estadoSync);
        }, { donde: [['metodoPago', '==', 'fiado']], orden: null, incremental: claveFiado, grupo });

        this.unsubscribe = () => { recientes.detener(); fiado.detener(); };
        return Promise.all([recientes.primera, fiado.primera]).then(() => this.ventas);
    }

    detenerEscucha() {
        if (this.unsubscribe) this.unsubscribe();
    }

    obtenerTodas()       { return this.ventas; }

    /** Ventas a fiado (y sus devoluciones) de TODO el historial, para los saldos */
    obtenerFiado() {
        const porId = new Map(this.ventasFiado.map(v => [v.id, v]));
        for (const v of this.ventas) if (v.metodoPago === 'fiado') porId.set(v.id, v);
        return [...porId.values()];
    }

    /** Primer día ('YYYY-MM-DD') cubierto con detalle de tickets; antes solo hay totales diarios */
    primerDiaConDetalle() { return this.primerDia || primerDiaDeVentana(Reloj.ahora(), VENTANA_VENTAS_DIAS); }
    obtenerVentaActual() { return this.ventaActual; }

    // ─── FILTROS POR FECHA ────────────────────────────────────────────────

    // Se filtra por el día de la venta (T-02), no por el reloj del equipo
    obtenerVentasPorFecha(fecha) {
        return this.ventas.filter(v =>
            new Date(fechaDeVenta(v)).toDateString() === fecha.toDateString()
        );
    }

    obtenerVentasPorRango(fechaInicio, fechaFin) {
        return this.ventas.filter(v => {
            const fv = new Date(fechaDeVenta(v));
            return fv >= fechaInicio && fv <= fechaFin;
        });
    }

    // ─── CARRITO ──────────────────────────────────────────────────────────

    carritoBloqueado() { return this._procesando; }

    vaciarCarrito() {
        this.ventaActual       = [];
        this.descuento         = null;
        this._ventaPendienteId = null;
        this._idCarrito        = null;
        this._carritoRehecho   = false;
        this._persistirCarrito();
    }

    // ── Persistencia del carrito en el dispositivo (K-01, fase 1) ──

    _persistirCarrito() {
        const uid = window.currentUser?.uid;
        if (!uid) return;
        if (this.ventaActual.length === 0 && !this._ventaPendienteId) {
            escribirLocal(CLAVE_CARRITO(uid), null);
            return;
        }
        // C-05: reservar el id del carrito en cuanto hay productos, para que una
        // segunda pestaña que lo recupere comparta el mismo id y, al cobrar, caiga
        // en la misma venta (idempotente) en lugar de crear otra.
        if (!this._idCarrito && this.ventaActual.length > 0) {
            this._idCarrito = StorageManager.getDocRef(STORAGE_KEYS.VENTAS).id;
        }
        escribirLocal(CLAVE_CARRITO(uid), {
            version:          1,
            items:            this.ventaActual,
            descuento:        this.descuento,
            ventaPendienteId: this._ventaPendienteId,
            idCarrito:        this._idCarrito,
            carritoRehecho:   this._carritoRehecho,
            guardadoEn:       new Date().toISOString()
        });
    }

    /**
     * Recupera la venta en curso de este dispositivo (se perdió al recargar o
     * al cerrarse el navegador). Devuelve cuántos renglones se recuperaron.
     */
    restaurarCarrito() {
        const uid = window.currentUser?.uid;
        if (!uid) return 0;
        this._cargarEspera();
        if (this.ventaActual.length > 0) return 0;

        const guardado = leerLocal(CLAVE_CARRITO(uid));
        if (!guardado || guardado.version !== 1 || !Array.isArray(guardado.items)) return 0;

        const items = guardado.items.filter(renglonValido);
        if (items.length === 0 && !guardado.ventaPendienteId) {
            escribirLocal(CLAVE_CARRITO(uid), null);
            return 0;
        }

        this.ventaActual       = items;
        this._ponerDescuento(guardado.descuento);
        this._ventaPendienteId = typeof guardado.ventaPendienteId === 'string' ? guardado.ventaPendienteId : null;
        // C-05: recuperar el id del carrito compartido entre pestañas y recargas
        this._idCarrito        = typeof guardado.idCarrito === 'string' ? guardado.idCarrito : null;
        this._carritoRehecho   = guardado.carritoRehecho === true;
        return items.length;
    }

    /** Busca el producto vigente de un renglón del carrito, por id o por clave */
    _productoVigenteDe(item) {
        const pm = this._productosManager;
        if (!pm) return null;
        return (item.producto.id && pm.obtenerPorId(item.producto.id))
            || pm.obtenerPorClave(item.producto.clave) || null;
    }

    /**
     * Compara los precios del carrito (que pudo quedar guardado o en espera con
     * precios de antes) contra el catálogo vigente, sin modificar nada (C-08).
     * @returns {Array<{nombre, anterior, actual}>} renglones cuyo precio cambió
     */
    conciliarPreciosConCatalogo() {
        const cambios = [];
        for (const item of this.ventaActual) {
            const vigente = this._productoVigenteDe(item);
            if (!vigente) continue;
            const anterior = Number(item.producto.precioVenta);
            const actual   = Number(vigente.precioVenta);
            if (Number.isFinite(actual) && actual >= 0 && redondearMoneda(actual) !== redondearMoneda(anterior)) {
                cambios.push({ nombre: item.producto.nombre, anterior, actual });
            }
        }
        return cambios;
    }

    /** Aplica al carrito los precios vigentes del catálogo y recalcula (C-08) */
    actualizarPreciosDesdeCatalogo() {
        let cambiado = false;
        for (const item of this.ventaActual) {
            const vigente = this._productoVigenteDe(item);
            if (!vigente) continue;
            const actual = Number(vigente.precioVenta);
            if (!Number.isFinite(actual) || actual < 0) continue;
            if (redondearMoneda(actual) !== redondearMoneda(Number(item.producto.precioVenta))) {
                item.producto.precioVenta  = actual;
                if (Number.isFinite(Number(vigente.precioCompra))) item.producto.precioCompra = Number(vigente.precioCompra);
                cambiado = true;
            }
        }
        if (cambiado) { this._recalcular(); this._persistirCarrito(); }
        return cambiado;
    }

    /**
     * Adopta el carrito que otra pestaña dejó en el almacenamiento (evento
     * storage), para que no queden dos carritos activos que se cobren por
     * separado (C-05). Solo lee: refleja en memoria lo guardado y no vuelve a
     * escribir, así no provoca un ciclo entre pestañas.
     * @returns {boolean} si valía la pena refrescar la vista
     */
    adoptarCarritoDeAlmacen() {
        if (this._procesando) return false;
        const uid = window.currentUser?.uid;
        if (!uid) return false;
        const guardado = leerLocal(CLAVE_CARRITO(uid));
        const items = (guardado && Array.isArray(guardado.items)) ? guardado.items.filter(renglonValido) : [];

        this.ventaActual       = items;
        this._ponerDescuento(guardado?.descuento);
        this._ventaPendienteId = typeof guardado?.ventaPendienteId === 'string' ? guardado.ventaPendienteId : null;
        this._idCarrito        = typeof guardado?.idCarrito === 'string' ? guardado.idCarrito : null;
        this._carritoRehecho   = guardado?.carritoRehecho === true;
        return true;
    }

    // ── Entrada de venta: un solo cuadro para código o nombre (UX-01/02/03) ──

    /**
     * Interpreta lo escrito o escaneado SIN modificar el carrito.
     * @returns {{tipo: 'vacio'}
     *   | {tipo: 'agregar', producto, cantidad}
     *   | {tipo: 'sugerencias', sugerencias: object[], cantidad}
     *   | {tipo: 'no-registrado', codigo: string, cantidad}
     *   | {tipo: 'sin-resultados', termino: string}}
     */
    resolverEntrada(texto) {
        const { cantidad, termino } = interpretarEntrada(texto);
        const productos = this._productosManager;
        if (!termino || !productos) return { tipo: 'vacio' };

        const soloDigitos = /^\d+$/.test(termino);
        const alAgregar = (producto) => ({ tipo: 'agregar', producto, cantidad });

        // Código exacto: lo que dispara el lector. Se agrega sin preguntar.
        if (soloDigitos) {
            const exacto = productos.obtenerPorClave(termino);
            if (exacto) return alAgregar(exacto);
        }

        const sugerencias = productos.buscarSugerencias(termino);
        // Un nombre que solo coincide con un producto también se agrega directo, pero
        // nunca por una coincidencia aproximada: se podría entregar otro medicamento
        if (!soloDigitos && sugerencias.length === 1 && esCoincidenciaClara(sugerencias[0], termino)) {
            return alAgregar(sugerencias[0]);
        }
        if (sugerencias.length > 0) return { tipo: 'sugerencias', sugerencias, cantidad };
        return soloDigitos
            ? { tipo: 'no-registrado', codigo: termino, cantidad }
            : { tipo: 'sin-resultados', termino };
    }

    /** Agrega al carrito comprobando que haya existencias vigentes */
    agregarConValidacion(producto, { cantidad = 1 } = {}) {
        if (!producto) return { success: false, message: 'Seleccione un producto' };
        const unidades = leerNumero(cantidad);
        if (!Number.isInteger(unidades) || unidades <= 0) {
            return { success: false, message: 'La cantidad debe ser un número entero mayor a 0' };
        }
        const bloqueo = this._motivoNoVendible(producto, unidades + this.obtenerStockEnCarrito(producto));
        if (bloqueo) return { success: false, message: bloqueo };
        return this.agregarItemVenta(producto, unidades);
    }

    /** Por qué no se pueden vender `unidades` de un producto con lo que se sabe ahora; null si sí */
    _motivoNoVendible(producto, unidades) {
        const p = this._productosManager?.obtenerPorId(producto.id) || producto;
        if ((p.condicion || 'libre') === 'controlado' && window.configuracionManager?.permitirControlados?.() !== true) {
            return `"${p.nombre}" es un medicamento controlado y su venta está bloqueada en esta aplicación. ` +
                'Un administrador puede habilitarla en Configuración cuando la farmacia cuente con autorización sanitaria.';
        }
        const disponible = stockVisible(p);
        if (unidades <= disponible) return null;
        if (disponible === 0) {
            if (p.stockCaducado > 0) return `No se puede vender "${p.nombre}": lo que queda (${p.stockCaducado}) ya caducó.`;
            if (p.stockApartado > 0) return `No se puede vender "${p.nombre}": sus existencias están retiradas de la venta.`;
            return `"${p.nombre}" está agotado.`;
        }
        return `Existencias insuficientes de "${p.nombre}": solo hay ${disponible} vigente(s) para vender.`;
    }

    // ── Descuento de la venta en curso ──

    /** Acepta solo un descuento bien formado (el carrito guardado pudo dañarse) */
    _ponerDescuento(d) {
        this.descuento = d && ['porcentaje', 'monto'].includes(d.tipo) && Number(d.valor) > 0
            ? { tipo: d.tipo, valor: Number(d.valor) } : null;
        this._recalcular();
    }

    /**
     * Pone un descuento a toda la venta. Exige el permiso «Aplicar descuentos» y
     * el NIP verificado; firestore.rules lo vuelve a comprobar al guardar.
     */
    async aplicarDescuento({ tipo, valor }) {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };
        if (this.ventaActual.length === 0) return { success: false, message: 'Agrega productos antes de poner un descuento' };
        const n = leerNumero(valor);
        const bruto = this.calcularSubtotal();
        if (!(n > 0)) return { success: false, message: 'Escribe un descuento mayor a 0' };
        if (tipo === 'porcentaje' ? n > 100 : n > bruto) {
            return { success: false, message: 'El descuento no puede ser mayor que el total de la venta' };
        }
        const denegado = await exigirAutorizacion('aplicarDescuentos', 'aplicar descuentos');
        if (denegado) return denegado;
        this._ponerDescuento({ tipo, valor: n });
        this._persistirCarrito();
        return { success: true };
    }

    quitarDescuento() {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };
        this._ponerDescuento(null);
        this._persistirCarrito();
        return { success: true };
    }

    /**
     * Importe de cada renglón. El descuento se reparte entre los renglones, así
     * el total, los reportes y las devoluciones cuadran al centavo.
     */
    _recalcular() {
        const brutos = this.ventaActual.map(i => redondearMoneda(i.producto.precioVenta * i.cantidad));
        const bruto  = redondearMoneda(brutos.reduce((s, b) => s + b, 0));
        const d = this.descuento;
        const total = !d || bruto === 0 ? 0
            : redondearMoneda(Math.min(bruto, d.tipo === 'porcentaje' ? bruto * d.valor / 100 : d.valor));
        let porRepartir = total;
        this.ventaActual.forEach((item, i) => {
            const parte = i === brutos.length - 1 ? porRepartir
                : Math.min(porRepartir, redondearMoneda(total * brutos[i] / (bruto || 1)));
            porRepartir = redondearMoneda(porRepartir - parte);
            item.subtotal = redondearMoneda(brutos[i] - parte);
            if (parte > 0) item.descuento = parte; else delete item.descuento;
        });
    }

    /** Suma sin descuento */
    calcularSubtotal() {
        return redondearMoneda(this.ventaActual.reduce((s, i) => s + redondearMoneda(i.producto.precioVenta * i.cantidad), 0));
    }

    calcularDescuento() { return redondearMoneda(this.calcularSubtotal() - this.calcularTotal()); }

    // ── Ventas en espera (UX-05): hasta tres, guardadas en el dispositivo ──

    _persistirEspera() {
        const uid = window.currentUser?.uid;
        if (!uid) return;
        escribirLocal(CLAVE_ESPERA(uid), this.ventasEnEspera.length === 0
            ? null
            : { version: 1, ventas: this.ventasEnEspera });
    }

    _cargarEspera() {
        const uid = window.currentUser?.uid;
        if (!uid) return;
        const guardado = leerLocal(CLAVE_ESPERA(uid));
        this.ventasEnEspera = (guardado?.version === 1 && Array.isArray(guardado.ventas) ? guardado.ventas : [])
            .map(v => ({ ...v, items: Array.isArray(v?.items) ? v.items.filter(renglonValido) : [] }))
            .filter(v => typeof v.id === 'string' && v.items.length > 0)
            .slice(0, MAXIMO_EN_ESPERA);
    }

    _totalDe(items) {
        return redondearMoneda(items.reduce((sum, item) => sum + item.subtotal, 0));
    }

    /** Lista para mostrar: id, hora, renglones, total y un resumen corto */
    obtenerEnEspera() {
        return this.ventasEnEspera.map(v => ({
            id:       v.id,
            creadaEn: v.creadaEn,
            renglones: v.items.length,
            total:    this._totalDe(v.items),
            resumen:  v.items.slice(0, 2).map(i => i.producto.nombre).join(', ') +
                      (v.items.length > 2 ? '…' : '')
        }));
    }

    /** ¿Se puede apartar la venta actual? (hay productos, hay lugar y no hay un cobro a medias) */
    puedePonerEnEspera() {
        return this.ventaActual.length > 0 &&
            this.ventasEnEspera.length < MAXIMO_EN_ESPERA &&
            !this.carritoBloqueado() && !this._ventaPendienteId;
    }

    /** Aparta la venta actual para atender a otro cliente */
    ponerEnEspera() {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };
        if (this._ventaPendienteId) {
            return { success: false, message: 'Esta venta ya tiene un cobro iniciado. Termínalo o cancélalo primero.' };
        }
        if (this.ventaActual.length === 0) return { success: false, message: 'No hay productos que poner en espera' };
        if (this.ventasEnEspera.length >= MAXIMO_EN_ESPERA) {
            return { success: false, message: `Ya hay ${MAXIMO_EN_ESPERA} ventas en espera. Cobra o descarta una.` };
        }
        const id = (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
        this.ventasEnEspera.push({ id, creadaEn: new Date().toISOString(), items: this.ventaActual, descuento: this.descuento });
        this.ventaActual = [];
        this.descuento   = null;
        this._idCarrito  = null;   // el carrito que se aparta deja de ser el actual
        this._persistirEspera();
        this._persistirCarrito();
        return { success: true, id };
    }

    /** Recupera una venta en espera; si hay una en curso, las intercambia de lugar */
    recuperarDeEspera(id) {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };
        if (this._ventaPendienteId) {
            return { success: false, message: 'Esta venta ya tiene un cobro iniciado. Termínalo o cancélalo primero.' };
        }
        const indice = this.ventasEnEspera.findIndex(v => v.id === id);
        if (indice === -1) return { success: false, message: 'Esa venta ya no está en espera' };

        const elegida = this.ventasEnEspera[indice];
        if (this.ventaActual.length > 0) {
            this.ventasEnEspera[indice] = { id: elegida.id, creadaEn: new Date().toISOString(), items: this.ventaActual, descuento: this.descuento };
        } else {
            this.ventasEnEspera.splice(indice, 1);
        }
        this.ventaActual = elegida.items;
        this._ponerDescuento(elegida.descuento);
        this._idCarrito  = null;   // carrito distinto: recibe un id nuevo al persistir
        this._persistirEspera();
        this._persistirCarrito();
        return { success: true };
    }

    descartarEspera(id) {
        const antes = this.ventasEnEspera.length;
        this.ventasEnEspera = this.ventasEnEspera.filter(v => v.id !== id);
        if (this.ventasEnEspera.length === antes) return { success: false, message: 'Esa venta ya no está en espera' };
        this._persistirEspera();
        return { success: true };
    }

    _copiaProducto(producto) {
        return {
            id:           producto.id || null,
            clave:        producto.clave,
            nombre:       producto.nombre,
            ...(producto.generico && { generico: producto.generico }),
            ...(producto.presentacion && { presentacion: producto.presentacion }),
            condicion:    producto.condicion || 'libre',
            precioCompra: producto.precioCompra,
            precioVenta:  producto.precioVenta
        };
    }

    agregarItemVenta(producto, cantidad) {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };

        const unidades = leerNumero(cantidad);
        if (!cantidadValida(unidades)) {
            return { success: false, message: 'La cantidad debe ser un número entero mayor a 0' };
        }
        if (!(producto.precioVenta >= 0)) {
            return { success: false, message: 'El producto no tiene un precio de venta válido' };
        }

        const itemExistente = this.ventaActual.find(item =>
            item.producto.clave === producto.clave &&
            item.producto.id === (producto.id || null)
        );
        const item = itemExistente || { producto: this._copiaProducto(producto), cantidad: 0, subtotal: 0 };
        item.cantidad += unidades;
        if (!itemExistente) this.ventaActual.push(item);
        this._recalcular();
        this._persistirCarrito();
        return { success: true, item, agrupado: Boolean(itemExistente) };
    }

    modificarCantidadItem(index, cambio) {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };
        if (index < 0 || index >= this.ventaActual.length) {
            return { success: false, message: 'Ese producto ya no está en la venta' };
        }

        const item = this.ventaActual[index];
        const nuevaCantidad = item.cantidad + cambio;
        if (!Number.isInteger(nuevaCantidad)) return { success: false, message: 'Cantidad inválida' };
        if (nuevaCantidad <= 0) return this.quitarItemVenta(index);

        if (cambio > 0) {
            const bloqueo = this._motivoNoVendible(item.producto, nuevaCantidad);
            if (bloqueo) return { success: false, message: bloqueo };
        }

        item.cantidad = nuevaCantidad;
        this._recalcular();
        this._persistirCarrito();
        return { success: true, item };
    }

    quitarItemVenta(index) {
        if (this.carritoBloqueado()) return { success: false, message: MENSAJE_BLOQUEADO };
        if (index < 0 || index >= this.ventaActual.length) {
            return { success: false, message: 'Ese producto ya no está en la venta' };
        }
        this.ventaActual.splice(index, 1);
        if (this.ventaActual.length === 0) this.descuento = null;
        this._recalcular();
        // Un carrito rehecho puede ser de otro cliente: ya no se asume que es
        // el mismo cobro, aunque su contenido coincida
        if (this.ventaActual.length === 0 && this._ventaPendienteId) this._carritoRehecho = true;
        this._persistirCarrito();
        return { success: true };
    }

    calcularTotal() {
        return redondearMoneda(this.ventaActual.reduce((sum, item) => sum + item.subtotal, 0));
    }

    /** Piezas de un producto que ya están en el carrito */
    obtenerStockEnCarrito(producto) {
        return this.ventaActual
            .filter(item => producto.id ? item.producto.id === producto.id : item.producto.clave === producto.clave)
            .reduce((sum, item) => sum + item.cantidad, 0);
    }

    // ─── EXISTENCIAS Y LOTES ─────────────────────────────────────────────

    /** Agrupa el consumo del carrito por producto */
    _consumoPorProducto(items) {
        const consumo = new Map();
        for (const item of items) {
            const id = item.producto.id
                || this._productosManager?.obtenerPorClave(item.producto.clave)?.id
                || null;
            const llave = id || `sin-id:${item.producto.clave}`;
            const previo = consumo.get(llave) || { id, nombre: item.producto.nombre, cantidad: 0, items: [] };
            previo.cantidad += item.cantidad;
            previo.items.push(item);
            consumo.set(llave, previo);
        }
        return [...consumo.values()];
    }

    /** Lotes que se entregarán de cada renglón, para que el mostrador tome la caja correcta */
    lotesPrevistos() {
        return this.ventaActual.map(item => item.producto.id && this._inventario
            ? this._inventario.planFEFO(item.producto.id, item.cantidad).partes.map(InventarioManager.copiaDeParte) : []);
    }

    /**
     * Reparte entre los renglones los lotes asignados a cada producto y calcula
     * lo que se guarda: `items` con sus lotes y su costo real, y `lotes`, el
     * resumen { idDeLote: piezas } que firestore.rules compara con cada lote.
     */
    _aplicarLotes(asignaciones) {
        const lotes = {};
        for (const { pedido, partes } of asignaciones) {
            const cola = partes.map(p => ({ ...p }));
            for (const item of pedido.items) {
                let falta = item.cantidad;
                const propias = [];
                while (falta > 0) {
                    const parte = cola[0], toma = Math.min(falta, parte.cantidad);
                    propias.push({ lote: parte.lote, cantidad: toma });
                    parte.cantidad -= toma;
                    falta -= toma;
                    if (parte.cantidad === 0) cola.shift();
                }
                item.lotes = propias.map(InventarioManager.copiaDeParte);
                item.producto = { ...item.producto, precioCompra: costoPonderado(propias) };
            }
            for (const p of partes) lotes[p.lote.id] = (lotes[p.lote.id] || 0) + p.cantidad;
        }
        if (Object.keys(lotes).length > MAXIMO_LOTES_POR_OPERACION) {
            throw errorNegocio(`Esta venta usa más de ${MAXIMO_LOTES_POR_OPERACION} lotes. Divídela en dos ventas.`);
        }
        return lotes;
    }

    /** Mensaje cuando los lotes vigentes no alcanzan */
    _errorSinLotes(pedido, faltante, extra = '') {
        const hay = pedido.cantidad - faltante;
        return errorNegocio(hay > 0
            ? `Existencias insuficientes de "${pedido.nombre}": hay ${hay} vigente(s) y la venta lleva ${pedido.cantidad}.${extra}`
            : `No hay existencias vigentes de "${pedido.nombre}".${extra}`);
    }

    // ─── NÚMERO DE TICKET ────────────────────────────────────────────────

    /**
     * Ventas anteriores al contador: se numeran por orden cronológico. Una
     * venta con ticket provisional (hecha sin conexión) NO es una de ellas.
     */
    _ventasSinNumero() {
        return this.ventas
            .filter(v => !Number.isInteger(v.numeroTicket) && !v.ticketProvisional)
            .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || String(a.id).localeCompare(String(b.id)));
    }

    /** Posición de cada venta sin número. Se recalcula solo cuando cambia la lista. */
    _rangosSinNumero() {
        const cache = this._cacheRangos;
        if (cache && cache.lista === this.ventas && cache.largo === this.ventas.length) return cache.rangos;
        const rangos = new Map(this._ventasSinNumero().map((v, i) => [v.id, i + 1]));
        this._cacheRangos = { lista: this.ventas, largo: this.ventas.length, rangos };
        return rangos;
    }

    /**
     * Número que se imprime en el ticket: entero consecutivo, o la serie
     * provisional del dispositivo (texto) si la venta se hizo sin conexión.
     */
    obtenerNumeroTicket(venta) {
        if (Number.isInteger(venta.numeroTicket)) return venta.numeroTicket;
        if (venta.ticketProvisional) return venta.ticketProvisional;
        return this._rangosSinNumero().get(venta.id) || 0;
    }

    _ultimoTicketConocido() {
        return this.ventas.reduce(
            (max, v) => Number.isInteger(v.numeroTicket) ? Math.max(max, v.numeroTicket) : max,
            this._rangosSinNumero().size
        );
    }

    /** Siguiente ticket provisional de este dispositivo: SERIE-0001 */
    _siguienteTicketProvisional() {
        const uid  = window.currentUser?.uid || 'sin-cuenta';
        const clave = CLAVE_CONTADOR_TKT(uid);
        const siguiente = (Number(leerLocal(clave, 0)) || 0) + 1;
        // Si el contador no puede guardarse, se usa la hora para no repetir ticket
        const numero = escribirLocal(clave, siguiente) ? siguiente : Number(String(Date.now()).slice(-4));
        return `${serieDelDispositivo()}-${String(numero).padStart(4, '0')}`;
    }

    // ─── FINALIZAR VENTA ─────────────────────────────────────────────────

    /**
     * Guarda la venta, descuenta el stock, asigna el ticket y registra la
     * auditoría en UNA sola operación atómica.
     *
     *   • Con conexión: transacción (número consecutivo, stock exacto).
     *   • Sin conexión: lote guardado en el dispositivo (ticket provisional,
     *     stock con incrementos). Firestore lo envía al volver la red.
     *
     * @param {object} [opcionesPago]
     *   metodoPago: 'efectivo' | 'tarjeta' | 'fiado'
     *   cliente: { id, nombre }  (obligatorio con 'fiado')
     *   pago:   monto entregado por el cliente (solo efectivo; para tarjeta = total)
     *   montoCobrado: lo que se cobró en la terminal del banco (solo tarjeta)
     *   receta: { revisada, retenida?, folio?, medico? } si algún producto la exige (recetas.js)
     *
     * El cambio se calcula aquí; no se confía en el valor recibido.
     */
    async finalizarVenta(opcionesPago = {}) {
        if (this._procesando) {
            return { success: false, enProceso: true, message: 'La venta ya se está procesando' };
        }
        if (this.ventaActual.length === 0) {
            return { success: false, message: 'No hay productos en la venta' };
        }

        const metodoPago = opcionesPago.metodoPago || 'efectivo';
        if (!METODOS_PAGO.includes(metodoPago)) return { success: false, message: 'Método de pago inválido' };

        // B-03: «Exigir caja abierta» se cumple en toda ruta de cobro, no solo en la
        // pantalla. 
        if (window.configuracionManager?.exigirCajaAbierta?.() === true &&
            !window.appInstance?.cajaManager?.turnoAbiertoActual?.()) {
            return { success: false, cajaCerrada: true, message: 'Abre tu caja antes de cobrar (botón Caja en el Inicio).' };
        }

        // Fiado: necesita un cliente y que el perfil pueda llevar clientes
        let cliente = null;
        if (metodoPago === 'fiado') {
            if (window.configuracionManager?.permitirFiado?.() === false) {
                return { success: false, message: 'El fiado está desactivado. Un administrador puede activarlo en Configuración.' };
            }
            const c = opcionesPago.cliente;
            if (!c?.id || !String(c.nombre || '').trim()) {
                return { success: false, message: 'Elige a qué cliente se le fía' };
            }
            const usuarios = window.appInstance?.usuariosManager;
            if (usuarios?.tienePermiso && !usuarios.tienePermiso('clientes')) {
                return { success: false, message: 'Tu perfil no tiene permiso para vender a fiado' };
            }
            cliente = { id: String(c.id), nombre: String(c.nombre).trim() };
        }

        const items = this.ventaActual.map(i => ({ ...i, producto: { ...i.producto } }));
        const total = this.calcularTotal();

        // Medicamentos con receta: quien atiende confirma que la revisó
        const receta = validarReceta(items, opcionesPago.receta);
        if (!receta.ok) return { success: false, requiereReceta: true, message: receta.message };
        for (const item of items) {
            const bloqueo = this._motivoNoVendible(item.producto, item.cantidad);
            if (bloqueo) return { success: false, message: bloqueo };
        }

        const descuento = redondearMoneda(items.reduce((s, i) => s + (i.descuento || 0), 0));
        if (descuento > 0) {
            if (!StorageManager.hayRed()) {
                return { success: false, message: 'Para cobrar con descuento necesitas conexión a internet. Quita el descuento o espera a que vuelva la red.' };
            }
            const denegado = await exigirAutorizacion('aplicarDescuentos', 'aplicar descuentos');
            if (denegado) return denegado;
        }

        // Para tarjeta no hay cambio de por medio: pago = total, cambio = 0.
        let pago = total, cambio = 0;
        if (metodoPago === 'efectivo' && opcionesPago.pago !== undefined) {
            pago = redondearMoneda(leerNumero(opcionesPago.pago));
            if (!(pago >= total)) return { success: false, message: 'El pago es insuficiente' };
            cambio = redondearMoneda(pago - total);
        }
        const montoCobrado = metodoPago === 'tarjeta' ? opcionesPago.montoCobrado : undefined;
        if (montoCobrado !== undefined && redondearMoneda(montoCobrado) !== total) {
            return {
                success: false,
                message: `El monto cobrado ($${montoCobrado}) no coincide con el total del carrito ($${total}).`
            };
        }

        // Fiado: no se recibe dinero ahora
        if (metodoPago === 'fiado') { pago = 0; cambio = 0; }

        const usuarioActual = window.appInstance?.usuariosManager?.obtenerUsuarioActual?.();
        const usuario = usuarioActual
            ? { id: usuarioActual.id, nombre: usuarioActual.nombre, rol: usuarioActual.rol }
            : { id: 'system', nombre: 'Sistema', rol: 'sistema' };
        // C-17: anotar el turno de caja en la venta, para que el corte la cuente
        // por turno y no por la hora local (que puede cambiar durante el turno).
        const turnoId = window.appInstance?.cajaManager?.turnoAbiertoActual?.()?.id ?? null;

        this._procesando = true;
        try {
            // El mismo carrito reutiliza el mismo id: reintentar tras un corte
            // de red, o cobrar desde otra pestaña, no puede crear una segunda
            // venta. Se parte del id fijado al agregar el primer producto (C-05).
            if (!this._ventaPendienteId) {
                this._ventaPendienteId = this._idCarrito || StorageManager.getDocRef(STORAGE_KEYS.VENTAS).id;
                this._persistirCarrito();
            }

            const contexto = {
                ventaRef: StorageManager.getDocRef(STORAGE_KEYS.VENTAS, this._ventaPendienteId),
                items, total, metodoPago, usuario,
                firma:   firmaVenta(items, total, metodoPago, cliente?.id),
                consumo: this._consumoPorProducto(items),
                venta: {
                    items,
                    productoIds: [...new Set(items.map(i => i.producto.id).filter(Boolean))],
                    total,
                    ...(descuento > 0 && { descuento }),
                    ...(receta.datos && { receta: receta.datos }),
                    fecha: new Date().toISOString(),
                    dia: Reloj.dia(),   // T-02: el día según el servidor, no según este reloj
                    usuario,
                    metodoPago,
                    pago,
                    cambio,
                    ...(turnoId && { turnoId }),
                    ...(cliente && { cliente }),
                }
            };

            let guardada, sinConexion = false;
            if (!StorageManager.hayRed()) {
                guardada   = await this._guardarSinConexion(contexto);
                sinConexion = true;
            } else {
                try {
                    guardada = await this._guardarEnLinea(contexto);
                } catch (error) {
                    // Cayó la red a mitad del cobro: se guarda en el dispositivo
                    // con el MISMO id, así que no puede duplicarse.
                    if (!esErrorDeRed(error)) throw error;
                    if (descuento > 0) throw errorNegocio('Se perdió la conexión y un descuento solo se cobra en línea. El carrito se conserva.');
                    guardada   = await this._guardarSinConexion(contexto);
                    sinConexion = true;
                }
            }

            const ventaFinalizada = { ...guardada, id: contexto.ventaRef.id };
            this.vaciarCarrito();
            return {
                success: true,
                venta: ventaFinalizada,
                ticket: String(this.obtenerNumeroTicket(ventaFinalizada)),
                sinConexion
            };
        } catch (error) {
            if (error.esNegocio) {
                if (error.ventaYaGuardada) {
                    this._ventaPendienteId = null;
                    this._carritoRehecho   = false;
                    this._persistirCarrito();
                }
                return { success: false, message: error.message, ventaYaGuardada: !!error.ventaYaGuardada };
            }
            return {
                success: false,
                message: mensajeDeError('VEN-002', 'No se pudo confirmar la venta. El carrito se conserva: revisa tu conexión y vuelve a cobrar (no se duplicará).', error)
            };
        } finally {
            this._procesando = false;
        }
    }

    /** Detalles de la auditoría de una venta (iguales con y sin conexión) */
    _detallesAuditoriaVenta({ ticket, total, metodoPago, items, sinConexion, cliente }) {
        const resumenItems = items
            .map(i => `${i.producto.nombre} ×${i.cantidad} [${(i.lotes || []).map(l => l.numero || 's/n').join(', ')}]`)
            .join(', ').slice(0, 1000);
        const descuento = redondearMoneda(items.reduce((s, i) => s + (i.descuento || 0), 0));
        return {
            ticket:     `#${ticket}`,
            total:      `$${total.toFixed(2)}`,
            metodoPago: metodoPago === 'tarjeta' ? 'Tarjeta'
                      : metodoPago === 'fiado'   ? `Fiado (${cliente?.nombre || 'cliente'})` : 'Efectivo',
            items:      resumenItems,
            cantidad:   items.length,
            ...(descuento > 0 && { descuento: `$${descuento.toFixed(2)}` }),
            ...(sinConexion && { sinConexion: 'Sí (ticket provisional)' })
        };
    }

    /**
     * Camino normal: una transacción con ticket consecutivo. Los lotes se leen
     * del servidor dentro de ella: si dos cajas venden a la vez la última pieza,
     * Firestore repite una de las dos y esa ya no la encuentra.
     */
    async _guardarEnLinea(ctx) {
        const { ventaRef, items, total, metodoPago, usuario, firma, consumo, venta } = ctx;
        const contadorRef = StorageManager.getDocRef('contadores', 'ventas');
        const ticketBase  = this._ultimoTicketConocido();

        return StorageManager.transaccionDeLotes(async tx => {
            const previa = await tx.get(ventaRef);
            if (previa.exists) {
                const datos = previa.data();
                // El intento anterior sí se guardó
                if (datos.firma === firma && !this._carritoRehecho) return datos;
                throw errorNegocio(
                    `Un intento anterior sí guardó una venta (ticket #${this.obtenerNumeroTicket({ ...datos, id: ventaRef.id })}). ` +
                    'Revísala en Reportes: si es la misma, no la vuelvas a cobrar; si es otra venta, pulsa Cobrar de nuevo.',
                    { ventaYaGuardada: true }
                );
            }

            const contador = await tx.get(contadorRef);
            const asignaciones = [];
            for (const pedido of consumo) {
                const snap = pedido.id ? await tx.get(StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, pedido.id)) : null;
                if (!snap?.exists) throw errorNegocio(`"${pedido.nombre}" ya no existe en Productos`);
                const { partes, faltante } = await this._inventario.asignarEnTransaccion(tx, pedido.id, pedido.cantidad);
                if (faltante > 0) throw this._errorSinLotes(pedido, faltante);
                asignaciones.push({ pedido, partes });
            }
            const lotes = this._aplicarLotes(asignaciones);

            const ultimo = contador.exists ? Number(contador.data().ultimoTicket) || 0 : 0;
            const numeroTicket = Math.max(ultimo, ticketBase) + 1;
            const documento = { ...venta, lotes, numeroTicket, firma };

            const operacion = { tipo: STORAGE_KEYS.VENTAS, id: ventaRef.id };
            asignaciones.flatMap(a => a.partes).forEach(({ lote, cantidad }) =>
                tx.update(StorageManager.getDocRef(STORAGE_KEYS.LOTES, lote.id), {
                    disponible: lote.disponible - cantidad, operacion, updatedAt: StorageManager.marcaServidor()
                }));
            tx.set(ventaRef, {
                ...documento,
                createdAt: StorageManager.marcaServidor(),
                updatedAt: StorageManager.marcaServidor()
            });
            tx.set(contadorRef, { ultimoTicket: numeroTicket, updatedAt: StorageManager.marcaServidor() }, { merge: true });

            // ── Auditoría: dentro de la MISMA transacción (K-06) ──
            this._auditoria?.registrarEn(tx, 'VENTA_CREAR', this._detallesAuditoriaVenta({
                ticket: numeroTicket, total, metodoPago, items, cliente: venta.cliente
            }), usuario);

            return documento;
        });
    }

    /**
     * Camino sin conexión: un lote que Firestore guarda en el dispositivo y
     * envía solo cuando vuelve la red. El envío es atómico: venta, lotes y
     * auditoría se aplican juntos o ninguno.
     */
    async _guardarSinConexion(ctx) {
        const { items, total, metodoPago, usuario, firma, consumo, venta } = ctx;

        if (!(await StorageManager.persistenciaActiva())) {
            throw errorNegocio(
                'No hay conexión y este navegador no puede guardar ventas en el dispositivo. ' +
                'Espera a que vuelva el internet para cobrar (el carrito se conserva).');
        }

        const asignaciones = consumo.map(pedido => {
            const { partes, faltante } = pedido.id
                ? this._inventario.planSinConexion(pedido.id, pedido.cantidad)
                : { partes: [], faltante: pedido.cantidad };
            if (faltante > 0) {
                const conRed = this._inventario.planFEFO(pedido.id, pedido.cantidad).faltante < faltante;
                throw this._errorSinLotes(pedido, faltante,
                    conRed ? ' Hay un lote por caducar que solo se puede vender con internet.' : '');
            }
            return { pedido, partes };
        });
        const lotes = this._aplicarLotes(asignaciones);

        const ticketProvisional = this._siguienteTicketProvisional();
        const documento = {
            ...venta,
            lotes,
            ticketProvisional,
            sinConexion: true,
            firma
        };

        const lote = StorageManager.lote();
        // Incremento: dos cajas sin conexión que venden del mismo lote suman bien al
        // sincronizar; la que ya no alcance la rechaza el servidor y se reasigna
        const operacion = { tipo: STORAGE_KEYS.VENTAS, id: ctx.ventaRef.id };
        Object.entries(lotes).forEach(([id, cantidad]) => lote.update(StorageManager.getDocRef(STORAGE_KEYS.LOTES, id), {
            disponible: StorageManager.incremento(-cantidad),
            operacion,
            updatedAt:  StorageManager.marcaServidor()
        }));
        lote.set(ctx.ventaRef, {
            ...documento,
            createdAt: StorageManager.marcaServidor(),
            updatedAt: StorageManager.marcaServidor()
        });
        this._auditoria?.registrarEn(lote, 'VENTA_CREAR', this._detallesAuditoriaVenta({
            ticket: ticketProvisional, total, metodoPago, items, sinConexion: true, cliente: venta.cliente
        }), usuario);

        // Quedó en el dispositivo; la promesa solo se resuelve cuando el servidor
        // la confirma, así que NO se espera: se vigila en segundo plano.
        // A-02: el detalle se guarda para no perder la venta si el servidor la rechaza
        this._registrarPendiente({
            id: ctx.ventaRef.id, ticket: ticketProvisional, total, guardadaEn: Date.now(),
            venta: { ...venta, ticketProvisional }, firma
        });
        this._envios.add(ctx.ventaRef.id);
        lote.commit()
            .catch(error => this._alFallarSincronizacion(ctx.ventaRef, firma, ticketProvisional, error))
            .finally(() => this._envios.delete(ctx.ventaRef.id));

        return documento;
    }

    // ─── VENTAS HECHAS SIN CONEXIÓN: SEGUIMIENTO ─────────────────────────

    _registrarPendiente(pendiente) {
        const uid = window.currentUser?.uid;
        if (!uid) return;
        const lista = leerLocal(CLAVE_PENDIENTES(uid), []);
        escribirLocal(CLAVE_PENDIENTES(uid), [...lista.filter(p => p.id !== pendiente.id), pendiente]);
    }

    _quitarPendientes(ids) {
        const uid = window.currentUser?.uid;
        if (!uid || ids.length === 0) return;
        const lista = leerLocal(CLAVE_PENDIENTES(uid), []);
        escribirLocal(CLAVE_PENDIENTES(uid), lista.filter(p => !ids.includes(p.id)));
    }

    // ── Ventas rechazadas al sincronizar (A-02) ──

    /** Guarda una venta que el servidor rechazó, para que no se pierda su detalle */
    _guardarRechazada(pendiente, motivo) {
        const uid = window.currentUser?.uid;
        if (!uid || !pendiente) return;
        const lista = leerLocal(CLAVE_RECHAZADAS(uid), []);
        const registro = { ...pendiente, rechazadaEn: Date.now(), motivo: String(motivo || '').slice(0, 200) };
        escribirLocal(CLAVE_RECHAZADAS(uid),
            [...lista.filter(r => r.id !== pendiente.id), registro].slice(-MAXIMO_RECHAZADAS));
    }

    /** Ventas sin conexión que el servidor no aceptó y aún no se vuelven a capturar */
    obtenerVentasRechazadas() {
        const uid = window.currentUser?.uid;
        return uid ? leerLocal(CLAVE_RECHAZADAS(uid), []) : [];
    }

    descartarVentaRechazada(id) {
        const uid = window.currentUser?.uid;
        if (!uid) return;
        escribirLocal(CLAVE_RECHAZADAS(uid), this.obtenerVentasRechazadas().filter(r => r.id !== id));
    }

    /**
     * Vuelve a poner en el carrito los productos de una venta rechazada, para
     * cobrarla de nuevo (el cliente ya pagó: se registra con «pago exacto»).
     * Si hay una venta en curso, la rechazada entra a las ventas en espera.
     * @returns {{success: boolean, destino?: 'carrito'|'espera', message?: string}}
     */
    restaurarVentaRechazada(id) {
        const registro = this.obtenerVentasRechazadas().find(r => r.id === id);
        const items = (registro?.venta?.items || []).filter(renglonValido);
        if (!registro || items.length === 0) {
            return { success: false, message: 'No se encontró el detalle de esa venta en este dispositivo' };
        }
        if (this.ventas.some(v => v.id === id)) {
            this.descartarVentaRechazada(id);
            return { success: false, message: 'Esa venta sí llegó al servidor: no hace falta capturarla de nuevo' };
        }
        let destino;
        if (this.ventaActual.length === 0 && !this.carritoBloqueado() && !this._ventaPendienteId) {
            this.ventaActual = items.map(i => ({ producto: { ...i.producto }, cantidad: i.cantidad, subtotal: 0 }));
            this._ponerDescuento(null);
            this._persistirCarrito();
            destino = 'carrito';
        } else if (this.ventasEnEspera.length < MAXIMO_EN_ESPERA) {
            const idEspera = (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
            this.ventasEnEspera.push({ id: idEspera, creadaEn: new Date().toISOString(), items });
            this._persistirEspera();
            destino = 'espera';
        } else {
            return { success: false, message: `Hay una venta en curso y ${MAXIMO_EN_ESPERA} en espera. Cobra o descarta una primero.` };
        }
        this.descartarVentaRechazada(id);
        return { success: true, destino };
    }

    /** Ventas guardadas en este dispositivo que el servidor aún no confirma */
    obtenerPendientesLocales() {
        const uid = window.currentUser?.uid;
        return uid ? leerLocal(CLAVE_PENDIENTES(uid), []) : [];
    }

    /**
     * Compara las ventas guardadas sin conexión con lo que dice el servidor.
     * Se llama en cada actualización de la escucha. Devuelve:
     *   sincronizadas → ya llegaron al servidor
     *   rechazadas    → desaparecieron sin llegar (el servidor las rechazó)
     * Una venta rechazada se avisa UNA vez y se retira del seguimiento.
     */
    conciliarPendientes(ventas, estado) {
        // Una venta dada por rechazada que al final sí llegó deja de ofrecerse
        // para recapturar: recapturarla la duplicaría
        if (estado && !estado.desdeCache) {
            const llegaron = this.obtenerVentasRechazadas().filter(r => ventas.some(v => v.id === r.id));
            llegaron.forEach(r => this.descartarVentaRechazada(r.id));
        }
        const registro = this.obtenerPendientesLocales();
        if (registro.length === 0 || !estado) return { sincronizadas: [], rechazadas: [] };

        const sincronizadas = [], rechazadas = [];
        for (const p of registro) {
            const enServidor = ventas.some(v => v.id === p.id);
            if (estado.idsPendientes?.includes(p.id) || this._envios.has(p.id)) continue; // sigue en cola
            if (enServidor && !estado.desdeCache) {
                sincronizadas.push(p);
            } else if (!enServidor && !estado.desdeCache && estado.pendientes === 0 &&
                       Date.now() - p.guardadaEn > GRACIA_SINCRONIZACION_MS) {
                rechazadas.push(p);
            }
        }
        this._quitarPendientes([...sincronizadas, ...rechazadas].map(p => p.id));
        rechazadas.forEach(p => this._guardarRechazada(p, 'No llegó al servidor'));
        return { sincronizadas, rechazadas };
    }

    /**
     * El lote guardado sin conexión fue rechazado al llegar al servidor.
     * Primero se comprueba que la venta no esté ya guardada por otro intento
     * (el mismo id): en ese caso no hay nada que lamentar.
     */
    async _alFallarSincronizacion(ventaRef, firma, ticket, error) {
        try {
            const snap = await ventaRef.get({ source: 'server' });
            if (snap.exists && snap.data().firma === firma) {
                this._quitarPendientes([ventaRef.id]);
                return;
            }
        } catch (_) { /* sin red de nuevo: se avisa igual */ }
        console.error(`[${codigoCompleto('VEN-004', error)}] Una venta sin conexión no se pudo sincronizar`, ticket, error);
        const registrada = this.obtenerPendientesLocales().find(p => p.id === ventaRef.id);
        if (registrada && (await this.reasignarVenta(registrada)).success) return;
        // La conciliación ya la dio por rechazada y la avisó: no se repite
        if (!registrada && this.obtenerVentasRechazadas().some(r => r.id === ventaRef.id)) return;
        const pendiente = registrada || { id: ventaRef.id, ticket, guardadaEn: Date.now() };
        this._guardarRechazada(pendiente, error?.code || error?.message);
        this._quitarPendientes([ventaRef.id]);
        window.appInstance?.notificarVentaNoSincronizada?.({ ...pendiente, id: ventaRef.id, ticket }, error);
    }

    /**
     * El lote previsto se agotó o caducó antes de sincronizar. La mercancía ya se
     * entregó, así que se registra en línea la MISMA venta (mismo id, fecha y
     * cobro) con los lotes vigentes que haya ahora. Si no alcanzan, la venta
     * queda en la lista de rechazadas para resolverla a mano.
     */
    async reasignarVenta({ id, venta, firma }) {
        if (!StorageManager.hayRed() || !venta?.items?.length || !firma) return { success: false };
        try {
            const items = venta.items.map(i => ({ ...i, producto: { ...i.producto } }));
            await this._guardarEnLinea({
                ventaRef: StorageManager.getDocRef(STORAGE_KEYS.VENTAS, id),
                items, total: venta.total, metodoPago: venta.metodoPago, usuario: venta.usuario, firma,
                consumo: this._consumoPorProducto(items),
                venta: { ...venta, items, sinConexion: true, reasignada: true }
            });
            this._quitarPendientes([id]);
            this.descartarVentaRechazada(id);
            return { success: true };
        } catch (error) {
            console.warn('No se pudo reasignar la venta a otros lotes', id, error?.message || error);
            return { success: false, message: error?.esNegocio ? error.message : undefined };
        }
    }

    // ─── DEVOLUCIONES (K-03) ─────────────────────────────────────────────

    /** Id para una devolución: se genera al abrir el formulario, así reintentar no duplica */
    nuevoIdOperacion() {
        return StorageManager.getDocRef(STORAGE_KEYS.VENTAS).id;
    }

    obtenerDevolucionesDe(ventaId) {
        return this.ventas.filter(v => esDevolucion(v) && v.ventaOriginalId === ventaId);
    }

    /**
     * Qué se puede devolver de una venta: un renglón por producto y lote, para
     * que la pieza regrese al lote del que salió. `maximo` es 0 cuando ya se
     * devolvió todo.
     */
    obtenerRenglonesDevolvibles(venta) {
        if (!venta || esDevolucion(venta)) return [];
        const devueltas = new Map();
        for (const dev of this.obtenerDevolucionesDe(venta.id)) {
            for (const item of dev.items || []) for (const l of item.lotes || []) {
                const llave = `${item.indiceOriginal}|${l.loteId}`;
                devueltas.set(llave, (devueltas.get(llave) || 0) + l.cantidad);
            }
        }
        return (venta.items || []).flatMap((item, indice) => (item.lotes || []).map(l => {
            const devuelta = devueltas.get(`${indice}|${l.loteId}`) || 0;
            return {
                indice, loteId: l.loteId, numero: l.numero, caducidad: l.caducidad,
                producto: item.producto,
                vendida:  l.cantidad,
                devuelta,
                maximo:   Math.max(0, l.cantidad - devuelta),
                precioUnitario: item.subtotal / item.cantidad
            };
        }));
    }

    /** Importe de devolver `cantidad` piezas de un renglón que ya tenía `antes` devueltas (respeta el descuento) */
    static importeDevolucion(item, cantidad, antes = 0) {
        const hasta = n => redondearMoneda(item.subtotal * n / item.cantidad);
        return redondearMoneda(hasta(antes + cantidad) - hasta(antes));
    }

    puedeDevolverse(venta) {
        return this.obtenerRenglonesDevolvibles(venta).some(r => r.maximo > 0);
    }

    /**
     * Registra una devolución ligada a una venta. No modifica la venta original.
     * Regresa las piezas a su lote, resta de reportes y de caja, y deja la auditoría en la
     * misma transacción. Requiere conexión.
     *
     * @param {string} ventaId
     * @param {Array<{indice:number, loteId:string, cantidad:number}>} lineas
     * @param {{idOperacion?: string, motivo?: string, reingresa?: boolean}} [opciones]
     *   reingresa: false = la pieza no regresa al inventario (abierta, dañada…)
     */
    async devolverVenta(ventaId, lineas, { idOperacion = null, motivo = '', reingresa = true } = {}) {
        const usuariosManager = window.appInstance?.usuariosManager;
        if (usuariosManager && !usuariosManager.tienePermiso('ventas_devolver')) {
            return { success: false, message: 'Tu perfil no tiene permiso para registrar devoluciones' };
        }
        if (!StorageManager.hayRed()) {
            return { success: false, message: 'Las devoluciones requieren conexión a internet. Inténtalo cuando vuelva la red.' };
        }
        if (this._devolviendo) {
            return { success: false, enProceso: true, message: 'Ya se está registrando una devolución' };
        }
        const pedidas = (Array.isArray(lineas) ? lineas : [])
            .map(l => ({ indice: Number(l.indice), loteId: l.loteId, cantidad: leerNumero(l.cantidad) }))
            .filter(l => Number.isInteger(l.indice) && l.cantidad > 0);
        if (pedidas.length === 0) {
            return { success: false, message: 'Selecciona al menos un producto a devolver' };
        }

        const usuarioActual = usuariosManager?.obtenerUsuarioActual?.();
        const usuario = usuarioActual
            ? { id: usuarioActual.id, nombre: usuarioActual.nombre, rol: usuarioActual.rol }
            : { id: 'system', nombre: 'Sistema', rol: 'sistema' };

        this._devolviendo = true;
        try {
            const devolucionRef = StorageManager.getDocRef(STORAGE_KEYS.VENTAS, idOperacion || undefined);
            const originalRef   = StorageManager.getDocRef(STORAGE_KEYS.VENTAS, ventaId);
            const controlRef    = StorageManager.getDocRef(COLECCION_DEVOLUCIONES, ventaId);
            const contadorRef   = StorageManager.getDocRef('contadores', 'ventas');
            const ticketBase    = this._ultimoTicketConocido();
            const motivoLimpio  = String(motivo ?? '').trim().slice(0, 200);

            const guardada = await StorageManager.transaccionDeLotes(async tx => {
                // Reintento de la misma operación: ya se guardó
                const previa = await tx.get(devolucionRef);
                if (previa.exists) return { ...previa.data(), repetida: true };

                const originalSnap = await tx.get(originalRef);
                if (!originalSnap.exists) throw errorNegocio('La venta ya no existe');
                const original = originalSnap.data();
                if (esDevolucion(original)) throw errorNegocio('No se puede devolver una devolución');

                const controlSnap = await tx.get(controlRef);
                const control  = controlSnap.exists ? controlSnap.data() : {};
                const devuelto = { ...(control.devuelto || {}) };        // por renglón de la venta
                const lotesDevueltos = { ...(control.lotes || {}) };     // por lote

                // ── Validar cada renglón contra lo que aún se puede devolver ──
                const renglones = new Map();   // índice → { item, cantidad, lotes }
                for (const { indice, loteId, cantidad } of pedidas) {
                    const item  = original.items?.[indice];
                    const parte = item?.lotes?.find(l => l.loteId === loteId);
                    if (!parte) throw errorNegocio('La venta cambió; vuelve a abrirla e inténtalo de nuevo.');
                    if (!Number.isInteger(cantidad)) {
                        throw errorNegocio(`La cantidad a devolver de "${item.producto.nombre}" debe ser un número entero`);
                    }
                    const vendidas = original.lotes?.[loteId] || 0;
                    const quedan   = Math.min(parte.cantidad, vendidas - (lotesDevueltos[loteId] || 0));
                    if (cantidad > quedan) {
                        throw errorNegocio(quedan <= 0
                            ? `"${item.producto.nombre}" ya fue devuelto por completo`
                            : `De "${item.producto.nombre}" solo se pueden devolver ${quedan} más`);
                    }
                    lotesDevueltos[loteId] = (lotesDevueltos[loteId] || 0) + cantidad;
                    const renglon = renglones.get(indice) || { indice, item, cantidad: 0, lotes: [] };
                    renglon.cantidad += cantidad;
                    renglon.lotes.push({ ...parte, cantidad });
                    renglones.set(indice, renglon);
                }

                // ── Cada pieza regresa al lote del que salió ──
                const reposicion = {};
                if (reingresa) {
                    for (const r of renglones.values()) {
                        for (const l of r.lotes) reposicion[l.loteId] = (reposicion[l.loteId] || 0) + l.cantidad;
                    }
                }
                const lecturas = [];
                for (const [loteId, cantidad] of Object.entries(reposicion)) {
                    const ref  = StorageManager.getDocRef(STORAGE_KEYS.LOTES, loteId);
                    const snap = await tx.get(ref);
                    if (!snap.exists) throw errorNegocio('El lote de un producto ya no existe. Registra la devolución sin regresarla al inventario.');
                    lecturas.push({ ref, disponible: (Number(snap.data().disponible) || 0) + cantidad });
                }
                const contador = await tx.get(contadorRef);

                // ── Documento de la devolución (importes positivos, total NEGATIVO) ──
                const items = [...renglones.values()].map(({ indice, item, cantidad, lotes }) => ({
                    producto: { ...item.producto }, cantidad, lotes, indiceOriginal: indice,
                    subtotal: VentasManager.importeDevolucion(item, cantidad, Number(devuelto[indice]) || 0)
                }));
                const importe = redondearMoneda(items.reduce((suma, i) => suma + i.subtotal, 0));

                const ultimo = contador.exists ? Number(contador.data().ultimoTicket) || 0 : 0;
                const numeroTicket = Math.max(ultimo, ticketBase) + 1;
                const ticketOriginal = Number.isInteger(original.numeroTicket)
                    ? original.numeroTicket
                    : (original.ticketProvisional || this.obtenerNumeroTicket({ ...original, id: ventaId }));

                const documento = {
                    tipo:            'devolucion',
                    ventaOriginalId: ventaId,
                    ticketOriginal,
                    items,
                    productoIds:     [...new Set(items.map(i => i.producto.id).filter(Boolean))],
                    lotes:           reposicion,
                    reingresa:       Boolean(reingresa),
                    total:           -importe,
                    fecha:           new Date().toISOString(),
                    dia:             Reloj.dia(),
                    usuario,
                    metodoPago:      original.metodoPago,
                    // Fiado: no hubo dinero de por medio; la devolución baja el saldo del cliente
                    pago:            original.metodoPago === 'fiado' ? 0 : -importe,
                    cambio:          0,
                    ...(original.cliente && { cliente: original.cliente }),
                    numeroTicket,
                    ...(motivoLimpio && { motivo: motivoLimpio })
                };

                // ── A partir de aquí solo escrituras ──
                const operacion = { tipo: STORAGE_KEYS.VENTAS, id: devolucionRef.id };
                lecturas.forEach(l => tx.update(l.ref, { disponible: l.disponible, operacion, updatedAt: StorageManager.marcaServidor() }));
                tx.set(devolucionRef, { ...documento, createdAt: StorageManager.marcaServidor(), updatedAt: StorageManager.marcaServidor() });
                tx.set(contadorRef, { ultimoTicket: numeroTicket, updatedAt: StorageManager.marcaServidor() }, { merge: true });
                const nuevoDevuelto = { ...devuelto };
                renglones.forEach(r => { nuevoDevuelto[r.indice] = (Number(devuelto[r.indice]) || 0) + r.cantidad; });
                tx.set(controlRef, {
                    ventaOriginalId: ventaId,
                    devuelto:        nuevoDevuelto,
                    lotes:           lotesDevueltos,
                    totalDevuelto:   redondearMoneda((Number(control.totalDevuelto) || 0) + importe),
                    updatedAt:       StorageManager.marcaServidor()
                });

                // ── Auditoría: dentro de la MISMA transacción (K-06) ──
                this._auditoria?.registrarEn(tx, 'VENTA_DEVOLUCION', {
                    ticket:         `#${numeroTicket}`,
                    ticketOriginal: `#${ticketOriginal}`,
                    importe:        `$${importe.toFixed(2)}`,
                    metodoPago:     original.metodoPago === 'tarjeta' ? 'Tarjeta (reembolso aparte)'
                                  : original.metodoPago === 'fiado'   ? `Fiado (baja el saldo de ${original.cliente?.nombre || 'el cliente'})` : 'Efectivo',
                    items:          items.map(i => `${i.producto.nombre} ×${i.cantidad} (${i.lotes.map(l => l.numero || 's/n').join(', ')})`).join(', ').slice(0, 1000),
                    inventario:     reingresa ? 'Regresó a su lote' : 'No regresó al inventario',
                    ...(motivoLimpio && { motivo: motivoLimpio })
                }, usuario);

                return documento;
            });

            return {
                success: true,
                devolucion: { ...guardada, id: devolucionRef.id },
                ticket: String(guardada.numeroTicket),
                reembolsoTarjeta: guardada.metodoPago === 'tarjeta'
            };
        } catch (error) {
            if (error.esNegocio) return { success: false, message: error.message };
            return {
                success: false,
                message: mensajeDeError('VEN-003', esErrorDeRed(error)
                    ? 'Se perdió la conexión. Revisa en Reportes si la devolución quedó registrada antes de repetirla.'
                    : 'No se pudo registrar la devolución. Verifica tu conexión e intenta de nuevo.', error)
            };
        } finally {
            this._devolviendo = false;
        }
    }

    // ─── TICKET ──────────────────────────────────────────────────────────

    generarTicket(venta, numeroTicket = this.obtenerNumeroTicket(venta)) {
        const fecha         = new Date(venta.fecha);
        const usuarioNombre = venta.usuario?.nombre || 'Sistema';
        const metodoPago    = venta.metodoPago === 'tarjeta'
            ? 'Tarjeta'
            : venta.metodoPago === 'fiado'
                ? `Fiado${venta.cliente?.nombre ? ` — ${venta.cliente.nombre}` : ''}`
                : 'Efectivo';
        const esDev         = esDevolucion(venta);

        const lineasProductos = venta.items.map(item => {
            const presentacion = item.producto.presentacion ? ` ${item.producto.presentacion}` : '';
            const lotes = (item.lotes || []).filter(l => l.numero).map(l => `\n  ${describirParte(l)}`).join('');
            const descuento = item.descuento ? `\n  Descuento: -$${item.descuento.toFixed(2)}` : '';
            return `${item.producto.nombre}${presentacion}
  Cantidad: ${item.cantidad} x $${item.producto.precioVenta.toFixed(2)}${descuento} = $${item.subtotal.toFixed(2)}${lotes}`;
        }).join('\n');

        if (esDev) {
            return `===== TICKET DE DEVOLUCIÓN =====
Fecha: ${fecha.toLocaleDateString()} ${fecha.toLocaleTimeString()}
Ticket #${numeroTicket}
Venta original: #${venta.ticketOriginal ?? '?'}
Atendido por: ${usuarioNombre}
Método de pago original: ${metodoPago}
${venta.motivo ? `Motivo: ${venta.motivo}\n` : ''}
PRODUCTOS DEVUELTOS:
${lineasProductos}

================================
TOTAL A DEVOLVER: $${Math.abs(venta.total).toFixed(2)}
${venta.metodoPago === 'tarjeta' ? 'El reembolso a tarjeta se hace en la terminal del banco.\n' : ''}${venta.metodoPago === 'fiado' ? 'No se entrega dinero: baja lo que el cliente debe.\n' : ''}================================
`;
        }

        return `======= TICKET DE VENTA =======
Fecha: ${fecha.toLocaleDateString()} ${fecha.toLocaleTimeString()}
Ticket #${numeroTicket}${venta.ticketProvisional ? ' (provisional, venta sin conexión)' : ''}
Atendido por: ${usuarioNombre}
Método de pago: ${metodoPago}

PRODUCTOS:
${lineasProductos}

================================
${venta.descuento ? `DESCUENTO: -$${venta.descuento.toFixed(2)}\n` : ''}TOTAL: $${venta.total.toFixed(2)}
${venta.metodoPago === 'fiado'
    ? `A CRÉDITO: se anota a ${venta.cliente?.nombre || 'el cliente'}`
    : `PAGO: $${(venta.pago ?? venta.total).toFixed(2)}\nCAMBIO: $${(venta.cambio ?? 0).toFixed(2)}`}
================================

¡Gracias por su compra!
`;
    }

    descargarTicket(venta, numeroTicket = this.obtenerNumeroTicket(venta)) {
        const contenido     = this.generarTicket(venta, numeroTicket);
        const fecha         = new Date(venta.fecha);
        const nombreArchivo = `TICKET_${numeroTicket}_${fecha.getDate()}-${fecha.getMonth()+1}-${fecha.getFullYear()}_${fecha.getHours()}-${fecha.getMinutes()}.txt`;

        descargarArchivoTexto(contenido, nombreArchivo);

        this._auditoria?.registrar('VENTA_TICKET_DESCARGADO', {
            ticket: `#${numeroTicket}`,
            total:  `$${Math.abs(venta.total).toFixed(2)}`
        });
    }
}
