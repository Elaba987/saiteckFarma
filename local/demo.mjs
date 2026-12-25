// demo.mjs - Prepara la farmacia de prueba en los emuladores y los deja encendidos.
//
// Lo ejecuta `npm start` desde la raíz. Todo ocurre en esta computadora: no usa
// ningún proyecto real de Firebase. Los productos, médicos y proveedores son
// inventados. La cuenta solo se crea si no existe, así que lo que captures se
// conserva entre un arranque y otro (carpeta datos-locales).

import { createRequire } from 'node:module';
import { idDeLote, hoyMexico } from '../public/js/modules/lotes.js';

for (const v of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) {
    if (!process.env[v]) {
        console.error('Este programa solo trabaja con los emuladores. Usa: npm start');
        process.exit(1);
    }
}

const requerir = createRequire(new URL('../functions/package.json', import.meta.url));
const admin = requerir('firebase-admin');
const nip = requerir('./nip.js');

export const DEMO = { correo: 'demo@saiteckfarma.test', clave: 'farma123', nipDueno: '1234', nipEmpleado: '5678' };
const PROYECTO = process.env.GCLOUD_PROJECT || 'demo-saiteck-farma';
const DIA_MS = 24 * 60 * 60 * 1000;

admin.initializeApp({ projectId: PROYECTO });
const db = admin.firestore();
const marca = () => admin.firestore.FieldValue.serverTimestamp();
const dinero = n => Math.round(n * 100) / 100;
const dia = n => hoyMexico(new Date(Date.now() + n * DIA_MS));

/** Números «al azar» siempre iguales, para que la demostración no cambie */
let semilla = 11;
const azar = () => (semilla = (semilla * 16807) % 2147483647) / 2147483647;

/** Código EAN-13 inventado con dígito verificador correcto */
function codigo(i) {
    const base = String(750000100000 + i * 37);
    const suma = [...base].reduce((s, d, k) => s + Number(d) * (k % 2 ? 3 : 1), 0);
    return Number(base + ((10 - suma % 10) % 10));
}

const PROVEEDORES = [
    { id: 'prov1', nombre: 'Distribuidora Médica del Valle', telefono: '555 010 0011', razonSocial: 'Distribuidora de Ejemplo SA de CV', observaciones: 'Entrega por la mañana', dia: 2 },
    { id: 'prov2', nombre: 'Laboratorios Ejemplo', telefono: '555 010 0012', dia: 5 },
    { id: 'prov3', nombre: 'Higiene y Cuidado del Centro', telefono: '555 010 0013', dia: 1 }
];

// nombre, genérico, concentración, presentación, categoría, compra, venta, mínimo, proveedor, extras, lotes [número, días para caducar, piezas]
const PRODUCTOS = [
    ['Dolorín', 'Paracetamol', '500 mg', '20 tabletas', 'Analgésicos', 18, 32, 12, 0, {}, [['DL2401', 48, 26], ['DL2502', 410, 40]]],
    ['Paracetamol Genérico', 'Paracetamol', '500 mg', '10 tabletas', 'Analgésicos', 7, 15, 20, 1, {}, [['PG118', 300, 60]]],
    ['Flexinal', 'Ibuprofeno', '400 mg', '10 tabletas', 'Analgésicos', 22, 39, 10, 0, {}, [['FX0931', 19, 14], ['FX1044', 220, 30]]],
    ['Napromed', 'Naproxeno', '250 mg', '30 tabletas', 'Analgésicos', 35, 58, 8, 1, {}, [['NM77', 365, 24]]],
    ['Amoxilab', 'Amoxicilina', '500 mg', '12 cápsulas', 'Antibióticos', 48, 82, 6, 1, { condicion: 'antibiotico' }, [['AX5521', 75, 12], ['AX5630', 500, 18]]],
    ['Azitrolab', 'Azitromicina', '500 mg', '3 tabletas', 'Antibióticos', 55, 96, 5, 1, { condicion: 'antibiotico' }, [['AZ210', 260, 15]]],
    ['Presiomed', 'Losartán', '50 mg', '30 tabletas', 'Presión arterial', 42, 74, 8, 0, { condicion: 'receta' }, [['PM3301', 330, 22]]],
    ['Glucolab', 'Metformina', '850 mg', '30 tabletas', 'Diabetes', 30, 55, 10, 1, { condicion: 'receta' }, [['GL902', 280, 28]]],
    ['Insulina Ejemplo', 'Insulina humana', '100 UI/ml', 'Frasco 10 ml', 'Diabetes', 210, 310, 3, 1, { condicion: 'receta', conservacion: 'refrigeracion', unidad: 'Frasco' }, [['IN044', 120, 5]]],
    ['Alergiol', 'Loratadina', '10 mg', '10 tabletas', 'Alergias', 14, 28, 10, 0, {}, [['AL660', -6, 7], ['AL701', 240, 32]]],
    ['Tosibien', 'Dextrometorfano', '15 mg/5 ml', 'Jarabe 120 ml', 'Tos y gripe', 38, 64, 6, 0, { unidad: 'Frasco' }, [['TB18', 27, 9], ['TB25', 390, 16]]],
    ['Suero Hidrat', 'Electrolitos orales', '', 'Frasco 625 ml', 'Hidratación', 19, 34, 12, 2, { unidad: 'Frasco' }, [['SH09', 180, 36]]],
    ['Alcohol etílico', 'Alcohol etílico 70°', '', 'Frasco 250 ml', 'Curación', 14, 25, 10, 2, { unidad: 'Frasco' }, [['AE31', 600, 30]]],
    ['Gasas estériles', '', '10 × 10 cm', 'Paquete 10 piezas', 'Curación', 12, 22, 10, 2, { unidad: 'Paquete' }, [['GE55', 700, 4]]],
    ['Cubrebocas tricapa', '', '', 'Paquete 10 piezas', 'Curación', 15, 30, 10, 2, { unidad: 'Paquete', sinCaducidad: true }, [['', null, 45]]],
    ['Protector Solar', '', 'FPS 50', 'Tubo 60 g', 'Cuidado de la piel', 95, 159, 3, 2, { unidad: 'Tubo' }, [['PS12', 85, 6]]]
];

/** Guarda muchos documentos en tandas */
async function guardar(pares) {
    for (let i = 0; i < pares.length; i += 400) {
        const lote = db.batch();
        for (const [ref, datos] of pares.slice(i, i + 400)) lote.set(ref, { ...datos, createdAt: marca(), updatedAt: marca() });
        await lote.commit();
    }
}

async function sembrar(uid) {
    const base = db.collection('users').doc(uid);
    const dueno = { id: 'principal', nombre: 'Dueño', rol: 'administrador' };
    const empleado = { id: 'mostrador', nombre: 'Lupita', rol: 'empleado' };
    await base.set({ accesoTotal: true, creadoEn: marca() });

    const seguridad = async n => ({ ...await nip.hashearNIP(n), fallos: 0, rondas: 0, bloqueadoHasta: 0, actualizadoEn: marca() });
    await base.collection('seguridad').doc('principal').set(await seguridad(DEMO.nipDueno));
    await base.collection('seguridad').doc('mostrador').set(await seguridad(DEMO.nipEmpleado));

    const docs = [
        [base.collection('perfiles').doc('principal'), { nombre: dueno.nombre, rol: 'administrador', esPrincipal: true, nipConfigurado: true }],
        [base.collection('perfiles').doc('mostrador'), {
            nombre: empleado.nombre, rol: 'empleado', esPrincipal: false, nipConfigurado: true,
            permisos: ['dashboard', 'productos', 'ventas', 'caja', 'clientes']
        }],
        [base.collection('configuracion').doc('metas'), { metaDiaria: 1500 }],
        [base.collection('configuracion').doc('ventas'), { fiadoActivo: true }],
        [base.collection('clientes').doc('cliente1'), { nombre: 'Cliente de ejemplo', telefono: '' }]
    ];

    const productos = PRODUCTOS.map((p, i) => ({
        id: `prod${i + 1}`,
        datos: {
            clave: codigo(i), nombre: p[0], ...(p[1] && { generico: p[1] }), ...(p[2] && { concentracion: p[2] }),
            presentacion: p[3], categoria: p[4], precioCompra: p[5], precioVenta: p[6], stockMinimo: p[7],
            proveedorId: PROVEEDORES[p[8]].id, proveedorNombre: PROVEEDORES[p[8]].nombre,
            unidad: 'Caja', condicion: 'libre', conservacion: 'ambiente', ...p[9]
        },
        lotes: p[10]
    }));
    for (const p of productos) {
        docs.push([base.collection('productos').doc(p.id), p.datos]);
        docs.push([base.collection('clavesProducto').doc(String(p.datos.clave)), { productoId: p.id }]);
    }
    PROVEEDORES.forEach(({ id, dia: d, ...datos }, i) => {
        docs.push([base.collection('proveedores').doc(id), {
            email: '', observaciones: '', ...datos, tipoReparto: 'manual', diasReparto: [], frecuenciaReparto: 1,
            fechaVisita: dia(d), visitaRealizada: false, listasFrecuentes: [],
            productosAsociados: productos.filter((_, k) => PRODUCTOS[k][8] === i).map(p => ({ productoId: p.id, productoClave: p.datos.clave }))
        }]);
    });

    // Una entrada por proveedor hace 20 días, con todos sus lotes
    const lotes = [];
    PROVEEDORES.forEach((prov, i) => {
        const ref = base.collection('movimientosInventario').doc(`entrada${i + 1}`);
        const operacion = { tipo: 'movimientosInventario', id: ref.id };
        const fecha = new Date(Date.now() - 20 * DIA_MS).toISOString();
        const lineas = [];
        productos.filter((_, k) => PRODUCTOS[k][8] === i).forEach(p => p.lotes.forEach(([numero, dias, piezas]) => {
            const caducidad = dias === null ? '' : dia(dias);
            const datos = { productoId: p.id, numero, caducidad, costo: p.datos.precioCompra };
            const loteId = idDeLote(datos);
            const llegaron = piezas + 40;   // lo demás se vende en las ventas de abajo
            lineas.push({ ...datos, loteId, clave: p.datos.clave, nombre: p.datos.nombre, cantidad: llegaron, existenciaAntes: 0, existenciaDespues: llegaron });
            lotes.push({ id: loteId, limite: piezas, datos: {
                ...datos, recibido: llegaron, disponible: llegaron, apartado: false, ingreso: fecha,
                proveedorId: prov.id, proveedorNombre: prov.nombre, operacion
            } });
        }));
        docs.push([ref, {
            tipo: 'entrada', fecha, dia: dia(-20), usuario: dueno, proveedorId: prov.id, proveedorNombre: prov.nombre,
            productoIds: [...new Set(lineas.map(l => l.productoId))], lineas,
            lotes: Object.fromEntries(lineas.map(l => [l.loteId, l.cantidad])),
            importe: dinero(lineas.reduce((s, l) => s + l.cantidad * l.costo, 0))
        }]);
    });

    // Ventas de los últimos 14 días: de cada lote se vende hasta dejar las piezas de la tabla
    let ticket = 0, folio = 0;
    for (let d = -14; d <= 0; d++) {
        for (let n = 0; n < 9 + Math.floor(azar() * 5); n++) {
            const cuando = new Date(Date.now() + d * DIA_MS);
            cuando.setUTCHours(15, 5 + n * 47, 0, 0);          // desde las 9:05 en la Ciudad de México
            if (cuando.getTime() > Date.now()) continue;
            const items = new Map();
            for (let k = 0; k < 1 + Math.floor(azar() * 3); k++) {
                const p = productos[Math.floor(azar() * productos.length)];
                const cantidad = 1 + Math.floor(azar() * 2);
                const hoy = dia(d);
                const lote = lotes.filter(l => l.datos.productoId === p.id && (!l.datos.caducidad || l.datos.caducidad >= hoy))
                    .sort((a, b) => a.datos.caducidad.localeCompare(b.datos.caducidad))
                    .find(l => l.datos.disponible - cantidad >= l.limite);
                if (!lote || items.has(p.id)) continue;
                lote.datos.disponible -= cantidad;
                const { clave, nombre, generico, presentacion, condicion, precioCompra, precioVenta } = p.datos;
                items.set(p.id, {
                    producto: { id: p.id, clave, nombre, ...(generico && { generico }), presentacion, condicion, precioCompra, precioVenta },
                    cantidad, subtotal: dinero(cantidad * precioVenta),
                    lotes: [{ loteId: lote.id, numero: lote.datos.numero, caducidad: lote.datos.caducidad, cantidad, costo: lote.datos.costo }]
                });
            }
            if (items.size === 0) continue;
            const renglones = [...items.values()];
            const total = dinero(renglones.reduce((s, i) => s + i.subtotal, 0));
            const metodoPago = azar() < 0.3 ? 'tarjeta' : 'efectivo';
            const pago = metodoPago === 'efectivo' ? Math.ceil(total / 50) * 50 : total;
            const conReceta = renglones.some(i => i.producto.condicion !== 'libre');
            const conFolio = renglones.some(i => i.producto.condicion === 'antibiotico');
            const ref = base.collection('ventas').doc(`venta${++ticket}`);
            for (const i of renglones) lotes.find(l => l.id === i.lotes[0].loteId).datos.operacion = { tipo: 'ventas', id: ref.id };
            docs.push([ref, {
                items: renglones, productoIds: renglones.map(i => i.producto.id),
                lotes: Object.fromEntries(renglones.map(i => [i.lotes[0].loteId, i.cantidad])),
                total, metodoPago, pago, cambio: dinero(pago - total), numeroTicket: ticket,
                fecha: cuando.toISOString(), dia: hoyMexico(cuando), usuario: n % 3 ? empleado : dueno,
                ...(conReceta && { receta: { revisada: true, ...(conFolio && { retenida: true, folio: String(++folio), folioNumero: folio }) } })
            }]);
        }
    }
    // Lo que no alcanzó a venderse se resta de lo recibido, para que todo cuadre
    for (const l of lotes) {
        const sobra = l.datos.disponible - l.limite;
        const entrada = docs.find(([r, x]) => x.tipo === 'entrada' && l.id in x.lotes)[1];
        const linea = entrada.lineas.find(x => x.loteId === l.id);
        l.datos.disponible -= sobra; l.datos.recibido -= sobra;
        linea.cantidad -= sobra; linea.existenciaDespues -= sobra; entrada.lotes[l.id] -= sobra;
        entrada.importe = dinero(entrada.lineas.reduce((s, x) => s + x.cantidad * x.costo, 0));
        docs.push([base.collection('lotes').doc(l.id), l.datos]);
    }
    docs.push([base.collection('contadores').doc('ventas'), { ultimoTicket: ticket }]);
    await guardar(docs);
}

const usuario = await admin.auth().getUserByEmail(DEMO.correo).catch(() => null);
if (!usuario) {
    console.log('\nPreparando la farmacia de prueba…');
    const nuevo = await admin.auth().createUser({ email: DEMO.correo, password: DEMO.clave, emailVerified: true });
    await sembrar(nuevo.uid);
}

console.log(`
────────────────────────────────────────────────────────
  SaiTeck Farma está listo:  http://127.0.0.1:5080

  Correo:              ${DEMO.correo}
  Contraseña:          ${DEMO.clave}
  NIP del dueño:       ${DEMO.nipDueno}
  NIP de Lupita:       ${DEMO.nipEmpleado}   (empleada, permisos limitados)

  Para terminar presiona Ctrl + C. Tus cambios se guardan.
────────────────────────────────────────────────────────
`);
if (process.argv.includes('--solo-preparar')) process.exit(0);
// Los emuladores siguen encendidos mientras este programa no termine
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 60 * 60 * 1000);
