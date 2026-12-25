// fotos.js - Fotografías opcionales de los productos.
//
// La imagen se reduce en el navegador (unos 30 KB) y se guarda en
// users/{uid}/fotos/{productoId}. El producto solo lleva `fotoV`, la versión de
// su foto: mientras no cambie, se usa la copia de este equipo y no se vuelve a
// cobrar la lectura.

import { StorageManager, STORAGE_KEYS } from './storage.js';
import { errorNegocio, resultadoError, escaparHTML as esc } from './util.js';

const LADO_MAXIMO = 480;
const TAMANO_MAXIMO = 200000;   // el mismo tope que las reglas de Firestore

const memoria = new Map();      // `${productoId}:${v}` → dataURL

/** Reduce una imagen elegida por el usuario y la devuelve como data URL */
export async function comprimirFoto(archivo) {
    if (!archivo?.type?.startsWith('image/')) throw errorNegocio('Elige un archivo de imagen');
    const url = URL.createObjectURL(archivo);
    try {
        const imagen = await new Promise((listo, fallo) => {
            const img = new Image();
            img.onload = () => listo(img);
            img.onerror = () => fallo(errorNegocio('No se pudo abrir la imagen. Prueba con otra foto (JPG o PNG)'));
            img.src = url;
        });
        const escala = Math.min(1, LADO_MAXIMO / Math.max(imagen.naturalWidth, imagen.naturalHeight));
        const lienzo = document.createElement('canvas');
        lienzo.width  = Math.max(1, Math.round(imagen.naturalWidth * escala));
        lienzo.height = Math.max(1, Math.round(imagen.naturalHeight * escala));
        const ctx = lienzo.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, lienzo.width, lienzo.height);
        ctx.drawImage(imagen, 0, 0, lienzo.width, lienzo.height);
        for (const calidad of [0.75, 0.6, 0.45]) {
            const webp  = lienzo.toDataURL('image/webp', calidad);
            const datos = webp.startsWith('data:image/webp') ? webp : lienzo.toDataURL('image/jpeg', calidad);
            if (datos.length <= TAMANO_MAXIMO) return datos;
        }
        throw errorNegocio('La imagen es demasiado pesada. Prueba con otra');
    } finally {
        URL.revokeObjectURL(url);
    }
}

/** Guarda (datos) o quita (null) la foto de un producto, junto con su versión */
export async function guardarFoto(productoId, datos) {
    try {
        if (!StorageManager.hayRed()) throw errorNegocio('Para guardar la fotografía necesitas conexión a internet');
        const producto = StorageManager.getDocRef(STORAGE_KEYS.PRODUCTOS, productoId);
        const foto     = StorageManager.getDocRef(STORAGE_KEYS.FOTOS, productoId);
        const v = datos ? Date.now() : null;
        await StorageManager.runTransaction(async tx => {
            const snap = await tx.get(producto);
            if (!snap.exists) throw errorNegocio('El producto ya no existe');
            if (datos) tx.set(foto, { datos, v, updatedAt: StorageManager.marcaServidor() });
            else tx.delete(foto);
            tx.update(producto, { fotoV: v, updatedAt: StorageManager.marcaServidor() });
        });
        if (datos) memoria.set(`${productoId}:${v}`, datos);
        return { success: true, fotoV: v };
    } catch (error) {
        return resultadoError(error, 'El producto se guardó, pero no su fotografía', 'PRD-007');
    }
}

/** Data URL de la foto, o null. Primero la copia local; el servidor solo si cambió */
export async function obtenerFoto(producto) {
    if (!producto?.fotoV) return null;
    const llave = `${producto.id}:${producto.fotoV}`;
    if (memoria.has(llave)) return memoria.get(llave);
    const ref = StorageManager.getDocRef(STORAGE_KEYS.FOTOS, producto.id);
    for (const source of ['cache', 'server']) {
        try {
            const snap = await ref.get({ source });
            if (snap.exists && (source === 'server' || snap.data().v === producto.fotoV)) {
                memoria.set(llave, snap.data().datos);
                return snap.data().datos;
            }
        } catch { /* sin copia local, o sin internet: se queda sin foto */ }
    }
    return null;
}

/** Lugar de una miniatura; pintarMiniaturas la llena después */
export const miniatura = p => p?.fotoV ? `<span class="foto-mini" data-foto="${esc(p.id)}" aria-hidden="true"></span>` : '';

export function pintarMiniaturas(contenedor, obtenerProducto) {
    contenedor?.querySelectorAll('[data-foto]').forEach(async hueco => {
        const datos = await obtenerFoto(obtenerProducto(hueco.dataset.foto));
        if (datos) hueco.style.backgroundImage = `url("${datos}")`;
        else hueco.remove();
    });
}
