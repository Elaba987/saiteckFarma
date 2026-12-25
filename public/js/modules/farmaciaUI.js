// farmaciaUI.js - Pantallas propias de la farmacia: caducidades, lotes y
// movimientos de un producto, baja por lote, receta al cobrar y reportes de
// inventario. Usa los mismos componentes (tarjetas, tablas, ventanas) del resto.

import { escaparHTML as esc, cifraTarjeta, sinAcentos, aCSV, redondearMoneda } from './util.js';
import { MOTIVOS_BAJA, TIPOS_MOVIMIENTO, MAXIMO_LOTES_POR_OPERACION } from './inventario.js';
import { CONDICIONES_VENTA, CONSERVACION, UNIDADES_VENTA } from './productos.js';
import { formatearCaducidad, textoVencimiento, estaCaducado } from './lotes.js';
import { recetasDeVenta, siguienteFolio } from './recetas.js';
import { StorageManager, STORAGE_KEYS } from './storage.js';
import { rangoDePeriodo, tituloPeriodo } from './fechasUtil.js';
import { descargarArchivoTexto } from './descargas.js';
import { mensajeDeError } from './errores.js';
import {
    REPORTES_INVENTARIO, DIAS_ROTACION, reporteExistencias, reportePorCaducar, reporteBajaRotacion,
    reporteValor, reportePerdidas, reporteMovimientos, reporteAntibioticos
} from './reportesInventario.js';

const $ = id => document.getElementById(id);
const dinero = n => `$${redondearMoneda(n).toFixed(2)}`;
const FILAS_POR_VEZ = 100;

const ESTADOS = {
    caducados: { texto: '⛔ Caducado',           clase: 'badge-danger' },
    criticos:  { texto: '⚠️ Urgente',             clase: 'badge-warning' },
    proximos:  { texto: '📅 Próximo',             clase: 'badge-warning' },
    apartados: { texto: '🚫 Retirado',            clase: 'badge-danger' },
    vigentes:  { texto: '✅ Vigente',             clase: 'badge-success' }
};
const FILTROS = {
    atencion:  ['caducados', 'criticos', 'proximos', 'apartados'],
    caducados: ['caducados'],
    proximos:  ['criticos', 'proximos'],
    apartados: ['apartados'],
    vigentes:  ['vigentes'],
    todos:     ['caducados', 'criticos', 'proximos', 'apartados', 'vigentes']
};
const MODALES = ['modalTrazabilidad', 'modalLote', 'modalReceta'];

export class FarmaciaUI {
    constructor(app) {
        this.app = app;
        this._enviando = false;
        this._filas = FILAS_POR_VEZ;
        this._traza = null;          // producto abierto en «Lotes y movimientos»
        this._loteId = null;
        this._resolverReceta = null;
    }

    get ui()         { return this.app.uiManager; }
    get inventario() { return this.app.inventarioManager; }
    get productos()  { return this.app.productosManager; }

    inicializar() {
        const opciones = { condicion: CONDICIONES_VENTA, conservacion: CONSERVACION };
        document.querySelectorAll('select[data-opciones]').forEach(s => {
            s.innerHTML = Object.entries(opciones[s.dataset.opciones])
                .map(([k, v]) => `<option value="${k}">${esc(v.etiqueta || v)}</option>`).join('');
        });
        $('listaUnidades').innerHTML = UNIDADES_VENTA.map(u => `<option value="${esc(u)}"></option>`).join('');

        for (const id of MODALES) {
            const modal = $(id);
            modal.addEventListener('click', e => { if (e.target === modal) this._cerrar(id); });
            modal.querySelectorAll('[data-cerrar-modal]').forEach(b => b.addEventListener('click', () => this._cerrar(id)));
        }
        this._iniciarCaducidades();
        this._iniciarBaja();
        this._iniciarLote();
        this._iniciarReceta();
        $('trazaLotes').addEventListener('click', e => this._clicLote(e));
        $('btnTrazaCSV').addEventListener('click', () => this._descargarTraza());

        $('grupoReportesInventario').innerHTML = Object.entries(REPORTES_INVENTARIO)
            .map(([id, r]) => `<option value="${id}">${r.etiqueta}</option>`).join('');
    }

    _cerrar(id) {
        this.app.cerrarModal(id);
        if (id === 'modalReceta') this._terminarReceta(null);
    }

    /** Evita el doble clic: una operación a la vez */
    async _una(tarea) {
        if (this._enviando) return;
        this._enviando = true;
        try { await tarea(); } finally { this._enviando = false; }
    }

    _puedeEditar(mensaje) {
        if (this.app.usuariosManager.tienePermiso('productos_editar')) return true;
        if (mensaje) this.ui.advertencia(mensaje);
        return false;
    }

    /** Los lotes cambiaron (aquí o en otro equipo) */
    refrescar() {
        if (this.ui.currentSection === 'caducidades') this.pintarCaducidades();
        if (this._traza && !$('modalTrazabilidad').classList.contains('hidden')) this._pintarLotesDeTraza();
    }

    // ═════════════════════════════════════════════════════════════
    // CADUCIDADES
    // ═════════════════════════════════════════════════════════════
    _iniciarCaducidades() {
        const volverAEmpezar = () => { this._filas = FILAS_POR_VEZ; this.pintarCaducidades(); };
        $('cadBuscar').addEventListener('input', volverAEmpezar);
        $('cadFiltro').addEventListener('change', volverAEmpezar);
        const elegir = (e) => {
            const tarjeta = e.target.closest('[data-filtro]');
            if (!tarjeta || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
            e.preventDefault();
            $('cadFiltro').value = tarjeta.dataset.filtro;
            volverAEmpezar();
        };
        $('cadResumen').addEventListener('click', elegir);
        $('cadResumen').addEventListener('keydown', elegir);
        document.querySelector('#tablaCaducidades tbody').addEventListener('click', e => {
            if (e.target.closest('[data-accion="mas-lotes"]')) { this._filas += FILAS_POR_VEZ; this.pintarCaducidades(); return; }
            this._clicLote(e);
        });
        $('btnBajaCaducados').addEventListener('click', () => this._bajaDeCaducados());
    }

    _clicLote(e) {
        const { accion, loteId, productoId } = e.target.closest('button[data-accion]')?.dataset || {};
        if (accion === 'baja-lote')   this.abrirBaja(productoId, loteId);
        if (accion === 'cambiar-lote') this.abrirLote(loteId);
        if (accion === 'ver-lotes')   this.abrirTrazabilidad(productoId);
    }

    _botonesDeLote(lote, conHistorial) {
        const datos = `data-lote-id="${esc(lote.id)}" data-producto-id="${esc(lote.productoId)}"`;
        return `<div class="table-actions">
            ${this._puedeEditar() ? `
                <button type="button" class="btn btn-secondary btn-sm" data-accion="baja-lote" ${datos}>📉 Baja</button>
                <button type="button" class="btn btn-primary btn-sm" data-accion="cambiar-lote" ${datos}>✏️ Cambiar</button>` : ''}
            ${conHistorial ? `<button type="button" class="btn btn-secondary btn-sm" data-accion="ver-lotes" ${datos}>🔎 Historial</button>` : ''}
        </div>`;
    }

    pintarCaducidades() {
        const grupos = this.inventario.clasificarLotes(), hoy = this.inventario.hoy(), alertas = this.inventario.alertas();
        const piezas = lista => lista.reduce((s, x) => s + x.lote.disponible, 0);
        const costo  = lista => lista.reduce((s, x) => s + x.lote.disponible * x.lote.costo, 0);
        const tarjeta = (filtro, titulo, lista, clase) => `
            <div class="stat-card is-clickable ${clase}" data-filtro="${filtro}" role="button" tabindex="0" aria-label="Ver: ${titulo}">
                <h4>${titulo}</h4>
                ${cifraTarjeta(piezas(lista))}
                <small>${lista.length} lote(s) · ${dinero(costo(lista))} a costo</small>
            </div>`;
        $('cadResumen').innerHTML =
            tarjeta('caducados', 'Piezas caducadas', grupos.caducados, 'is-danger')
            + tarjeta('proximos', `Vencen en ${alertas.proximo} días`, [...grupos.criticos, ...grupos.proximos], 'is-warning')
            + tarjeta('apartados', 'Retiradas de la venta', grupos.apartados, '')
            + tarjeta('vigentes', 'Con caducidad lejana', grupos.vigentes, 'is-success');

        const termino = sinAcentos($('cadBuscar').value);
        const lista = FILTROS[$('cadFiltro').value]
            .flatMap(grupo => grupos[grupo].map(x => ({ ...x, grupo })))
            .filter(({ lote, producto }) => !termino || [producto.nombre, producto.generico, producto.clave, lote.numero].some(v => sinAcentos(v).includes(termino)));
        const visibles = lista.slice(0, this._filas);
        document.querySelector('#tablaCaducidades tbody').innerHTML = visibles.length === 0
            ? `<tr><td colspan="6" class="empty-state">${termino ? 'Ningún lote coincide con la búsqueda' : 'No hay lotes en este grupo'}</td></tr>`
            : visibles.map(({ lote, producto, grupo }) => `
                <tr>
                    <td><strong>${esc(producto.nombre)}</strong><br><small class="text-muted">${esc([producto.generico, producto.concentracion].filter(Boolean).join(' · ') || producto.clave)}</small></td>
                    <td>${esc(lote.numero || 's/n')}</td>
                    <td>${formatearCaducidad(lote.caducidad)}<br><small class="text-muted">${esc(textoVencimiento(lote.caducidad, hoy))}</small></td>
                    <td>${lote.disponible}</td>
                    <td><span class="badge ${ESTADOS[grupo].clase}">${ESTADOS[grupo].texto}</span>${lote.apartado && lote.motivoApartado ? `<br><small class="text-muted">${esc(lote.motivoApartado)}</small>` : ''}</td>
                    <td>${this._botonesDeLote(lote, true)}</td>
                </tr>`).join('') + (lista.length > visibles.length ? `
                <tr class="fila-ver-mas"><td colspan="6"><button type="button" class="btn btn-secondary" data-accion="mas-lotes">Mostrar más (${lista.length - visibles.length} restantes)</button></td></tr>` : '');
        $('btnBajaCaducados').classList.toggle('hidden', grupos.caducados.length === 0 || !this._puedeEditar());
    }

    async _bajaDeCaducados() {
        if (!this._puedeEditar('Tu perfil no puede dar de baja productos')) return;
        const lotes = this.inventario.clasificarLotes().caducados.slice(0, MAXIMO_LOTES_POR_OPERACION);
        const piezas = lotes.reduce((s, x) => s + x.lote.disponible, 0);
        if (!await this.ui.confirmar(
            `Se darán de baja ${piezas} pieza(s) de ${lotes.length} lote(s) caducados. Sepáralas para su destrucción según tu procedimiento.`,
            { tipo: 'advertencia', titulo: 'Dar de baja los caducados', textoAceptar: 'Dar de baja' })) return;
        await this._una(async () => {
            const r = await this.inventario.registrarBaja(
                lotes.map(({ lote }) => ({ loteId: lote.id, cantidad: lote.disponible })), { motivo: 'caducado' });
            if (r.enProceso) return;
            if (r.success) this.ui.exito(r.message); else this.ui.error(r.message);
        });
    }

    // ═════════════════════════════════════════════════════════════
    // BAJA POR LOTE (N-03)
    // ═════════════════════════════════════════════════════════════
    _iniciarBaja() {
        const modal = $('modalBaja');
        modal.addEventListener('click', e => { if (e.target === modal) this._cerrar('modalBaja'); });
        modal.querySelectorAll('[data-cerrar-modal]').forEach(b => b.addEventListener('click', () => this._cerrar('modalBaja')));
        $('bajaMotivo').innerHTML = Object.entries(MOTIVOS_BAJA).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
        $('bajaLote').addEventListener('change', () => this._alElegirLoteDeBaja());
        $('bajaCantidad').addEventListener('input', () => this._previsualizarBaja());
        $('formBaja').addEventListener('submit', e => { e.preventDefault(); this._guardarBaja(); });
    }

    abrirBaja(productoId, loteId = null) {
        if (!this._puedeEditar('Tu perfil no puede dar de baja productos')) return;
        const p = this.productos.obtenerPorId(productoId);
        if (!p) { this.ui.error('El producto ya no está disponible'); return; }
        const lotes = this.inventario.lotesConExistencias(productoId);
        if (lotes.length === 0) { this.ui.info('Este producto no tiene existencias que dar de baja.'); return; }
        const hoy = this.inventario.hoy();
        $('bajaProducto').textContent = `${p.nombre} · hay ${p.stockTotal} pieza(s)`;
        $('bajaLote').innerHTML = lotes.map(l => `<option value="${esc(l.id)}">${esc(l.numero || 'Sin lote')} · ${esc(textoVencimiento(l.caducidad, hoy))} · hay ${l.disponible}</option>`).join('');
        if (loteId) $('bajaLote').value = loteId;
        $('bajaNota').value = '';
        this._alElegirLoteDeBaja();
        this.app.abrirModal('modalBaja');
        $('bajaCantidad').focus();
    }

    _alElegirLoteDeBaja() {
        const lote = this.inventario.obtenerLote($('bajaLote').value);
        const caducado = lote && estaCaducado(lote, this.inventario.hoy());
        // De un lote caducado sale todo; de uno vigente se escribe cuánto
        $('bajaCantidad').value = caducado ? lote.disponible : '';
        $('bajaCantidad').max = lote?.disponible ?? '';
        $('bajaMotivo').value = caducado ? 'caducado' : 'danado';
        this._previsualizarBaja();
    }

    _previsualizarBaja() {
        const lote = this.inventario.obtenerLote($('bajaLote').value);
        $('bajaCosto').textContent = `Costo que se pierde: ${dinero((Number($('bajaCantidad').value) || 0) * (lote?.costo || 0))}`;
    }

    async _guardarBaja() {
        await this._una(async () => {
            const r = await this.inventario.registrarBaja(
                [{ loteId: $('bajaLote').value, cantidad: $('bajaCantidad').value }],
                { motivo: $('bajaMotivo').value, nota: $('bajaNota').value });
            if (!r.success) { if (!r.enProceso) this.ui.advertencia(r.message); return; }
            this._cerrar('modalBaja');
            this.ui.exito(r.message);
            this._recargarTraza();
        });
    }

    // ═════════════════════════════════════════════════════════════
    // CAMBIAR UN LOTE: conteo, corrección, retirar o regresar
    // ═════════════════════════════════════════════════════════════
    _iniciarLote() {
        $('loteAccion').addEventListener('change', () => this._alElegirAccionDeLote());
        $('formLote').addEventListener('submit', e => { e.preventDefault(); this._guardarLote(); });
    }

    abrirLote(loteId) {
        if (!this._puedeEditar('Tu perfil no puede cambiar lotes')) return;
        const lote = this.inventario.obtenerLote(loteId);
        const p = lote && this.productos.obtenerPorId(lote.productoId);
        if (!p) { this.ui.error('El lote ya no está disponible'); return; }
        this._loteId = loteId;
        $('loteResumen').textContent = `${p.nombre} · lote ${lote.numero || 's/n'} · ${formatearCaducidad(lote.caducidad)} · hay ${lote.disponible} pieza(s)`;
        $('loteAccion').innerHTML = `
            <option value="ajustar">Conté y hay otra cantidad</option>
            <option value="${lote.apartado ? 'liberar' : 'apartar'}">${lote.apartado ? 'Regresarlo a la venta' : 'Retirarlo de la venta (sospecha, daño, aviso sanitario)'}</option>
            ${this.app.usuariosManager.esAdministrador() ? '<option value="corregir">El lote o la caducidad se capturaron mal</option>' : ''}`;
        $('loteContado').value = '';
        $('loteNumero').value = lote.numero || '';
        $('loteCaducidad').value = lote.caducidad ? formatearCaducidad(lote.caducidad) : '';
        $('loteMotivo').value = '';
        this._alElegirAccionDeLote();
        this.app.abrirModal('modalLote');
    }

    _alElegirAccionDeLote() {
        const accion = $('loteAccion').value;
        document.querySelectorAll('[data-lote-panel]').forEach(p => p.classList.toggle('hidden', p.dataset.lotePanel !== accion));
        $('loteContado').required = accion === 'ajustar';
    }

    async _guardarLote() {
        await this._una(async () => {
            const motivo = $('loteMotivo').value, id = this._loteId;
            const r = await ({
                ajustar:  () => this.inventario.ajustarLote(id, $('loteContado').value, motivo),
                apartar:  () => this.inventario.apartarLote(id, true, motivo),
                liberar:  () => this.inventario.apartarLote(id, false, motivo),
                corregir: () => this.inventario.corregirLote(id, { numero: $('loteNumero').value, caducidad: $('loteCaducidad').value }, motivo)
            })[$('loteAccion').value]();
            if (!r.success) { if (!r.enProceso && r.message) this.ui.advertencia(r.message); return; }
            this._cerrar('modalLote');
            this.ui.exito(r.message);
            this._recargarTraza();
        });
    }

    // ═════════════════════════════════════════════════════════════
    // LOTES Y MOVIMIENTOS DE UN PRODUCTO (trazabilidad)
    // ═════════════════════════════════════════════════════════════
    async abrirTrazabilidad(productoId) {
        const p = this.productos.obtenerPorId(productoId);
        if (!p) { this.ui.error('El producto ya no está disponible'); return; }
        this._traza = { productoId, renglones: [] };
        $('trazaTitulo').textContent = `Lotes y movimientos: ${[p.nombre, p.concentracion].filter(Boolean).join(' ')}`;
        this._pintarLotesDeTraza();
        this.app.abrirModal('modalTrazabilidad');
        await this._cargarMovimientosDeTraza();
    }

    _recargarTraza() {
        if (this._traza && !$('modalTrazabilidad').classList.contains('hidden')) this._cargarMovimientosDeTraza();
    }

    _pintarLotesDeTraza() {
        const { productoId } = this._traza, hoy = this.inventario.hoy();
        const p = this.productos.obtenerPorId(productoId);
        if (!p) return;
        $('trazaResumen').textContent = `A la venta: ${p.stock} · Caducado: ${p.stockCaducado} · Retirado: ${p.stockApartado} · Total: ${p.stockTotal}`;
        const lotes = this.inventario.lotesConExistencias(productoId);
        $('trazaLotes').innerHTML = lotes.length === 0 ? '<p class="empty-state">Sin existencias</p>' : `
            <div class="table-wrap"><table>
                <thead><tr><th>Lote</th><th>Caducidad</th><th>Recibidas</th><th>Quedan</th><th>Costo</th><th>Ingreso</th><th>Proveedor</th><th>Acciones</th></tr></thead>
                <tbody>${lotes.map(l => `
                    <tr>
                        <td>${esc(l.numero || 's/n')}${l.apartado ? '<br><span class="badge badge-danger">🚫 Retirado</span>' : ''}</td>
                        <td>${formatearCaducidad(l.caducidad)}<br><small class="${estaCaducado(l, hoy) ? 'text-danger' : 'text-muted'}">${esc(textoVencimiento(l.caducidad, hoy))}</small></td>
                        <td>${l.recibido ?? '-'}</td><td><strong>${l.disponible}</strong></td><td>${dinero(l.costo)}</td>
                        <td>${l.ingreso ? new Date(l.ingreso).toLocaleDateString('es-MX') : '-'}</td>
                        <td>${esc(l.proveedorNombre || '-')}</td>
                        <td>${this._botonesDeLote(l, false)}</td>
                    </tr>`).join('')}</tbody>
            </table></div>`;
    }

    async _cargarMovimientosDeTraza() {
        const actual = this._traza, destino = $('trazaMovimientos');
        destino.innerHTML = '<div class="loading">Cargando movimientos…</div>';
        try {
            const { renglones, diferencia } = await this.inventario.obtenerTrazabilidad(actual.productoId);
            if (this._traza !== actual) return;      // se abrió otro producto mientras tanto
            actual.renglones = renglones;
            const visibles = renglones.slice(0, 200);
            destino.innerHTML = (diferencia ? `<div class="alert alert-warning">⚠️ Los movimientos no explican ${Math.abs(diferencia)} pieza(s) de las existencias. Haz un conteo del lote y ajústalo.</div>` : '')
                + (renglones.length === 0 ? '<p class="empty-state">Sin movimientos todavía</p>' : `
                <div class="table-wrap"><table>
                    <thead><tr><th>Fecha</th><th>Movimiento</th><th>Cantidad</th><th>Lote</th><th>Saldo</th><th>Usuario</th><th>Motivo</th></tr></thead>
                    <tbody>${visibles.map(r => `
                        <tr>
                            <td>${new Date(r.fecha).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })}</td>
                            <td>${TIPOS_MOVIMIENTO[r.tipo]?.icono || ''} ${esc(TIPOS_MOVIMIENTO[r.tipo]?.etiqueta || r.tipo)}</td>
                            <td class="text-bold ${r.cantidad > 0 ? 'text-success' : r.cantidad < 0 ? 'text-danger' : ''}">${r.cantidad > 0 ? '+' : ''}${r.cantidad}</td>
                            <td>${r.despues ? this._cambioDeLote(r) : r.numero || r.caducidad ? `${esc(r.numero || 's/n')}<br><small class="text-muted">${formatearCaducidad(r.caducidad)}</small>` : '-'}</td>
                            <td>${r.saldo}</td><td>${esc(r.usuario || '-')}</td><td>${esc(r.motivo || '-')}</td>
                        </tr>`).join('')}</tbody>
                </table></div>${renglones.length > visibles.length ? `<p class="field-hint">Se muestran los ${visibles.length} más recientes de ${renglones.length}. El archivo exportado los trae todos.</p>` : ''}`);
        } catch (error) {
            if (this._traza !== actual) return;
            destino.innerHTML = `<div class="alert alert-warning">${esc(mensajeDeError('INV-005', 'No se pudo leer el historial. Revisa tu conexión.', error))}</div>`;
        }
    }

    _cambioDeLote({ antes, despues }) {
        const texto = l => `${esc(l.numero || 's/n')} · ${formatearCaducidad(l.caducidad)}`;
        return `<small>Decía: ${texto(antes)}<br>Quedó: ${texto(despues)}</small>`;
    }

    _descargarTraza() {
        const p = this._traza && this.productos.obtenerPorId(this._traza.productoId);
        if (!p) return;
        const csv = aCSV(['Fecha', 'Movimiento', 'Cantidad', 'Lote', 'Caducidad', 'Saldo', 'Usuario', 'Motivo'],
            this._traza.renglones.map(r => [r.fecha, TIPOS_MOVIMIENTO[r.tipo]?.etiqueta || r.tipo, r.cantidad, r.numero || '', r.caducidad || '', r.saldo, r.usuario, r.motivo]));
        descargarArchivoTexto('\uFEFF' + csv, `movimientos-${p.clave}.csv`, 'text/csv;charset=utf-8');
    }

    // ═════════════════════════════════════════════════════════════
    // RECETA AL COBRAR
    // ═════════════════════════════════════════════════════════════
    _iniciarReceta() {
        $('recetaDestino').addEventListener('change', () => this._alElegirDestinoReceta());
        $('formReceta').addEventListener('submit', e => {
            e.preventDefault();
            const receta = {
                revisada: $('recetaRevisada').checked,
                retenida: $('recetaDestino').value === 'retenida',
                folio: $('recetaFolio').value,
                medico: { nombre: $('recetaMedico').value, cedula: $('recetaCedula').value, domicilio: $('recetaDomicilio').value }
            };
            this.app.cerrarModal('modalReceta');
            this._terminarReceta(receta);
        });
    }

    _alElegirDestinoReceta() {
        const registro = !$('recetaRegistro').classList.contains('hidden');
        const retenida = $('recetaDestino').value === 'retenida';
        $('recetaGrupoFolio').classList.toggle('hidden', !retenida);
        $('recetaGrupoMedico').classList.toggle('hidden', retenida);
        $('recetaFolio').required = registro && retenida;
        ['recetaMedico', 'recetaCedula', 'recetaDomicilio'].forEach(id => { $(id).required = registro && !retenida; });
    }

    _terminarReceta(valor) {
        this._resolverReceta?.(valor);
        this._resolverReceta = null;
    }

    /**
     * Pide la confirmación de receta si algún producto la exige.
     * @returns {Promise<object|null|undefined>} datos para la venta; undefined si no hace falta; null si se canceló
     */
    async pedirReceta(items) {
        const { conReceta, exigeRegistro } = recetasDeVenta(items);
        if (conReceta.length === 0) return undefined;
        $('recetaProductos').innerHTML = conReceta.map(i =>
            `<li><strong>${esc(i.producto.nombre)}</strong> ×${i.cantidad} <span class="badge badge-warning">${esc(CONDICIONES_VENTA[i.producto.condicion]?.corto || 'Receta')}</span></li>`).join('');
        $('formReceta').reset();
        $('recetaRegistro').classList.toggle('hidden', !exigeRegistro);
        this._alElegirDestinoReceta();
        this._terminarReceta(null);
        const respuesta = new Promise(resolver => { this._resolverReceta = resolver; });
        this.app.abrirModal('modalReceta');
        if (exigeRegistro) {
            const folio = await this._folioSugerido();
            if (!$('recetaFolio').value) $('recetaFolio').value = folio;
        }
        return respuesta;
    }

    /** El siguiente folio, aunque la última receta retenida sea de hace meses */
    async _folioSugerido() {
        const conocido = siguienteFolio(this.app.ventasManager.obtenerTodas());
        if (!StorageManager.hayRed()) return conocido;
        try {
            const [ultima] = await StorageManager.leerRango(STORAGE_KEYS.VENTAS, 'receta.folioNumero', 1, null, { direccion: 'desc', limite: 1 });
            return String(Math.max(Number(conocido), (ultima?.receta.folioNumero || 0) + 1));
        } catch { return conocido; }
    }

    // ═════════════════════════════════════════════════════════════
    // REPORTES DE INVENTARIO
    // ═════════════════════════════════════════════════════════════
    esReporte(tipo) { return Object.hasOwn(REPORTES_INVENTARIO, tipo); }
    usaPeriodo(tipo) { return !this.esReporte(tipo) || REPORTES_INVENTARIO[tipo].periodo === true; }
    permisoDeReporte(tipo) { return REPORTES_INVENTARIO[tipo]?.permiso; }

    /** @returns {Promise<object>} el reporte listo para pintar */
    async generarReporte(tipo, tipoPeriodo, parametros) {
        const productos = this.productos.obtenerTodos();
        const grupos = this.inventario.clasificarLotes();
        if (tipo === 'inv-existencias') return reporteExistencias({ productos });
        if (tipo === 'inv-caducar')     return reportePorCaducar({ grupos, hoy: this.inventario.hoy(), alertas: this.inventario.alertas() });
        if (tipo === 'inv-valor')       return reporteValor({ productos });
        if (tipo === 'inv-rotacion') {
            return reporteBajaRotacion({
                productos, ventas: this.app.ventasManager.obtenerTodas(), desde: new Date(Date.now() - DIAS_ROTACION * 86400000)
            });
        }
        const { inicio, fin } = rangoDePeriodo(tipoPeriodo, parametros);
        const enPeriodo = r => { const f = new Date(r.fecha); return f >= inicio && f <= fin; };
        const periodo = tituloPeriodo(tipoPeriodo, parametros);
        if (tipo === 'inv-perdidas') return reportePerdidas({ bajas: this.inventario.obtenerBajas(enPeriodo), grupos, periodo });
        const datos = { productos, periodo, movimientos: this.inventario.movimientos.filter(enPeriodo), ventas: (await this._ventasEntre(inicio, fin)).filter(enPeriodo) };
        return tipo === 'inv-movimientos' ? reporteMovimientos(datos) : reporteAntibioticos(datos);
    }

    /** Las ventas recientes ya están en el equipo; las antiguas se leen solo al pedir el reporte */
    async _ventasEntre(inicio, fin) {
        const manager = this.app.ventasManager;
        if (inicio >= new Date(`${manager.primerDiaConDetalle()}T00:00:00`)) return manager.obtenerTodas();
        return StorageManager.leerRango(STORAGE_KEYS.VENTAS, 'fecha', inicio.toISOString(), new Date(fin.getTime() + 1).toISOString());
    }

    pintarReporte(reporte, contenedor) {
        const visibles = reporte.filas.slice(0, 300);
        contenedor.innerHTML = `
            <div class="stats-grid">${reporte.tarjetas.map(t => `
                <div class="stat-card ${t.clase || ''}"><h4>${esc(t.etiqueta)}</h4>${cifraTarjeta(t.valor)}</div>`).join('')}
            </div>
            <h4 class="block-title">${esc(reporte.titulo)}</h4>
            ${reporte.nota ? `<p class="section-desc">${esc(reporte.nota)}</p>` : ''}
            ${reporte.filas.length === 0 ? '<p class="empty-state">No hay datos para mostrar</p>' : `
            <div class="table-wrap"><table>
                <thead><tr>${reporte.columnas.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
                <tbody>${visibles.map(f => `<tr>${f.map(v => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody>
            </table></div>
            ${reporte.filas.length > visibles.length ? `<p class="field-hint">Se muestran ${visibles.length} de ${reporte.filas.length} renglones. El archivo exportado los trae todos.</p>` : ''}`}`;
    }

    descargarReporte(tipo, reporte) {
        const numero = v => typeof v === 'string' && /^\$-?\d+\.\d{2}$/.test(v) ? Number(v.slice(1)) : v;
        descargarArchivoTexto('\uFEFF' + aCSV(reporte.columnas, reporte.filas.map(f => f.map(numero))),
            `${tipo.replace('inv-', '')}-${this.inventario.hoy()}.csv`, 'text/csv;charset=utf-8');
    }
}
