// entorno.mjs - Prepara Node para cargar los módulos del navegador (public/js/modules)
// y los conecta al emulador de Firestore con las reglas reales (firestore.rules).
//
// Cada prueba usa una cuenta (uid) propia, así no se pisan entre sí.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
export const RAIZ = path.join(AQUI, '..');
export const MODULOS = path.join(RAIZ, 'public', 'js', 'modules');

/** localStorage mínimo (Node no lo trae sin banderas) */
class AlmacenMemoria {
    constructor() { this._m = new Map(); }
    getItem(k) { return this._m.has(k) ? this._m.get(k) : null; }
    setItem(k, v) { this._m.set(k, String(v)); }
    removeItem(k) { this._m.delete(k); }
    clear() { this._m.clear(); }
}

export function instalarGlobales() {
    globalThis.window = globalThis;
    globalThis.firebase = firebase;
    if (!globalThis.localStorage || typeof globalThis.localStorage.getItem !== 'function') {
        Object.defineProperty(globalThis, 'localStorage', { value: new AlmacenMemoria(), configurable: true, writable: true });
    }
    globalThis.persistenciaOffline = 'activa';
    globalThis.persistenciaLista = Promise.resolve();
}

/** Importa un módulo de public/js/modules */
export function modulo(nombre) {
    return import(path.join(MODULOS, nombre));
}

let contador = 0;
export const uidNuevo = (prefijo = 'cuenta') => `${prefijo}-${Date.now().toString(36)}-${++contador}`;

export async function crearEntorno() {
    instalarGlobales();
    const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
    return initializeTestEnvironment({
        projectId: 'demo-saiteck',
        firestore: {
            rules: fs.readFileSync(path.join(RAIZ, 'firestore.rules'), 'utf8'),
            host, port: Number(port)
        }
    });
}

/** Claims que emite nipPerfil tras verificar el NIP (functions/nip.js calcularClaims) */
export function claimsDe({ perfilId = 'principal', rol = 'administrador', editar = true, eliminar = true, proveedores = true, descuento = true, horas = 8 } = {}) {
    return {
        perfilId,
        perfilRol: rol,
        perfilHasta: Date.now() + horas * 3600 * 1000,
        pEditar: editar, pEliminar: eliminar, pProveedores: proveedores, pDescuento: descuento
    };
}

/**
 * Conecta los módulos a la base del emulador como la cuenta `uid` (con los
 * claims dados) y devuelve esa instancia de Firestore (API compat, la misma
 * que usa la app).
 */
export function usarCuenta(entorno, uid, claims = undefined) {
    const db = (claims ? entorno.authenticatedContext(uid, claims) : entorno.authenticatedContext(uid)).firestore();
    globalThis.db = db;
    globalThis.currentUser = { uid };
    return db;
}

/** Siembra datos sin pasar por las reglas */
export async function sembrar(entorno, fn) {
    await entorno.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));
}

/** Perfil activo de la app (lo que usan perfilActual() y los permisos) */
export function perfilEnUso({ id = 'principal', nombre = 'Dueño', rol = 'administrador', permisos = null } = {}) {
    globalThis.appInstance = {
        usuariosManager: {
            obtenerUsuarioActual: () => ({ id, nombre, rol }),
            tienePermiso: (p) => (permisos ? permisos.includes(p) : true),
            esAdministrador: () => rol === 'administrador',
            asegurarAutorizacion: async () => ({ ok: true })
        },
        notificarVentaNoSincronizada: (...args) => { (globalThis.__avisos ||= []).push(args); }
    };
}

// ─── Farmacia de prueba con lotes ────────────────────────────────────────
let m = {};
/** Módulos de venta e inventario, más los que pida cada archivo de pruebas */
export async function cargarModulos(...otros) {
    m = Object.assign({}, ...await Promise.all(['lotes.js', 'auditoria.js', 'productos.js', 'inventario.js', 'ventas.js',
        'pedidos.js', ...otros].map(modulo)));
    return m;
}

/** 'YYYY-MM-DD' a n días de hoy en la Ciudad de México */
export function dentroDe(n) {
    const [a, mes, d] = m.hoyMexico(new Date()).split('-').map(Number);
    return new Date(Date.UTC(a, mes - 1, d + n)).toISOString().slice(0, 10);
}
export const PARA = { clave: 7501, nombre: 'Dolorín', generico: 'Paracetamol', precioVenta: 50, precioCompra: 30 };
export const lote = (productoId, numero, dias, disponible, extra = {}) => ({
    productoId, numero, caducidad: dias === null ? '' : dentroDe(dias), costo: 30, recibido: disponible, disponible,
    apartado: false, operacion: { tipo: 'movimientosInventario', id: 'semilla' }, ingreso: '2026-01-01T00:00:00.000Z', ...extra
});

/** Una cuenta con datos; `equipo()` abre otra caja de la misma cuenta */
export async function farmaciaEn(entorno, { productos = { p1: PARA }, lotes = {}, claims = claimsDe(), otros = {} } = {}) {
    const uid = uidNuevo('farma');
    await sembrar(entorno, async db => {
        await db.doc(`users/${uid}`).set({ accesoTotal: true });
        const poner = (col, datos) => Promise.all(Object.entries(datos).map(([id, d]) => db.doc(`users/${uid}/${col}/${id}`).set(d)));
        await poner('productos', productos); await poner('lotes', lotes);
        for (const [ruta, d] of Object.entries(otros)) await db.doc(`users/${uid}/${ruta}`).set(d);
    });
    const db = usarCuenta(entorno, uid, claims);
    const lista = async col => (await db.collection(`users/${uid}/${col}`).get()).docs.map(d => ({ ...d.data(), id: d.id }));
    async function equipo() {
        const aud = new m.AuditoriaManager(), pm = new m.ProductosManager(), inv = new m.InventarioManager(), vm = new m.VentasManager();
        const pedidos = new m.PedidosManager();
        for (const x of [pm, inv, vm, pedidos]) x.setAuditoriaManager?.(aud);
        pm.setInventarioManager(inv); inv.setProductosManager(pm);
        vm.setProductosManager(pm); vm.setInventarioManager(inv); pedidos.setProductosManager(pm); pedidos.setInventarioManager(inv);
        const recargar = async () => {
            pm.productos = await lista('productos'); inv._recibirLotes(await lista('lotes'));
            inv.movimientos = await lista('movimientosInventario'); vm.ventas = await lista('ventas'); pm.invalidarExistencias();
        };
        await recargar();
        return { aud, pm, inv, vm, pedidos, recargar };
    }
    const quitar = (...rutas) => sembrar(entorno, d => Promise.all(rutas.map(r => d.doc(`users/${uid}/${r}`).delete())));
    return { uid, db, lista, quitar, equipo, doc: r => db.doc(`users/${uid}/${r}`), leer: async r => (await db.doc(`users/${uid}/${r}`).get()).data(), ...await equipo() };
}
