// productos.js - Catálogo de productos de la farmacia con Firestore.
//
// Es un catálogo comercial, no una base de información médica. El documento del
// producto NO guarda existencias: `stock` y los demás totales que ve el resto de
// la aplicación se calculan aquí con sus lotes (inventario.js). `stock` es
// siempre lo que se puede vender hoy: no cuenta lotes caducados ni retirados.

import { StorageManager, STORAGE_KEYS } from './storage.js';
import { descargarArchivoTexto, descargarCSV } from './descargas.js';
import {
    codigoInternoDesdeSecuencia, esEAN13Valido, generarPlantillaEtiquetas, MAXIMO_SECUENCIA,
    PREFIJO_REGISTRO, PREFIJO_NUEVOS
} from './codigos.js';
import {
    leerNumero, leerClave, errorNegocio, resultadoError, sinDuplicar, stockVisible,
    exigirAutorizacion, aCSV, sinAcentos
} from './util.js';
import { LIMITES, exigirLargo, exigirTope } from './limites.js';
import { buscarProductos } from './busqueda.js';
import { formatearCaducidad } from './lotes.js';

// Colección índice: clavesProducto/{clave} → { productoId }. Permite validar
// dentro de una transacción que dos dispositivos no registren la misma clave.
const INDICE_CLAVES = 'clavesProducto';

// Contador de los códigos internos de 13 dígitos (UX-07) y bitácora de entradas
const COLECCION_CONTADORES = 'contadores';
const DOC_CONTADOR_CODIGOS = 'codigosInternos';   // serie 2: asignados al registrar un producto
const DOC_CONTADOR_NUEVOS  = 'codigosNuevos';     // serie 3: «Crear códigos nuevos» para etiquetas
const INTENTOS_CODIGO      = 50;

const esVacio = (v) => v === undefined || v === null || String(v).trim() === '';

/** Condición de venta: qué debe revisar quien atiende antes de entregar */
export const CONDICIONES_VENTA = {
    libre:       { etiqueta: 'Venta libre',            corto: 'Libre' },
    receta:      { etiqueta: 'Requiere receta',        corto: 'Receta' },
    antibiotico: { etiqueta: 'Antibiótico con receta', corto: 'Antibiótico' },
    controlado:  { etiqueta: 'Controlado (fracción I, II o III)', corto: 'Controlado' }
};

export const CONSERVACION = {
    ambiente:      'Temperatura ambiente',
    refrigeracion: 'Refrigeración (2 a 8 °C)',
    especial:      'Otra condición (ver notas)'
};

export const UNIDADES_VENTA = ['Pieza', 'Caja', 'Frasco', 'Tubo', 'Sobre', 'Ampolleta', 'Blíster', 'Tableta', 'Bolsa', 'Paquete'];

/** Textos del producto: campo → [tope, etiqueta] */
const TEXTOS = {
    nombre:        [LIMITES.nombreProducto, 'El nombre'],
    generico:      [LIMITES.generico, 'El genérico o principio activo'],
    codigoInterno: [LIMITES.codigoInterno, 'El código interno'],
    categoria:     [LIMITES.categoria, 'La categoría'],
    presentacion:  [LIMITES.presentacion, 'La presentación'],
    concentracion: [LIMITES.concentracion, 'La concentración'],
    unidad:        [LIMITES.unidad, 'La unidad de venta'],
    proveedorId:     [128, 'El proveedor'],
    proveedorNombre: [LIMITES.nombreProveedor, 'El proveedor'],
    notas:         [LIMITES.notas, 'Las notas']
};

/** Valor de un campo para comparar: ausente y vacío son lo mismo */
const valorDe = (obj, campo) => campo === 'stockMinimo' ? (obj?.[campo] ?? null)
    : campo === 'sinCaducidad' ? obj?.[campo] === true
    : campo === 'condicion' ? (obj?.[campo] || 'libre')
    : campo === 'conservacion' ? (obj?.[campo] || 'ambiente')
    : campo === 'nombre' || !(campo in TEXTOS) ? obj?.[campo]
    : (obj?.[campo] ?? '');

/** Campo opcional vacío → 0 (el costo inicial no es obligatorio) */
const opcionalONulo = (v) => esVacio(v) ? 0 : v;

const ETIQUETAS_CAMPO = {
    clave: 'código de barras', nombre: 'nombre', generico: 'genérico', codigoInterno: 'código interno',
    categoria: 'categoría', presentacion: 'presentación', concentracion: 'concentración', unidad: 'unidad de venta',
    precioCompra: 'precio de compra', precioVenta: 'precio de venta', stockMinimo: 'mínimo',
    condicion: 'condición de venta', conservacion: 'forma de conservación', sinCaducidad: 'control de caducidad',
    proveedorId: 'proveedor', proveedorNombre: 'proveedor', notas: 'texto de las notas'
};

/** Campos de dinero: cambiarlos (o borrar un producto) exige la autorización de NIP (K-05) */
const CAMPOS_PRECIO = ['precioCompra', 'precioVenta'];

/** Documento índice de un código interno (convive con los de código de barras) */
const claveIndiceInterno = codigo => `ci-${encodeURIComponent(sinAcentos(codigo))}`;

/** ¿Una referencia guardada (catálogo, lista o pedido) apunta a este producto? */
export function referenciaApuntaA(ref, producto) {
    return ref.productoId
        ? ref.productoId === producto.id
        : Number(ref.productoClave) === Number(producto.clave);
}

/** Valida y convierte SOLO los campos presentes en `datos` */
function convertirCampos(datos) {
    const campos = {};
    if (datos.clave !== undefined) {
        const clave = leerClave(datos.clave);
        if (clave === null || String(clave).length > LIMITES.digitosClave) {
            throw errorNegocio(`El código de barras debe tener solo números (máximo ${LIMITES.digitosClave} dígitos)`);
        }
        campos.clave = clave;
    }
    for (const campo of Object.keys(TEXTOS)) {
        if (datos[campo] !== undefined) campos[campo] = String(datos[campo] ?? '').trim().replace(/[^\S\n]+/g, ' ');
    }
    if (datos.condicion !== undefined)    campos.condicion = String(datos.condicion || 'libre');
    if (datos.conservacion !== undefined) campos.conservacion = String(datos.conservacion || 'ambiente');
    if (datos.sinCaducidad !== undefined) campos.sinCaducidad = datos.sinCaducidad === true || datos.sinCaducidad === 'true';
    for (const campo of ['precioCompra', 'precioVenta']) {
        if (datos[campo] !== undefined) campos[campo] = leerNumero(datos[campo]);
    }
    if (datos.stockMinimo !== undefined) {
        // Opcional: vacío = sin mínimo propio (se calcula con las ventas)
        campos.stockMinimo = esVacio(datos.stockMinimo) ? null : leerNumero(datos.stockMinimo);
    }
    return campos;
}

/**
 * Reglas de negocio. `revisar` indica qué campos se validan: al editar solo se
 * validan los modificados, para no bloquear la corrección de registros antiguos.
 */
function validarProducto(p, revisar) {
    if (revisar.includes('nombre') && !p.nombre) throw errorNegocio('El nombre comercial es obligatorio');
    for (const [campo, [tope, etiqueta]] of Object.entries(TEXTOS)) {
        if (revisar.includes(campo)) exigirLargo(p[campo], tope, etiqueta);
    }
    if (revisar.includes('condicion') && !Object.hasOwn(CONDICIONES_VENTA, p.condicion)) throw errorNegocio('Elige una condición de venta de la lista');
    if (revisar.includes('conservacion') && !Object.hasOwn(CONSERVACION, p.conservacion)) throw errorNegocio('Elige una forma de conservación de la lista');
    if (revisar.includes('sinCaducidad') && p.sinCaducidad && p.condicion !== 'libre') {
        throw errorNegocio('Un medicamento con receta siempre lleva control de caducidad');
    }
    if (revisar.includes('precioCompra')) {
        exigirTope(p.precioCompra, LIMITES.precio, 'El precio de compra');
        if (!(p.precioCompra >= 0)) throw errorNegocio('El precio de compra debe ser un número mayor o igual a 0');
    }
    if (revisar.includes('precioVenta')) {
        exigirTope(p.precioVenta, LIMITES.precio, 'El precio de venta');
        if (!(p.precioVenta >= 0)) throw errorNegocio('El precio de venta debe ser un número mayor o igual a 0');
    }
    if (revisar.includes('stockMinimo') && p.stockMinimo !== null && p.stockMinimo !== undefined) {
        exigirTope(p.stockMinimo, LIMITES.cantidad, 'El mínimo');
        if (!Number.isInteger(p.stockMinimo) || p.stockMinimo < 0) throw errorNegocio('El mínimo debe ser un número entero, 0 o más');
    }
}

export class ProductosManager {
    constructor() {
        this._documentos = [];     // productos como están guardados
        this._vista      = null;   // productos con sus existencias ya calculadas
        this._diaVista   = null;
        this._inventario = null;
        this.unsubscribe = null;
        // Referencia al manager de auditoría (se inyecta desde app.js)
        this._auditoria = null;
        this._enCurso   = new Set();
    }

    // Permite inyectar el AuditoriaManager después de construir
    setAuditoriaManager(mgr) { this._auditoria = mgr; }

    setInventarioManager(mgr) { this._inventario = mgr; mgr.setProductosManager(this); }

    // ─── EXISTENCIAS CALCULADAS ───────────────────────────────────────────

    /**
     * Productos con sus existencias:
     *   stock           lo que se puede vender hoy
     *   stockTotal      todo lo que hay en la farmacia, vendible o no
     *   stockCaducado, stockApartado, proximaCaducidad, valorCosto
     * Se recalcula cuando cambian los lotes y al cambiar de día: un lote deja de
     * ser vendible a medianoche aunque nadie toque la pantalla.
     */
    get productos() {
        const hoy = this._inventario?.hoy() ?? null;
        if (!this._vista || this._diaVista !== hoy) {
            this._diaVista = hoy;
            this._vista = this._documentos.map(p => {
                const e = this._inventario?.resumenDe(p.id);
                return {
                    ...p,
                    stock: e?.vendible ?? 0, stockTotal: e?.total ?? 0,
                    stockCaducado: e?.caducado ?? 0, stockApartado: e?.apartado ?? 0,
                    proximaCaducidad: e?.proximaCaducidad ?? '', valorCosto: e?.valorCosto ?? 0
                };
            });
        }
        return this._vista;
    }

    set productos(lista) { this._documentos = lista; this._vista = null; }

    /** Los lotes cambiaron: hay que volver a sumar */
    invalidarExistencias() { this._vista = null; }

    /**
     * Empieza a escuchar productos. La primera carga ES la lectura inicial: la
     * promesa se cumple cuando llegó.
     */
    iniciarEscucha(callback) {
        // Sincronización incremental: solo se cobran los productos que cambiaron
        // (los borrados llegan por su marca en 'eliminados')
        const prod = StorageManager.escuchar(STORAGE_KEYS.PRODUCTOS, (productos) => {
            this.productos = productos;
            if (callback) callback(this.productos);
        }, { incremental: STORAGE_KEYS.PRODUCTOS, borrables: true });
        this.unsubscribe = prod.detener;
        return prod.primera.then(() => this.productos);
    }

    detenerEscucha() {
        if (this.unsubscribe) {
            this.unsubscribe();
        }
    }

    obtenerTodos()        { return this.productos; }
    obtenerPorClave(clave){ const n = leerClave(clave); return n === null ? undefined : this.productos.find(p => p.clave === n); }
    obtenerPorId(id)      { return this.productos.find(p => p.id === id); }

    /**
     * Resuelve una referencia { productoId?, productoClave }. Si tiene id se usa
     * SOLO el id: así, reutilizar la clave de un producto eliminado no hace que
     * catálogos o pedidos antiguos apunten al producto nuevo.
     */
    obtenerPorReferencia(ref) {
        return ref.productoId ? this.obtenerPorId(ref.productoId) : this.obtenerPorClave(ref.productoClave);
    }

    existeClave(clave, excluirId = null) {
        const n = leerClave(clave);
        return this.productos.some(p => p.clave === n && p.id !== excluirId);
    }

    /** Aviso de clave repetida: dice QUÉ producto la usa, para encontrarlo */
    _mensajeClaveEnUso(clave, nombre) {
        return `El código ${clave} ya lo usa "${nombre}". Escribe otro o déjalo vacío para que se asigne uno.`;
    }

    /** Dentro de una transacción: falla si otro producto existente ya usa la clave */
    async _comprobarClaveLibre(tx, clave, productoId) {
        const indiceRef  = StorageManager.getDocRef(INDICE_CLAVES, clave);
        const indiceSnap = await tx.get(indiceRef);
        if (indiceSnap.exists && indiceSnap.data().productoId !== productoId) {
            const otro = await tx.get(StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, indiceSnap.data().productoId));
            if (otro.exists && otro.data().clave === clave) {
                throw errorNegocio(this._mensajeClaveEnUso(clave, otro.data().nombre), { claveEnUso: true });
            }
        }
        return indiceRef;
    }

    // ─── CÓDIGO INTERNO DE LA FARMACIA (texto opcional) ───────────────────

    _exigirInternoLibre(codigo, productoId = null) {
        const otro = codigo && this.productos.find(p => p.id !== productoId && sinAcentos(p.codigoInterno) === sinAcentos(codigo));
        if (otro) throw errorNegocio(`El código interno ${codigo} ya lo usa "${otro.nombre}". Escribe otro.`);
    }

    /** Dentro de una transacción: referencia del índice, comprobando que nadie más lo tenga */
    async _indiceInternoLibre(tx, codigo, productoId) {
        const ref  = StorageManager.getDocRef(INDICE_CLAVES, claveIndiceInterno(codigo));
        const snap = await tx.get(ref);
        if (snap.exists && snap.data().productoId !== productoId) {
            const otro = await tx.get(StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, snap.data().productoId));
            if (otro.exists && sinAcentos(otro.data().codigoInterno) === sinAcentos(codigo)) {
                throw errorNegocio(`El código interno ${codigo} ya lo usa "${otro.data().nombre}". Escribe otro.`);
            }
        }
        return ref;
    }

    // ─── CÓDIGOS INTERNOS DE 13 DÍGITOS (UX-07) ───────────────────────────

    /**
     * Dentro de una transacción: toma el siguiente código interno libre. SOLO
     * LEE; quien llama escribe `contadorRef` con `{ siguiente: siguiente + 1 }`
     * y el índice de la clave.
     */
    async _tomarCodigoInterno(tx) {
        const contadorRef = StorageManager.getDocRef(COLECCION_CONTADORES, DOC_CONTADOR_CODIGOS);
        const contadorSnap = await tx.get(contadorRef);
        let siguiente = contadorSnap.exists ? Number(contadorSnap.data().siguiente) || 1 : 1;

        for (let intento = 0; intento < INTENTOS_CODIGO; intento++, siguiente++) {
            if (siguiente > MAXIMO_SECUENCIA) break;
            const clave     = Number(codigoInternoDesdeSecuencia(siguiente, PREFIJO_REGISTRO));
            const indiceRef = StorageManager.getDocRef(INDICE_CLAVES, clave);
            const indice    = await tx.get(indiceRef);
            // Un código ya registrado a mano se salta
            if (!indice.exists) return { clave, indiceRef, contadorRef, siguiente };
        }
        throw errorNegocio('No se pudo asignar un código interno. Inténtalo de nuevo.');
    }

    /**
     * Reserva `cantidad` códigos nuevos (para imprimir etiquetas antes de que
     * existan los productos). Son de la serie 3, con contador propio: no se
     * mezclan con los que el sistema asigna solo al registrar (serie 2) ni
     * otras reservas los repiten.
     * @returns {Promise<{success: boolean, codigos?: string[], message?: string}>}
     */
    async reservarCodigos(cantidad) {
        const n = Number(cantidad);
        if (!Number.isInteger(n) || n < 1 || n > 500) {
            return { success: false, message: 'Pide entre 1 y 500 códigos' };
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return { success: false, message: 'Para crear códigos nuevos necesitas conexión a internet (así no se repiten entre equipos).' };
        }
        return sinDuplicar(this._enCurso, 'reservar-codigos', async () => {
            try {
                const codigos = await StorageManager.runTransaction(async tx => {
                    const contadorRef = StorageManager.getDocRef(COLECCION_CONTADORES, DOC_CONTADOR_NUEVOS);
                    const snap = await tx.get(contadorRef);
                    let siguiente = snap.exists ? Number(snap.data().siguiente) || 1 : 1;
                    if (siguiente + n - 1 > MAXIMO_SECUENCIA) throw errorNegocio('Se agotó la serie de códigos internos');
                    const lista = [];
                    for (let i = 0; i < n; i++) lista.push(codigoInternoDesdeSecuencia(siguiente + i, PREFIJO_NUEVOS));
                    tx.set(contadorRef, { siguiente: siguiente + n });
                    this._auditoria?.registrarEn(tx, 'CODIGOS_GENERADOS', {
                        cantidad: n, primero: lista[0], ultimo: lista[lista.length - 1]
                    });
                    return lista;
                });
                return { success: true, codigos };
            } catch (error) {
                return resultadoError(error, 'Error al crear los códigos', 'PRD-001');
            }
        });
    }

    /**
     * Hoja de etiquetas (HTML imprimible) con el código de barras y el número
     * de los productos que tienen un código EAN-13 válido.
     * @param {Array<object>} [productos]  por defecto, todos los del inventario
     */
    generarEtiquetasProductos(productos = this.productos) {
        // La clave es numérica: un UPC-A de 12 dígitos equivale a un EAN-13 que empieza con 0
        const renglones = productos
            .filter(p => /^\d{12,13}$/.test(String(p.clave)))
            .map(p => ({
                codigo: String(p.clave).padStart(13, '0'),
                nombre: p.nombre,
                precio: p.precioVenta
            }));
        return generarPlantillaEtiquetas(
            renglones.filter(r => esEAN13Valido(r.codigo)),
            { titulo: 'Etiquetas de productos' }
        );
    }

    /** Hoja de etiquetas para una lista de códigos recién creados */
    generarEtiquetasCodigos(codigos) {
        return generarPlantillaEtiquetas(
            codigos.map(codigo => ({ codigo })),
            { titulo: 'Códigos nuevos para etiquetar', columnas: 4 }
        );
    }

    /**
     * Da de alta un producto. Si trae existencias, crea también su primer lote en
     * la misma operación.
     * @param {object} producto  campos del catálogo y, opcionales,
     *   { stock, lote, caducidad }  existencias iniciales
     */
    async agregar(producto) {
        let nuevoProducto, inicial = null;
        const ref = StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS);
        try {
            // Solo el nombre y el precio de venta son obligatorios. Sin clave se
            // asigna un código interno de 13 dígitos al guardar.
            const textos = Object.fromEntries(Object.keys(TEXTOS).map(c => [c, producto[c] ?? '']));
            nuevoProducto = convertirCampos({
                ...textos,
                ...(esVacio(producto.clave) ? {} : { clave: producto.clave }),
                precioCompra: opcionalONulo(producto.precioCompra),
                precioVenta:  producto.precioVenta ?? '',
                stockMinimo:  producto.stockMinimo ?? '',
                condicion:    producto.condicion ?? 'libre',
                conservacion: producto.conservacion ?? 'ambiente',
                sinCaducidad: producto.sinCaducidad ?? false
            });
            validarProducto(nuevoProducto, Object.keys(nuevoProducto));
            this._exigirInternoLibre(nuevoProducto.codigoInterno);
            const cantidad = esVacio(producto.stock) ? 0 : leerNumero(producto.stock);
            if (cantidad !== 0) {
                inicial = this._inventario.validarEntrada({ ...nuevoProducto, id: ref.id }, {
                    cantidad, numero: producto.lote, caducidad: producto.caducidad, costo: nuevoProducto.precioCompra
                });
            }
        } catch (error) {
            return resultadoError(error, 'Error al registrar producto', 'PRD-002');
        }

        const claveAutomatica = nuevoProducto.clave === undefined;
        if (!claveAutomatica && this.existeClave(nuevoProducto.clave)) {
            const otro = this.obtenerPorClave(nuevoProducto.clave);
            return { success: false, claveEnUso: true, message: this._mensajeClaveEnUso(otro.clave, otro.nombre) };
        }

        // Lo que quedó vacío no se guarda
        for (const [campo, valor] of Object.entries(nuevoProducto)) {
            if (valor === null || valor === '' || (campo === 'sinCaducidad' && !valor)) delete nuevoProducto[campo];
        }

        return sinDuplicar(this._enCurso, `crear:${claveAutomatica ? 'auto:' + sinAcentos(nuevoProducto.nombre) : nuevoProducto.clave}`, async () => {
            try {
                let claveFinal = nuevoProducto.clave;
                await StorageManager.transaccionDeLotes(async tx => {
                    // ── Lecturas ──
                    let indiceRef, contadorRef = null, siguiente = null;
                    if (claveAutomatica) {
                        ({ clave: claveFinal, indiceRef, contadorRef, siguiente } = await this._tomarCodigoInterno(tx));
                    } else {
                        claveFinal = nuevoProducto.clave;
                        indiceRef  = await this._comprobarClaveLibre(tx, claveFinal, ref.id);
                    }
                    const internoRef = nuevoProducto.codigoInterno
                        ? await this._indiceInternoLibre(tx, nuevoProducto.codigoInterno, ref.id) : null;
                    const escribirEntrada = inicial ? await this._inventario.prepararEntrada(
                        tx, [{ ...inicial, clave: claveFinal }], {
                            motivo: 'Existencias al dar de alta',
                            proveedorId: nuevoProducto.proveedorId || null, proveedorNombre: nuevoProducto.proveedorNombre || null
                        }) : null;

                    // ── Escrituras ──
                    if (contadorRef) tx.set(contadorRef, { siguiente: siguiente + 1 });
                    tx.set(ref, {
                        ...nuevoProducto,
                        clave: claveFinal,
                        createdAt: StorageManager.marcaServidor(),
                        updatedAt: StorageManager.marcaServidor()
                    });
                    tx.set(indiceRef, { productoId: ref.id });
                    if (internoRef) tx.set(internoRef, { productoId: ref.id });
                    escribirEntrada?.();

                    // ── Auditoría: dentro de la MISMA transacción (K-06) ──
                    this._auditoria?.registrarEn(tx, 'PRODUCTO_CREAR', {
                        clave:        claveFinal,
                        nombre:       nuevoProducto.nombre,
                        precioCompra: `$${nuevoProducto.precioCompra.toFixed(2)}`,
                        precioVenta:  `$${nuevoProducto.precioVenta.toFixed(2)}`,
                        condicion:    CONDICIONES_VENTA[nuevoProducto.condicion].etiqueta,
                        existencias:  inicial ? `${inicial.cantidad} (lote ${inicial.numero || 's/n'}, ${formatearCaducidad(inicial.caducidad)})` : '0'
                    });
                });
                return {
                    success: true, message: 'Producto registrado exitosamente',
                    id: ref.id, clave: claveFinal, claveAutomatica
                };
            } catch (error) {
                if (error?.claveEnUso) return { success: false, claveEnUso: true, message: error.message };
                return resultadoError(error, 'Error al registrar producto', 'PRD-002');
            }
        });
    }

    /**
     * Actualiza un producto escribiendo SOLO lo que el usuario modificó.
     *
     * @param {string} productoId
     * @param {object} datos      valores del formulario
     * @param {object} [original] copia del producto tal como estaba al ABRIR el
     *   formulario. Si en el servidor cambió un campo que el usuario también
     *   modificó (ej. otro equipo cambió el precio), se rechaza. Las existencias
     *   no se editan aquí: cambian con entradas, ventas, bajas y ajustes por lote.
     */
    async actualizar(productoId, datos, original = null) {
        const base = original || this.obtenerPorId(productoId);
        if (!base) {
            return { success: false, message: 'Producto no encontrado' };
        }

        let cambiosPedidos;
        try {
            const campos = convertirCampos(datos);
            cambiosPedidos = Object.fromEntries(Object.entries(campos).filter(([k, v]) =>
                v !== valorDe(base, k)
            ));
            if (cambiosPedidos.codigoInterno) this._exigirInternoLibre(cambiosPedidos.codigoInterno, productoId);
        } catch (error) {
            return resultadoError(error, 'Error al actualizar producto', 'PRD-003');
        }

        if (Object.keys(cambiosPedidos).length === 0) {
            return { success: true, message: 'Sin cambios que guardar' };
        }

        const claveNueva = cambiosPedidos.clave;
        if (claveNueva !== undefined && this.existeClave(claveNueva, productoId)) {
            const otro = this.obtenerPorClave(claveNueva);
            return { success: false, claveEnUso: true, message: `El código ${claveNueva} ya lo usa "${otro.nombre}". Escribe otro.` };
        }

        // Cambiar un precio exige la autorización del servidor (también lo exigen las reglas)
        if (CAMPOS_PRECIO.some(c => cambiosPedidos[c] !== undefined)) {
            const denegado = await exigirAutorizacion('editarProductos', 'cambiar precios');
            if (denegado) return denegado;
        }

        return sinDuplicar(this._enCurso, `editar:${productoId}`, async () => {
            try {
                // Si cambia la clave hay que actualizar las referencias guardadas
                const dependencias = claveNueva !== undefined
                    ? await this._buscarDependencias({ ...base, id: productoId })
                    : { proveedores: [], pedidos: [] };

                const ref = StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, productoId);
                await StorageManager.runTransaction(async tx => {
                    const snap = await tx.get(ref);
                    if (!snap.exists) throw errorNegocio('El producto ya no existe');
                    const actual = snap.data();

                    for (const [campo, valor] of Object.entries(cambiosPedidos)) {
                        const deBase   = valorDe(base, campo);
                        const deServer = valorDe(actual, campo);
                        if (deServer !== deBase && deServer !== valor) {
                            throw errorNegocio(
                                `El ${ETIQUETAS_CAMPO[campo]} cambió mientras editabas (ahora es ${actual[campo]}). ` +
                                'Cierra el formulario, vuelve a abrirlo y repite el cambio.'
                            );
                        }
                    }

                    const resultado = { ...actual, condicion: valorDe(actual, 'condicion'), ...cambiosPedidos };
                    validarProducto(resultado, Object.keys(cambiosPedidos));

                    const escritura = { ...cambiosPedidos, updatedAt: StorageManager.marcaServidor() };
                    let indiceNuevo = null, indiceViejo = null, borrarIndiceViejo = false;
                    let referencias = [];
                    if (claveNueva !== undefined) {
                        indiceNuevo = await this._comprobarClaveLibre(tx, claveNueva, productoId);
                        indiceViejo = StorageManager.getDocRef(INDICE_CLAVES, actual.clave);
                        const viejoSnap = await tx.get(indiceViejo);
                        borrarIndiceViejo = viejoSnap.exists && viejoSnap.data().productoId === productoId;
                        referencias = await this._prepararReferencias(
                            tx, dependencias, { ...actual, id: productoId }, claveNueva);
                    }

                    const internoAntes = sinAcentos(actual.codigoInterno), internoNuevo = cambiosPedidos.codigoInterno;
                    const internoRef = internoNuevo ? await this._indiceInternoLibre(tx, internoNuevo, productoId) : null;

                    // ── A partir de aquí solo escrituras ──
                    tx.update(ref, escritura);
                    if (internoNuevo !== undefined && internoAntes && internoAntes !== sinAcentos(internoNuevo)) {
                        tx.delete(StorageManager.getDocRef(INDICE_CLAVES, claveIndiceInterno(internoAntes)));
                    }
                    if (internoRef) tx.set(internoRef, { productoId });
                    if (indiceNuevo) {
                        if (borrarIndiceViejo) tx.delete(indiceViejo);
                        tx.set(indiceNuevo, { productoId });
                        referencias.forEach(r => tx.update(r.ref, r.datos));
                    }

                    // ── Auditoría: dentro de la MISMA transacción (K-06) ──
                    const { tipo, detalles } = this._detallesEdicion(actual, { ...actual, ...escritura }, cambiosPedidos);
                    this._auditoria?.registrarEn(tx, tipo, detalles);
                });

                return { success: true, message: 'Producto actualizado' };
            } catch (error) {
                return resultadoError(error, 'Error al actualizar producto', 'PRD-003');
            }
        });
    }

    /** Tipo y detalles del registro de auditoría de una edición */
    _detallesEdicion(antes, despues, cambiosPedidos) {
        const dinero = v => `$${(Number(v) || 0).toFixed(2)}`;
        const cambios = {};
        for (const campo of Object.keys(cambiosPedidos)) {
            const esPrecio = campo === 'precioVenta' || campo === 'precioCompra';
            cambios[`${campo}Antes`]   = esPrecio ? dinero(antes[campo])   : `${antes[campo] ?? '-'}`;
            cambios[`${campo}Despues`] = esPrecio ? dinero(despues[campo]) : `${despues[campo] ?? '-'}`;
        }

        // Decidir tipo específico según qué cambió
        let tipo = 'PRODUCTO_EDITAR';
        if (cambios.precioVentaAntes || cambios.precioCompraAntes) tipo = 'PRODUCTO_EDITAR_PRECIO';

        return { tipo, detalles: { clave: antes.clave, nombre: antes.nombre, ...cambios } };
    }

    // ─── DEPENDENCIAS (catálogos, listas frecuentes y pedidos pendientes) ───

    async _buscarDependencias(producto) {
        const [proveedores, pendientes] = await Promise.all([
            StorageManager.loadAll(STORAGE_KEYS.PROVEEDORES),
            StorageManager.queryWhere(STORAGE_KEYS.PEDIDOS, 'completado', false)
        ]);
        const apunta = r => referenciaApuntaA(r, producto);
        return {
            proveedores: proveedores.filter(p =>
                (p.productosAsociados || []).some(apunta) ||
                (p.listasFrecuentes || []).some(l => (l.items || []).some(apunta))),
            pedidos: pendientes.filter(p => (p.items || []).some(apunta))
        };
    }

    /**
     * Lee dentro de la transacción los documentos dependientes y calcula cómo
     * deben quedar: cada referencia queda ligada al id del producto y con su
     * clave vigente. No borra ninguna entrada.
     */
    async _prepararReferencias(tx, dependencias, producto, clave) {
        const sellar = r => referenciaApuntaA(r, producto)
            ? { ...r, productoId: producto.id, productoClave: clave }
            : r;
        const escrituras = [];

        for (const { id } of dependencias.proveedores) {
            const ref  = StorageManager.getDocRef(STORAGE_KEYS.PROVEEDORES, id);
            const snap = await tx.get(ref);
            if (!snap.exists) continue;
            const datos = snap.data();
            escrituras.push({ ref, datos: {
                productosAsociados: (datos.productosAsociados || []).map(sellar),
                listasFrecuentes:   (datos.listasFrecuentes || []).map(l => ({ ...l, items: (l.items || []).map(sellar) })),
                updatedAt:          StorageManager.marcaServidor()
            } });
        }

        for (const { id } of dependencias.pedidos) {
            const ref  = StorageManager.getDocRef(STORAGE_KEYS.PEDIDOS, id);
            const snap = await tx.get(ref);
            if (!snap.exists || snap.data().completado) continue; // el historial no se toca
            escrituras.push({ ref, datos: {
                items:     (snap.data().items || []).map(sellar),
                updatedAt: StorageManager.marcaServidor()
            } });
        }
        return escrituras;
    }

    // ─── LLEGÓ MERCANCÍA (UX-06) ───────────────────────────────────────────

    /**
     * Registra la entrada de mercancía sin crear un pedido: cada renglón crea su
     * lote (o suma al que ya existe) en UNA transacción y, si se pide, actualiza
     * el costo del producto.
     *
     * @param {Array<{productoId: string, cantidad: number|string, lote: string, caducidad: string,
     *                costo?: number|string|null, actualizarCosto?: boolean}>} lineas
     * @param {{proveedorId?: string|null, proveedorNombre?: string|null}} [opciones]
     */
    async registrarLlegada(lineas, { proveedorId = null, proveedorNombre = null } = {}) {
        if (!Array.isArray(lineas) || lineas.length === 0) {
            return { success: false, message: 'Agrega al menos un producto' };
        }

        const entradas = [], costosNuevos = new Map();
        try {
            for (const l of lineas) {
                const producto = this.obtenerPorId(l.productoId);
                if (!producto) throw errorNegocio('Un producto de la lista ya no existe');
                const entrada = this._inventario.validarEntrada(producto, {
                    cantidad: l.cantidad, numero: l.lote, caducidad: l.caducidad, costo: l.costo
                });
                entradas.push(entrada);
                if (l.actualizarCosto === true && !esVacio(l.costo) && entrada.costo !== producto.precioCompra) {
                    costosNuevos.set(producto.id, entrada.costo);
                }
            }
        } catch (error) {
            return resultadoError(error, 'Error al registrar la mercancía', 'PRD-004');
        }

        // Cambiar un costo es cambiar un precio: exige la autorización de NIP
        if (costosNuevos.size > 0) {
            const denegado = await exigirAutorizacion('editarProductos', 'actualizar costos');
            if (denegado) return denegado;
        }

        return sinDuplicar(this._enCurso, 'llegada-mercancia', async () => {
            try {
                const movimiento = await StorageManager.transaccionDeLotes(async tx => {
                    // ── Lecturas ──
                    const productos = [];
                    for (const id of new Set(entradas.map(e => e.productoId))) {
                        const ref  = StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, id);
                        const snap = await tx.get(ref);
                        if (!snap.exists) throw errorNegocio('Un producto de la lista ya no existe');
                        productos.push({ id, ref, actual: snap.data() });
                    }
                    const escribirEntrada = await this._inventario.prepararEntrada(tx, entradas, { proveedorId, proveedorNombre });

                    // ── Escrituras ──
                    for (const { id, ref, actual } of productos) {
                        const nuevo = costosNuevos.get(id), anterior = Number(actual.precioCompra) || 0;
                        if (nuevo === undefined || nuevo === anterior) continue;
                        tx.update(ref, { precioCompra: nuevo, updatedAt: StorageManager.marcaServidor() });
                        this._auditoria?.registrarEn(tx, 'PRODUCTO_EDITAR_PRECIO', {
                            clave: actual.clave, nombre: actual.nombre, origen: 'Llegó mercancía',
                            precioCompraAntes: `$${anterior.toFixed(2)}`, precioCompraDespues: `$${nuevo.toFixed(2)}`
                        });
                    }
                    const guardado = escribirEntrada();
                    this._auditoria?.registrarEn(tx, 'MERCANCIA_ENTRADA', {
                        productos: productos.length,
                        detalle:   guardado.lineas.map(l => `${l.nombre} +${l.cantidad} (lote ${l.numero || 's/n'})`).join(', ').slice(0, 300),
                        proveedor: proveedorNombre || 'Sin proveedor'
                    });
                    return guardado;
                });
                const n = movimiento.productoIds.length;
                return {
                    success: true, movimiento, items: movimiento.lineas,
                    message: `Mercancía registrada (${n} producto${n === 1 ? '' : 's'})`
                };
            } catch (error) {
                return resultadoError(error, 'Error al registrar la mercancía', 'PRD-004');
            }
        });
    }

    // ─── CARGA DE PAQUETES (V 1.1) ─────────────────────────────────────────

    /**
     * Carga muchos productos de una vez (paquete canjeado con clave). Cada fila:
     *   { accion: 'crear',      clave?, nombre, generico?, precioCompra, precioVenta, …, renglon? }
     *     renglon: posición en el paquete. Con ella el producto recibe un id fijo
     *     (B-04): cargar el mismo paquete dos veces, o desde dos equipos a la
     *     vez, no puede duplicarlo; lo que ya existe se salta.
     *   { accion: 'actualizar', productoId, nombre, precioCompra, precioVenta }
     * Un paquete carga el catálogo, no existencias: cada lote se captura con su
     * caducidad cuando se recibe. Al actualizar se conserva todo lo demás.
     * Se guarda en tandas atómicas: si una falla, las anteriores ya quedaron y
     * se puede repetir (lo ya creado aparece como "ya existe").
     *
     * @param {Array<object>} filas
     * @param {{ origen?: string, alAvanzar?: (hechos:number, total:number) => void }} [opciones]
     * @returns {Promise<{success:boolean, message:string, creados?:number, actualizados?:number, repetidos?:number}>}
     */
    async importarLote(filas, { origen = 'paquete', alAvanzar = null } = {}) {
        if (!Array.isArray(filas) || filas.length === 0) return { success: false, message: 'No hay productos que cargar' };
        if (!StorageManager.hayRed()) return { success: false, message: 'Para cargar el paquete necesitas conexión a internet' };

        // ── Validación completa antes de escribir nada ──
        const crear = [], actualizar = [], errores = [];
        const clavesLote = new Set();
        filas.forEach((f, i) => {
            const etiqueta = `Renglón ${i + 1}${f.nombre ? ` (${f.nombre})` : ''}`;
            try {
                if (f.accion === 'actualizar') {
                    const actual = this.obtenerPorId(f.productoId);
                    if (!actual) throw errorNegocio('el producto ya no existe');
                    const campos = convertirCampos({ nombre: f.nombre ?? '', precioCompra: opcionalONulo(f.precioCompra), precioVenta: f.precioVenta ?? '' });
                    validarProducto(campos, ['nombre', 'precioCompra', 'precioVenta']);
                    actualizar.push({ productoId: f.productoId, campos });
                    return;
                }
                const sinClave = esVacio(f.clave);
                const p = convertirCampos({
                    ...(sinClave ? {} : { clave: f.clave }),
                    ...Object.fromEntries(Object.keys(TEXTOS).filter(c => !esVacio(f[c]) && c !== 'codigoInterno').map(c => [c, f[c]])),
                    nombre: f.nombre ?? '', precioCompra: opcionalONulo(f.precioCompra), precioVenta: f.precioVenta ?? '',
                    condicion: f.condicion ?? 'libre', conservacion: f.conservacion ?? 'ambiente'
                });
                validarProducto(p, Object.keys(p));
                if (p.clave !== undefined) {
                    if (this.existeClave(p.clave)) throw errorNegocio(`el código ${p.clave} ya está en uso`);
                    if (clavesLote.has(p.clave)) throw errorNegocio(`el código ${p.clave} está repetido en la lista`);
                    clavesLote.add(p.clave);
                }
                if (Number.isInteger(f.renglon)) p.origenRenglon = f.renglon;
                crear.push(p);
            } catch (error) {
                errores.push(`${etiqueta}: ${error.esNegocio ? error.message : 'datos no válidos'}`);
            }
        });
        if (errores.length) {
            const primeros = errores.slice(0, 3).join(' · ');
            return { success: false, message: `Corrige ${errores.length} renglón(es): ${primeros}${errores.length > 3 ? '…' : ''}`, errores };
        }

        // Cambiar precios de productos existentes exige la autorización del servidor
        if (actualizar.length) {
            const denegado = await exigirAutorizacion('editarProductos', 'actualizar precios');
            if (denegado) return denegado;
        }

        return sinDuplicar(this._enCurso, 'importar-lote', async () => {
            const TANDA = 120;   // 2 escrituras por producto + contador + auditoría < 500
            const total = crear.length + actualizar.length;
            let creados = 0, actualizados = 0, repetidos = 0;
            try {
                for (let i = 0; i < crear.length; i += TANDA) {
                    const tanda = crear.slice(i, i + TANDA);
                    const nuevos = await this._crearTanda(tanda, origen);
                    creados += nuevos;
                    repetidos += tanda.length - nuevos;
                    alAvanzar?.(creados + repetidos, total);
                }
                for (let i = 0; i < actualizar.length; i += TANDA * 2) {
                    const tanda = actualizar.slice(i, i + TANDA * 2);
                    await this._actualizarTanda(tanda, origen);
                    actualizados += tanda.length;
                    alAvanzar?.(creados + repetidos + actualizados, total);
                }
                return {
                    success: true, creados, actualizados, repetidos,
                    message: `Listo: ${creados} producto(s) nuevos${actualizados ? ` y ${actualizados} actualizado(s)` : ''}`
                        + (repetidos ? `. ${repetidos} ya estaban cargados y no se repitieron` : '')
                };
            } catch (error) {
                const r = resultadoError(error, 'Error al cargar los productos', 'PRD-005');
                if (creados + actualizados > 0) {
                    r.message = `Se cargaron ${creados + actualizados} de ${total}. ${r.message} Vuelve a abrir el paquete para cargar el resto.`;
                }
                return { ...r, creados, actualizados };
            }
        });
    }

    /** Una tanda de altas en una transacción: primero todas las lecturas, luego las escrituras */
    async _crearTanda(tandaCompleta, origen) {
        const refDe = p => p.origenRenglon === undefined
            ? StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS)
            : StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, `${origen.replace(/[^A-Za-z0-9]/g, '-')}-${p.origenRenglon}`);
        return StorageManager.runTransaction(async tx => {
            // ── Lecturas ──
            // Lo que otro equipo (o un intento anterior) ya cargó de este paquete se salta
            const refs = new Map(tandaCompleta.map(p => [p, refDe(p)]));
            const previos = await Promise.all(tandaCompleta.map(p =>
                p.origenRenglon === undefined ? null : tx.get(refs.get(p))));
            const tanda = tandaCompleta.filter((_, i) => !previos[i]?.exists);
            if (tanda.length === 0) return 0;
            const conClave = tanda.filter(p => p.clave !== undefined);
            const indices = await Promise.all(conClave.map(async p => {
                const ref = StorageManager.getDocRef(INDICE_CLAVES, p.clave);
                const snap = await tx.get(ref);
                if (snap.exists) {
                    const otro = await tx.get(StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, snap.data().productoId));
                    if (otro.exists && otro.data().clave === p.clave) throw errorNegocio(`El código ${p.clave} ya está en uso`);
                }
                return ref;
            }));
            const indicePorClave = new Map(conClave.map((p, i) => [p.clave, indices[i]]));

            // Códigos internos para los que no traen clave: se leen en serie
            const sinClave = tanda.filter(p => p.clave === undefined);
            let contadorRef = null, siguiente = null;
            const automaticas = [];
            if (sinClave.length) {
                contadorRef = StorageManager.getDocRef(COLECCION_CONTADORES, DOC_CONTADOR_CODIGOS);
                const contadorSnap = await tx.get(contadorRef);
                siguiente = contadorSnap.exists ? Number(contadorSnap.data().siguiente) || 1 : 1;
                let saltos = 0;
                while (automaticas.length < sinClave.length) {
                    if (siguiente > MAXIMO_SECUENCIA || saltos > INTENTOS_CODIGO) {
                        throw errorNegocio('No se pudieron asignar códigos internos. Inténtalo de nuevo.');
                    }
                    const clave = Number(codigoInternoDesdeSecuencia(siguiente, PREFIJO_REGISTRO));
                    const ref = StorageManager.getDocRef(INDICE_CLAVES, clave);
                    siguiente++;
                    if ((await tx.get(ref)).exists) { saltos++; continue; }
                    automaticas.push({ clave, ref });
                }
            }

            // ── Escrituras ──
            if (contadorRef) tx.set(contadorRef, { siguiente });
            let a = 0;
            for (const p of tanda) {
                const ref = refs.get(p);
                let clave = p.clave, indiceRef = indicePorClave.get(p.clave);
                if (clave === undefined) ({ clave, ref: indiceRef } = automaticas[a++]);
                tx.set(ref, {
                    ...p, clave, origen,
                    createdAt: StorageManager.marcaServidor(),
                    updatedAt: StorageManager.marcaServidor()
                });
                tx.set(indiceRef, { productoId: ref.id });
            }
            this._auditoria?.registrarEn(tx, 'PRODUCTOS_IMPORTAR', {
                origen, cantidad: tanda.length,
                primero: tanda[0].nombre, ultimo: tanda[tanda.length - 1].nombre
            });
            return tanda.length;
        });
    }

    /** Una tanda de actualizaciones de nombre y precios (conserva todo lo demás) */
    async _actualizarTanda(tanda, origen) {
        await StorageManager.runTransaction(async tx => {
            const refs = tanda.map(u => StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, u.productoId));
            const snaps = await Promise.all(refs.map(r => tx.get(r)));
            snaps.forEach((s, i) => { if (!s.exists) throw errorNegocio(`El producto "${tanda[i].campos.nombre}" ya no existe`); });
            tanda.forEach((u, i) => {
                tx.update(refs[i], { ...u.campos, updatedAt: StorageManager.marcaServidor() });
            });
            this._auditoria?.registrarEn(tx, 'PRODUCTOS_ACTUALIZAR_PAQUETE', { origen, cantidad: tanda.length });
        });
    }

    async eliminar(productoId) {
        const producto = this.obtenerPorId(productoId);
        if (!producto) {
            return { success: false, message: 'Producto no encontrado' };
        }
        if (producto.stockTotal > 0) {
            return { success: false, message: `"${producto.nombre}" todavía tiene ${producto.stockTotal} pieza(s) en existencia. Véndelas o dalas de baja antes de eliminarlo.` };
        }

        const denegado = await exigirAutorizacion('eliminarProductos', 'eliminar productos');
        if (denegado) return denegado;

        return sinDuplicar(this._enCurso, `eliminar:${productoId}`, async () => {
            try {
                // A-12: los pedidos se consultan fuera de la transacción (Firestore no deja
                // consultar dentro). Un pedido nuevo «toca» el producto: si cambió desde
                // antes de consultar, se vuelve a revisar en lugar de borrar.
                const ref = StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, productoId);
                const version = snap => snap.data()?.updatedAt?.valueOf?.() ?? null;
                const antes = version(await ref.get({ source: 'server' }));
                const dependencias = await this._buscarDependencias(producto);
                if (dependencias.pedidos.length > 0) {
                    const nombres = [...new Set(dependencias.pedidos.map(p => p.proveedorNombre))].join(', ');
                    return {
                        success: false,
                        message: `No se puede eliminar "${producto.nombre}": está en ${dependencias.pedidos.length} pedido(s) pendiente(s) (${nombres}). Recíbelos, edítalos o elimínalos primero.`
                    };
                }

                await StorageManager.runTransaction(async tx => {
                    const snap = await tx.get(ref);
                    if (!snap.exists) throw errorNegocio('El producto ya había sido eliminado');
                    if (version(snap) !== antes) {
                        throw errorNegocio(`"${producto.nombre}" cambió en este momento (una venta o un pedido). Inténtalo de nuevo.`);
                    }
                    const actual = { ...snap.data(), id: productoId };

                    const indiceRef  = StorageManager.getDocRef(INDICE_CLAVES, actual.clave);
                    const indiceSnap = await tx.get(indiceRef);
                    const referencias = await this._prepararReferencias(tx, dependencias, actual, actual.clave);

                    tx.delete(ref);
                    StorageManager.marcarEliminado(tx, STORAGE_KEYS.PRODUCTOS, productoId);
                    if (indiceSnap.exists && indiceSnap.data().productoId === productoId) tx.delete(indiceRef);
                    if (actual.codigoInterno) tx.delete(StorageManager.getDocRef(INDICE_CLAVES, claveIndiceInterno(actual.codigoInterno)));
                    referencias.forEach(r => tx.update(r.ref, r.datos));

                    // ── Auditoría: dentro de la MISMA transacción (K-06) ──
                    this._auditoria?.registrarEn(tx, 'PRODUCTO_ELIMINAR', {
                        clave:  actual.clave,
                        nombre: actual.nombre
                    });
                    return actual;
                });
                return { success: true, message: 'Producto eliminado' };
            } catch (error) {
                return resultadoError(error, 'Error al eliminar producto', 'PRD-006');
            }
        });
    }

    /** Todo lo que coincide con lo escrito (nombre, genérico, códigos…), lo más parecido primero */
    buscar(termino) {
        return esVacio(termino) ? [...this.productos] : buscarProductos(this.productos, termino);
    }

    /** Sugerencias mientras se escribe (UX-02): un solo cuadro para código, nombre o genérico */
    buscarSugerencias(termino, limite = 8) {
        return buscarProductos(this.productos, termino, limite);
    }

    /** Productos con el mismo genérico y la misma concentración, con existencias (dato de catálogo) */
    obtenerMismoGenerico(producto) {
        const g = sinAcentos(producto?.generico);
        if (!g) return [];
        return this.productos.filter(p => p.id !== producto.id && sinAcentos(p.generico) === g && p.stock > 0
            && sinAcentos(p.concentracion) === sinAcentos(producto.concentracion));
    }

    /** Categorías ya usadas, para sugerirlas al escribir */
    obtenerCategorias() {
        return [...new Set(this.productos.map(p => p.categoria).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    }

    /** Ordena la lista indicada (ej. un resultado de búsqueda) sin modificarla */
    ordenar(criterio, lista = this.productos) {
        const ordenadores = {
            'mayor': (a, b) => b.stock - a.stock,
            'menor': (a, b) => a.stock - b.stock,
            'caducidad': (a, b) => (a.proximaCaducidad || '9999').localeCompare(b.proximaCaducidad || '9999'),
            'az':    (a, b) => String(a.nombre ?? '').localeCompare(String(b.nombre ?? '')),
            'za':    (a, b) => String(b.nombre ?? '').localeCompare(String(a.nombre ?? ''))
        };
        return ordenadores[criterio]
            ? [...lista].sort(ordenadores[criterio])
            : [...lista];
    }

    // ─── EXPORTAR INVENTARIO A CSV (F-04) ─────────────────────────────────

    /** Una fila por lote con existencias (o por producto agotado); los importes salen como números */
    generarCSVInventario() {
        const encabezados = ['Código de barras', 'Código interno', 'Nombre comercial', 'Genérico', 'Presentación', 'Concentración',
            'Categoría', 'Condición de venta', 'Precio de venta', 'Mínimo', 'Lote', 'Caducidad', 'Situación', 'Existencia', 'Costo', 'Valor a costo'];
        const hoy = this._inventario.hoy();
        const filas = this.productos.flatMap(p => {
            const comun = [String(p.clave), p.codigoInterno || '', p.nombre, p.generico || '', p.presentacion || '', p.concentracion || '',
                p.categoria || '', CONDICIONES_VENTA[p.condicion || 'libre']?.corto, Number(p.precioVenta) || 0, p.stockMinimo ?? null];
            const lotes = this._inventario.lotesConExistencias(p.id);
            if (lotes.length === 0) return [[...comun, '', '', 'Agotado', 0, Number(p.precioCompra) || 0, 0]];
            return lotes.map(l => [...comun, l.numero, l.caducidad || 'No caduca',
                l.apartado ? 'Retirado de la venta' : l.caducidad && l.caducidad < hoy ? 'Caducado' : 'Vigente',
                l.disponible, Number(l.costo) || 0, Math.round(l.disponible * (Number(l.costo) || 0) * 100) / 100]);
        });
        return aCSV(encabezados, filas);
    }

    descargarInventarioCSV() {
        const f = new Date();
        const nombre = `INVENTARIO_${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}.csv`;
        descargarCSV(this.generarCSVInventario(), nombre);
        this._auditoria?.registrar('INVENTARIO_EXPORTADO', { formato: 'CSV', productos: this.productos.length });
    }

    generarArchivoAlmacen() {
        const totalCompra = this.productos.reduce((sum, p) => sum + p.valorCosto, 0);
        const totalVenta  = this.productos.reduce((sum, p) => sum + (p.precioVenta * stockVisible(p)), 0);

        return `INVENTARIO COMPLETO DE LA FARMACIA
Generado el: ${new Date().toLocaleString()}
================================================

${this.productos.map((p, i) => {
    const margen     = p.precioVenta - p.precioCompra;
    const porcentaje = p.precioCompra > 0 ? ((margen / p.precioCompra) * 100).toFixed(1) : '0.0';
    const lotes = this._inventario.lotesConExistencias(p.id).map(l =>
        `  Lote ${l.numero || 's/n'}  caduca ${formatearCaducidad(l.caducidad)}  existencia ${l.disponible}${l.apartado ? '  (retirado de la venta)' : ''}`);

    return `Producto #${i + 1}
Código: ${p.clave}
Nombre: ${p.nombre}${p.generico ? `\nGenérico: ${p.generico}` : ''}
Precio Compra: $${p.precioCompra.toFixed(2)}
Precio Venta: $${p.precioVenta.toFixed(2)}
Disponible para venta: ${p.stock}${p.stockTotal !== p.stock ? ` (de ${p.stockTotal} en total)` : ''}
Margen: $${margen.toFixed(2)} (${porcentaje}%)${lotes.length ? `\n${lotes.join('\n')}` : ''}
------------------------------------------------`;
}).join('\n')}

RESUMEN:
Total de productos: ${this.productos.length}
Valor de inventario (costo de los lotes): $${totalCompra.toFixed(2)}
Valor de lo disponible (precio de venta): $${totalVenta.toFixed(2)}
`;
    }

    descargarArchivoAlmacen() {
        const contenido     = this.generarArchivoAlmacen();
        const fecha         = new Date();
        const nombreArchivo = `ALMACEN_${fecha.getDate()}-${fecha.getMonth()+1}-${fecha.getFullYear()}_${fecha.getHours()}-${fecha.getMinutes()}.txt`;

        descargarArchivoTexto(contenido, nombreArchivo);
    }
}