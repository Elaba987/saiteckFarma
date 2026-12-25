// busqueda.js - Búsqueda rápida de productos que tolera errores de escritura.
//
// Funciones puras. Busca por nombre comercial, genérico o principio activo,
// código de barras y código interno. Primero lo exacto; después, palabras
// parecidas ("parasetamol" encuentra Paracetamol, "amoxisilina", Amoxicilina).

import { sinAcentos } from './util.js';

/**
 * Forma en que suena la palabra en español de México: así "sefalexina",
 * "ibuprofeno/ivuprofeno" o "omeprasol" coinciden sin medir distancias.
 */
export function clavePorSonido(palabra) {
    return palabra
        .replace(/ph/g, 'f')
        .replace(/h/g, '')
        .replace(/v/g, 'b')
        .replace(/c(?=[ei])/g, 's').replace(/[zx]/g, 's')
        .replace(/qu(?=[ei])/g, 'k').replace(/[cq]/g, 'k')
        .replace(/g(?=[ei])/g, 'j')
        .replace(/ll/g, 'y')
        .replace(/(.)\1+/g, '$1');
}

/** Distancia de edición con intercambio de letras vecinas; corta en cuanto pasa de `maximo` */
export function distancia(a, b, maximo) {
    if (Math.abs(a.length - b.length) > maximo) return maximo + 1;
    let anterior2 = null, anterior = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const fila = [i];
        let menor = i;
        for (let j = 1; j <= b.length; j++) {
            const costo = a[i - 1] === b[j - 1] ? 0 : 1;
            let v = Math.min(anterior[j] + 1, fila[j - 1] + 1, anterior[j - 1] + costo);
            if (anterior2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, anterior2[j - 2] + 1);
            fila.push(v);
            if (v < menor) menor = v;
        }
        if (menor > maximo) return maximo + 1;
        anterior2 = anterior;
        anterior = fila;
    }
    return anterior[b.length];
}

/** Errores que se perdonan según el largo de lo escrito */
const tolerancia = largo => largo >= 8 ? 2 : largo >= 4 ? 1 : 0;

const enPalabras = texto => sinAcentos(texto).split(/[^a-z0-9ñ.%]+/).filter(Boolean);

/** Texto ya preparado de un producto. Se guarda para no repetirlo en cada tecla. */
const preparados = new WeakMap();
function preparar(p) {
    let d = preparados.get(p);
    if (!d) {
        const nombre = sinAcentos(p.nombre), generico = sinAcentos(p.generico);
        const palabras = [...new Set([p.nombre, p.generico, p.presentacion, p.concentracion, p.categoria].flatMap(enPalabras))];
        d = { nombre, generico, palabras, sonidos: palabras.map(clavePorSonido),
            clave: String(p.clave ?? ''), interno: sinAcentos(p.codigoInterno) };
        preparados.set(p, d);
    }
    return d;
}

/** Qué tan bien coincide UNA palabra escrita con el producto (0 = no coincide) */
function puntosPalabra(q, d) {
    if (d.palabras.some(w => w === q)) return 10;
    if (d.palabras.some(w => w.startsWith(q))) return 8;
    if (q.length >= 3 && d.palabras.some(w => w.includes(q))) return 6;
    if (/\d/.test(q) || q.length < 4) return 0;   // cifras y palabras cortas: solo exactas
    const suena = clavePorSonido(q);
    if (suena.length >= 3 && d.sonidos.some(w => w.startsWith(suena))) return 5;
    const max = tolerancia(q.length);
    for (let i = 0; i < d.palabras.length; i++) {
        const w = d.palabras[i];
        // También contra el inicio de la palabra: se busca mientras se escribe
        if (distancia(q, w, max) <= max) return 4;
        if (w.length > q.length && distancia(q, w.slice(0, q.length), max) <= max) return 3;
        if (distancia(suena, d.sonidos[i].slice(0, suena.length), max) <= max) return 3;
    }
    return 0;
}

/**
 * Coincidencia de un producto con lo escrito; 0 = no coincide.
 * Todas las palabras escritas deben encontrarse en el producto.
 */
export function puntuar(producto, termino) {
    const q = sinAcentos(termino);
    if (!q) return 0;
    const d = preparar(producto);
    if (d.clave === q || (d.interno && d.interno === q)) return 100;
    if (/^\d+$/.test(q)) {
        // El lector puede omitir o agregar los ceros de la izquierda
        if (d.clave === q.replace(/^0+/, '')) return 100;
        if (d.clave.startsWith(q)) return 80;
        if (q.length >= 3 && d.clave.includes(q)) return 40;
    }
    if (d.interno && d.interno.startsWith(q)) return 75;
    if (d.nombre.startsWith(q)) return 70;
    if (d.generico.startsWith(q)) return 65;
    const palabras = enPalabras(q);
    if (palabras.length === 0) return 0;
    let suma = 0;
    for (const w of palabras) {
        const p = puntosPalabra(w, d);
        if (p === 0) return 0;
        suma += p;
    }
    return 10 + (suma / palabras.length) * 5;
}

/** Productos que coinciden, los mejores primero */
export function buscarProductos(productos, termino, limite = Infinity) {
    const hallados = [];
    for (const p of productos) {
        const puntos = puntuar(p, termino);
        if (puntos > 0) hallados.push({ p, puntos });
    }
    return hallados
        .sort((a, b) => b.puntos - a.puntos || String(a.p.nombre).localeCompare(String(b.p.nombre)))
        .slice(0, limite)
        .map(x => x.p);
}

/** ¿El mejor resultado es una coincidencia exacta de texto (no una aproximación)? */
export const esCoincidenciaClara = (producto, termino) => puntuar(producto, termino) >= 40;
