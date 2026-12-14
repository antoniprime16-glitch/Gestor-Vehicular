const API = 'http://localhost:3000/api';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtFecha = f => {
  if (!f) return 'N/A';
  const p = String(f).split('T')[0].split('-');
  return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : f;
};

const diasHasta = f => Math.ceil((new Date(String(f).split('T')[0] + 'T00:00:00') - new Date().setHours(0, 0, 0, 0)) / 864e5);

let globalData = {
  vehiculos: [],
  solicitudes: [],
  responsivas: [],
  licencias: [],
  mantenimientos: [],
  alertasVencimientos: []
};

const REFRESH_MS = 10000;
let autoRefreshTimer = null;
let isRefreshing = false;
let currentKpiModal = null;

window.addEventListener('DOMContentLoaded', () => {
  const user = sessionStorage.getItem('nombreUsuario');
  const rol = (sessionStorage.getItem('rolUsuario') || '').toLowerCase().trim();

  if (!user || !rol) {
    window.location.href = 'login.html';
    return;
  }

  $('userNameDisplay').textContent = user;
  $('userRoleBadge').textContent = rol;

  const sidebar = $('sidebar');
  if (sidebar && localStorage.getItem('sidebarMinimizado') === 'true') {
    sidebar.classList.add('minimizado');
  }

  aplicarPermisosRol(rol);

  cargarDashboard();
  iniciarAutoRefresh();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) cargarDashboard();
  });
});

function iniciarAutoRefresh() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(() => {
    if (document.hidden) return;
    cargarDashboard();
  }, REFRESH_MS);
}

/* Minimizar / Expandir Menú Lateral */
function toggleSidebar() {
  const sidebar = $('sidebar');
  if (!sidebar) return;
  sidebar.classList.toggle('minimizado');
  localStorage.setItem('sidebarMinimizado', sidebar.classList.contains('minimizado'));
}

/* Control de Privilegios / Roles en la Interfaz */
function aplicarPermisosRol(rol) {
  if (rol === 'auxiliar' || rol === 'aux') {
    ['mod-dashboard', 'mod-licencias', 'mod-mantenimiento', 'mod-usuarios']
      .forEach(id => { const el = $(id); if (el) el.style.display = 'none'; });
  } else if (rol !== 'administrador' && rol !== 'admin' && rol !== 'gestor') {
    const modUsuarios = $('mod-usuarios');
    if (modUsuarios) modUsuarios.style.display = 'none';
  }
}

/* Control de Vistas y Módulos */
function cargarModulo(url, btnId) {
  $('dashboardView').classList.remove('activo');
  $('moduleIframe').classList.add('activo');
  $('moduleIframe').src = url;

  document.querySelectorAll('.tarjeta-boton-navegacion').forEach(btn => btn.classList.remove('activo'));
  if (btnId) $(btnId)?.classList.add('activo');
  $('notifDropdown').classList.remove('activo');

  if (window.innerWidth <= 1024) {
    $('sidebar')?.classList.add('minimizado');
  }
}

function cargarDashboardVista() {
  $('moduleIframe').classList.remove('activo');
  $('moduleIframe').src = '';
  $('dashboardView').classList.add('activo');
  document.querySelectorAll('.tarjeta-boton-navegacion').forEach(btn => btn.classList.remove('activo'));
  $('mod-dashboard').classList.add('activo');

  if (window.innerWidth <= 1024) {
    $('sidebar')?.classList.add('minimizado');
  }

  cargarDashboard();
}

/* Notificaciones */
function toggleNotificaciones() {
  $('notifDropdown').classList.toggle('activo');
}

window.addEventListener('click', e => {
  if (!$('btnNotifBell').contains(e.target) && !$('notifDropdown').contains(e.target)) {
    $('notifDropdown').classList.remove('activo');
  }
});

function cerrarSesion() {
  sessionStorage.clear();
  window.location.href = 'login.html';
}

/* Peticiones a la API */
async function getJSON(ruta) {
  try {
    const r = await fetch(`${API}/${ruta}`);
    if (!r.ok) return [];
    const data = await r.json();
    return Array.isArray(data) ? data : [];
  } catch (e) {
    console.error(`Error cargando ${ruta}:`, e);
    return [];
  }
}

async function getAlertasVencimientos() {
  try {
    const r = await fetch(`${API}/alertas-vencimientos`);
    if (!r.ok) return [];
    const data = await r.json();
    return Array.isArray(data?.alertas) ? data.alertas : [];
  } catch (e) {
    console.error('Error cargando alertas-vencimientos:', e);
    return [];
  }
}

async function cargarDashboard() {
  if (isRefreshing) return;
  isRefreshing = true;
  try {
    const [veh, sol, resp, lic, alertasVenc] = await Promise.all([
      getJSON('vehiculos'),
      getJSON('solicitudes'),
      getJSON('responsivas'),
      getJSON('conductores'),
      getAlertasVencimientos()
    ]);

    const mantenimientos = [];
    veh.forEach(v => {
      const placa = v.placa || v.serie || `ID ${v.id}`;
      (v.historialFallas || []).forEach(m => {
        mantenimientos.push({
          ...m,
          placa,
          id_vehiculo: v.id
        });
      });
    });

    globalData = {
      vehiculos: veh,
      solicitudes: sol,
      responsivas: resp,
      licencias: lic,
      mantenimientos,
      alertasVencimientos: alertasVenc
    };

    pintar(globalData);
    $('lastUpdate').textContent = 'Última actualización: ' + new Date().toLocaleTimeString('es-MX');

    if (currentKpiModal) renderKpiModal(currentKpiModal);
  } catch (e) {
    console.error('Error al cargar dashboard:', e);
  } finally {
    isRefreshing = false;
  }
}

/* Detección unificada de vehículos "En mantenimiento" */
function obtenerPlacasMantenimiento(vehiculos, solicitudes, mantenimientos, alertasVencimientos) {
  const set = new Set();

  // 1. Solicitudes aprobadas de mantenimiento
  (solicitudes || []).forEach(s => {
    const dep = String(s.departamento || '').toLowerCase();
    const esMantReq = dep.includes('mantenimiento') || String(s.folio || '').startsWith('GSP-MAN');
    if (esMantReq && s.estado === 'Aprobada' && s.tipo_vehiculo) {
      set.add(String(s.tipo_vehiculo).trim().toUpperCase());
    }
  });

  // 2. Estado directo del vehículo o servicio excedido por kilometraje
  (vehiculos || []).forEach(v => {
    const placa = String(v.placa || v.serie || '').trim().toUpperCase();
    if (!placa) return;
    if (/mant|taller|falla|verific/i.test(v.estado || '')) {
      set.add(placa);
    }
    const diffKm = (parseInt(v.km_servicio, 10) || 0) - (parseInt(v.kilometraje, 10) || 0);
    if ((parseInt(v.km_servicio, 10) || 0) > 0 && diffKm <= 0) {
      set.add(placa);
    }
  });

  // 3. Alertas de servicio vencido del backend
  (alertasVencimientos || []).forEach(a => {
    if (a.tipo === 'servicio' && a.nivel === 'requiere') {
      const match = String(a.vehiculo || '').match(/\(([^)]+)\)/);
      if (match && match[1]) set.add(match[1].trim().toUpperCase());
    }
  });

  return set;
}

/* Detección de viajes activos */
function viajesActivos({ solicitudes, responsivas }) {
  const viajes = [];
  const vistos = new Set();

  (responsivas || []).forEach(r => {
    if (!r.km_llegada && !r.fecha_llegada) {
      viajes.push({
        origen: 'responsiva',
        id_responsiva: r.id_responsiva,
        id_solicitud: r.id_solicitud,
        folio: r.folio,
        placa: r.placa_vehiculo,
        vehiculo: r.vehiculo,
        marca: (r.vehiculo || '').split(' ')[0] || '',
        modelo: r.vehiculo || '',
        anio: '',
        conductor: r.conductor,
        destino: r.destino_ruta,
        hora_salida: r.hora_salida,
        fecha_salida: r.fecha_salida
      });
      if (r.placa_vehiculo) vistos.add(String(r.placa_vehiculo).toUpperCase());
    }
  });

  (solicitudes || []).forEach(s => {
    if (s.estado !== 'Aprobada') return;
    if (!s.id_vehiculo_asignado) return;

    const dep = String(s.departamento || '').toLowerCase();
    if (dep.includes('mantenimiento') || String(s.folio || '').startsWith('GSP-MAN')) return;

    const tieneResp = (responsivas || []).some(r => r.id_solicitud === s.id_solicitud);
    if (tieneResp) return;

    const placa = s.placa_vehiculo_asignado;
    if (!placa) return;
    if (vistos.has(String(placa).toUpperCase())) return;

    viajes.push({
      origen: 'asignacion',
      id_solicitud: s.id_solicitud,
      folio: s.folio,
      placa: placa,
      vehiculo: `${s.marca_vehiculo || ''} ${s.submarca_vehiculo || ''} ${s.modelo_vehiculo || ''}`.trim() || 'Vehículo',
      marca: s.marca_vehiculo || '',
      modelo: s.modelo_vehiculo || '',
      anio: s.modelo_vehiculo || '',
      conductor: s.conductor_nombre || 'Por asignar',
      destino: s.direccion_destino || '',
      hora_salida: s.hora_salida || '',
      fecha_salida: s.fecha_salida || ''
    });
    vistos.add(String(placa).toUpperCase());
  });

  return viajes;
}

/* Ventana Modal de KPIs */
function abrirKpiModal(tipo) {
  currentKpiModal = tipo;
  renderKpiModal(tipo);
  $('kpiModal').classList.add('activo');
}

function renderKpiModal(tipo) {
  const title = $('kpiModalTitle');
  const body = $('kpiModalBody');
  body.innerHTML = '';

  const placasMant = obtenerPlacasMantenimiento(
    globalData.vehiculos,
    globalData.solicitudes,
    globalData.mantenimientos,
    globalData.alertasVencimientos
  );
  const esMant = v => placasMant.has(String(v.placa || v.serie || '').trim().toUpperCase());

  const viajes = viajesActivos(globalData);
  const placasUso = new Set(viajes.map(v => String(v.placa || '').toUpperCase()).filter(Boolean));

  if (tipo === 'total') {
    title.innerHTML = '<i class="fa-solid fa-car"></i> Total de Vehículos';
    body.innerHTML = globalData.vehiculos.map(v => {
      const desc = `${v.marca || ''} ${v.submarca || ''} ${v.modelo || ''}`.trim() || 'Vehículo';
      return `<div class="elemento-lista-kpi">
        <div class="info-lista-kpi">
          <strong>${esc(desc)}</strong>
          <small>Placas: ${esc(v.placa || v.serie || 'N/A')}</small>
        </div>
      </div>`;
    }).join('') || '<p style="color:#64748b;text-align:center;padding:12px;">No hay vehículos.</p>';
  } else if (tipo === 'disp') {
    title.innerHTML = '<i class="fa-solid fa-circle-check"></i> Vehículos Disponibles';
    const disp = globalData.vehiculos.filter(v => !esMant(v) && !placasUso.has(String(v.placa || v.serie || '').toUpperCase()));
    body.innerHTML = disp.map(v => {
      const desc = `${v.marca || ''} ${v.submarca || ''} ${v.modelo || ''}`.trim() || 'Vehículo';
      return `<div class="elemento-lista-kpi">
        <div class="info-lista-kpi">
          <strong>${esc(desc)}</strong>
          <small>Placas: ${esc(v.placa || v.serie || 'N/A')}</small>
        </div>
        <span style="background:#ecfdf5; color:#047857; border:1px solid #a7f3d0; padding:4px 10px; border-radius:6px; font-size:0.72rem; font-weight:700;">Disponible</span>
      </div>`;
    }).join('') || '<p style="color:#64748b;text-align:center;padding:12px;">Sin vehículos disponibles.</p>';
  } else if (tipo === 'uso') {
    title.innerHTML = '<i class="fa-solid fa-route"></i> Vehículos en Ruta';
    window.__viajesActivos = viajes;
    body.innerHTML = viajes.length
      ? viajes.map((r, idx) =>
        `<div class="elemento-lista-kpi" style="cursor:pointer;" onclick="mostrarDetalleViaje(${idx})" title="Ver detalle del viaje">
          <div class="info-lista-kpi">
            <strong>${esc(r.vehiculo || 'Vehículo')}</strong>
            <small>Placas: ${esc(r.placa)} • Conductor: ${esc(r.conductor)}</small>
          </div>
          <span style="background:#eff6ff; color:#1e3a8a; border:1px solid #bfdbfe; padding:4px 10px; border-radius:6px; font-size:0.72rem; font-weight:700;">
            <i class="fa-solid fa-eye"></i> Ver
          </span>
        </div>`).join('')
      : '<p style="color:#64748b;text-align:center;padding:12px;">No hay unidades en ruta en este momento.</p>';
  }
}

/* Ventana flotante de detalle del viaje */
function mostrarDetalleViaje(idx) {
  const viajes = window.__viajesActivos || [];
  const v = viajes[idx];
  if (!v) return;

  const modal = document.createElement('div');
  modal.className = 'superposicion-modal activo';
  modal.style.zIndex = '99999';
  modal.innerHTML = `
    <div class="contenido-modal" style="max-width:520px;">
      <div class="cabecera-modal">
        <h3><i class="fa-solid fa-car-side"></i> Detalle del Viaje</h3>
        <button class="cierre-modal" onclick="this.closest('.superposicion-modal').remove()">
          <i class="fa-solid fa-xmark"></i>
        </button>
      </div>
      <div class="cuerpo-modal" style="padding:4px;">
        <div style="display:grid; gap:10px;">
          <div style="display:flex; justify-content:space-between; padding:12px 14px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px;">
            <span style="color:#64748b; font-weight:600; font-size:0.84rem;"><i class="fa-solid fa-tag"></i> Marca</span>
            <strong style="color:#0f172a; font-size:0.86rem;">${esc(v.marca || 'N/A')}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; padding:12px 14px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px;">
            <span style="color:#64748b; font-weight:600; font-size:0.84rem;"><i class="fa-solid fa-car"></i> Modelo</span>
            <strong style="color:#0f172a; font-size:0.86rem;">${esc(v.modelo || 'N/A')}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; padding:12px 14px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px;">
            <span style="color:#64748b; font-weight:600; font-size:0.84rem;"><i class="fa-solid fa-user"></i> Conductor</span>
            <strong style="color:#0f172a; font-size:0.86rem;">${esc(v.conductor || 'N/A')}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; padding:12px 14px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px;">
            <span style="color:#64748b; font-weight:600; font-size:0.84rem;"><i class="fa-solid fa-location-dot"></i> Destino</span>
            <strong style="color:#0f172a; font-size:0.86rem; text-align:right; max-width:60%;">${esc(v.destino || 'N/A')}</strong>
          </div>
          <div style="display:flex; justify-content:space-between; padding:12px 14px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px;">
            <span style="color:#64748b; font-weight:600; font-size:0.84rem;"><i class="fa-solid fa-clock"></i> Hora de salida</span>
            <strong style="color:#0f172a; font-size:0.86rem;">${esc(v.hora_salida || 'N/A')}</strong>
          </div>
          ${v.folio ? `<div style="display:flex; justify-content:space-between; padding:12px 14px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:8px;">
            <span style="color:#1e3a8a; font-weight:600; font-size:0.84rem;"><i class="fa-solid fa-hashtag"></i> Folio</span>
            <strong style="color:#1e3a8a; font-family:'JetBrains Mono',monospace; font-size:0.86rem;">${esc(v.folio)}</strong>
          </div>` : ''}
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  modal.addEventListener('click', e => { if (e.target === modal) modal.remove(); });
}

function cerrarKpiModal() {
  currentKpiModal = null;
  $('kpiModal').classList.remove('activo');
}

async function marcarRegreso(idResp, placa) {
  if (!confirm(`¿Confirmar que el vehículo con placas ${placa} ha regresado a las instalaciones?`)) return;

  const resp = globalData.responsivas.find(r => r.id_responsiva === idResp);
  if (resp) { resp.fecha_llegada = new Date().toISOString(); resp.km_llegada = 1; }

  try {
    await fetch(`${API}/responsivas/${idResp}/regreso`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fecha_llegada: new Date().toISOString(), km_llegada: 0 })
    });
  } catch (e) {}

  pintar(globalData);
  renderKpiModal('uso');
}

/* Renderizado de Interfaz Sincronizado */
function filas(tbId, items, cols, vacio, urlModulo, idBtn) {
  $(tbId).innerHTML = items.length
    ? items.map(i => `<tr onclick="cargarModulo('${urlModulo}', '${idBtn}')">${cols(i)}</tr>`).join('')
    : `<tr><td class="vacio" colspan="4">${vacio}</td></tr>`;
}

function pintar({ vehiculos, solicitudes, responsivas, licencias, mantenimientos, alertasVencimientos }) {
  // 1. Cálculo unificado del estado de la flota
  const placasMant = obtenerPlacasMantenimiento(vehiculos, solicitudes, mantenimientos, alertasVencimientos);
  const esMant = v => placasMant.has(String(v.placa || v.serie || '').trim().toUpperCase());

  const viajes = viajesActivos({ solicitudes, responsivas });
  const placasUso = new Set(viajes.map(v => String(v.placa || '').toUpperCase()).filter(Boolean));

  const mantCount = vehiculos.filter(esMant).length;
  const usoCount = vehiculos.filter(v => !esMant(v) && placasUso.has(String(v.placa || v.serie || '').toUpperCase())).length;
  const dispCount = Math.max(0, vehiculos.length - mantCount - usoCount);

  // 2. Cálculo unificado de solicitudes
  const pend = solicitudes.filter(s => (s.estado || 'Pendiente') === 'Pendiente');
  const aprob = solicitudes.filter(s => s.estado === 'Aprobada').length;
  const deneg = solicitudes.filter(s => ['Denegada', 'Rechazada'].includes(s.estado)).length;

  // 3. Licencias vencidas o por vencer (<= 60 días)
  const licVenc = licencias
    .filter(l => {
      if (!l.fecha_vencimiento || l.es_permanente) return false;
      return diasHasta(l.fecha_vencimiento) <= 60;
    })
    .sort((a, b) => diasHasta(a.fecha_vencimiento) - diasHasta(b.fecha_vencimiento));

  // 4. Alertas desde /api/alertas-vencimientos (servicios por km, tarjetas de circulación y pólizas)
  const alertasServicios = (alertasVencimientos || []).filter(a => a.tipo === 'servicio');
  const alertasTarjetas = (alertasVencimientos || []).filter(a => a.tipo === 'tarjeta');
  const alertasPolizas = (alertasVencimientos || []).filter(a => a.tipo === 'poliza');

  // 5. Ordenamiento de mantenimientos recientes para la tabla inferior
  const mantOrdenados = [...(mantenimientos || [])].sort((a, b) => {
    if (!a.fecha && !b.fecha) return 0;
    if (!a.fecha) return 1;
    if (!b.fecha) return -1;
    return new Date(b.fecha) - new Date(a.fecha);
  });

  // 6. Actualizar KPIs superiores
  $('kpiTotal').textContent = vehiculos.length;
  $('kpiDisp').textContent = dispCount;
  $('kpiUso').textContent = usoCount;
  $('kpiMant').textContent = mantCount;
  $('kpiPend').textContent = pend.length;
  $('kpiLic').textContent = licVenc.length;

  // =========================================================================
  // 7. CAMPANA DE NOTIFICACIONES COMPLETA:
  //    - Solicitudes pendientes
  //    - Mantenimientos / Servicios por hacer (km vencido o próximo <= 500 km)
  //    - Licencias vencidas o por vencer
  //    - Pólizas de seguro vencidas o por vencer
  //    - Tarjetas de circulación vencidas o por vencer
  // =========================================================================
  const notifs = [];

  // A) Solicitudes pendientes
  pend.forEach(s => {
    notifs.push(`
      <div class="elemento-notificacion" onclick="cargarModulo('solicitudes_de_vehiculos.html', 'mod-bandeja')">
        <div class="icono-notificacion icono-solicitud"><i class="fa-solid fa-envelope"></i></div>
        <div class="detalles-notificacion">
          <span class="titulo-notificacion">Solicitud pendiente: ${esc(s.solicitante)}</span>
          <span class="descripcion-notificacion">Proyecto ${esc(s.id_proyecto || s.proyecto || 'N/A')} &middot; Clic para atender</span>
        </div>
      </div>`);
  });

  // B) Mantenimientos / Servicios por realizar (por kilometraje)
  alertasServicios.forEach(a => {
    const esUrgente = a.nivel === 'requiere';
    const claseIcono = esUrgente ? 'icono-urgente' : 'icono-mantenimiento';
    notifs.push(`
      <div class="elemento-notificacion" onclick="cargarModulo('vehiculos_mantenimientos.html', 'mod-mantenimiento')">
        <div class="icono-notificacion ${claseIcono}"><i class="fa-solid fa-screwdriver-wrench"></i></div>
        <div class="detalles-notificacion">
          <span class="titulo-notificacion">${esUrgente ? 'Mantenimiento requerido' : 'Mantenimiento próximo'}: ${esc(a.vehiculo)}</span>
          <span class="descripcion-notificacion">${esc(a.mensaje)} &middot; ${esc(a.oficina)}</span>
        </div>
      </div>`);
  });

  // C) Licencias vencidas o por vencer
  licVenc.forEach(l => {
    const d = diasHasta(l.fecha_vencimiento);
    const esVencida = d < 0;
    const estatusTxt = esVencida
      ? `Vencida hace ${Math.abs(d)}d`
      : (d === 0 ? 'Vence HOY' : `Vence en ${d}d`);
    notifs.push(`
      <div class="elemento-notificacion" onclick="cargarModulo('administracion_de_licencias.html', 'mod-licencias')">
        <div class="icono-notificacion ${esVencida ? 'icono-urgente' : 'icono-licencia'}"><i class="fa-solid fa-id-card"></i></div>
        <div class="detalles-notificacion">
          <span class="titulo-notificacion">Licencia ${esVencida ? 'vencida' : 'por vencer'} (${estatusTxt})</span>
          <span class="descripcion-notificacion">Conductor: ${esc(l.nombre_completo)} &middot; ${fmtFecha(l.fecha_vencimiento)}</span>
        </div>
      </div>`);
  });

  // D) Pólizas de seguro vencidas o por vencer
  alertasPolizas.forEach(a => {
    const esVencida = a.nivel === 'requiere';
    notifs.push(`
      <div class="elemento-notificacion" onclick="cargarModulo('vehiculos_mantenimientos.html', 'mod-mantenimiento')">
        <div class="icono-notificacion ${esVencida ? 'icono-urgente' : 'icono-poliza'}"><i class="fa-solid fa-shield-halved"></i></div>
        <div class="detalles-notificacion">
          <span class="titulo-notificacion">${esVencida ? 'Póliza vencida' : 'Póliza por vencer'}: ${esc(a.vehiculo)}</span>
          <span class="descripcion-notificacion">${esc(a.mensaje)} &middot; ${esc(a.oficina)}</span>
        </div>
      </div>`);
  });

  // E) Tarjetas de circulación vencidas o por vencer
  alertasTarjetas.forEach(a => {
    const esVencida = a.nivel === 'requiere';
    notifs.push(`
      <div class="elemento-notificacion" onclick="cargarModulo('vehiculos_mantenimientos.html', 'mod-mantenimiento')">
        <div class="icono-notificacion ${esVencida ? 'icono-urgente' : 'icono-tarjeta'}"><i class="fa-solid fa-address-card"></i></div>
        <div class="detalles-notificacion">
          <span class="titulo-notificacion">${esVencida ? 'Tarjeta de circulación vencida' : 'Tarjeta por vencer'}: ${esc(a.vehiculo)}</span>
          <span class="descripcion-notificacion">${esc(a.mensaje)} &middot; ${esc(a.oficina)}</span>
        </div>
      </div>`);
  });

  const badge = $('notifBadge');
  const bellBtn = $('btnNotifBell');
  const countHeader = $('notifCountHeader');

  badge.textContent = notifs.length;
  if (countHeader) countHeader.textContent = notifs.length;

  if (notifs.length > 0) {
    badge.style.display = 'flex';
    bellBtn.classList.add('tiene-alertas');
  } else {
    badge.style.display = 'none';
    bellBtn.classList.remove('tiene-alertas');
  }

  $('notifListContainer').innerHTML = notifs.length
    ? notifs.join('')
    : '<div class="elemento-notificacion"><span class="descripcion-notificacion">Todo al día. Sin avisos pendientes.</span></div>';

  // 8. Sincronizar Gráfica de Dona (Estado de la Flota)
  const seg = [
    ['Disponibles', dispCount, '#1e3a8a'],
    ['En uso', usoCount, '#3b82f6'],
    ['Mantenimiento', mantCount, '#f59e0b']
  ];
  const total = vehiculos.length;
  let acc = 0;
  $('donut').style.background = `conic-gradient(${total ? seg.map(([, n, c]) => {
    const a = acc, b = acc + (n / total) * 100;
    acc = b;
    return `${c} ${a}% ${b}%`;
  }).join(',') : '#e2e8f0 0 100%'})`;
  $('donutTotal').textContent = total;
  $('legend').innerHTML = seg.map(([l, n, c]) => `<div class="elemento-leyenda"><span class="punto" style="background:${c}"></span>${l}: <b>${n}</b></div>`).join('');

  // 9. Sincronizar Gráfica de Barras (Estado de las Solicitudes)
  const max = Math.max(1, pend.length, aprob, deneg);
  $('bars').innerHTML = [
    ['Pendientes', pend.length, '#f59e0b'],
    ['Aprobadas', aprob, '#10b981'],
    ['Denegadas', deneg, '#ef4444']
  ].map(([l, n, bg]) => `<div class="fila-barra"><span>${l}</span><div class="pista-barra"><div class="relleno-barra" style="width:${(n / max) * 100}%; background:${bg}"></div></div><b>${n}</b></div>`).join('');

  // 10. Sincronizar Tablas del Dashboard
  filas('tbSol', pend.slice(0, 6), s =>
    `<td><strong style="font-family:'JetBrains Mono',monospace;">#${esc(s.id_solicitud || s.id)}</strong></td>
     <td>${esc(s.solicitante)}</td>
     <td><span style="background:#eff6ff;color:#1e3a8a;border:1px solid #bfdbfe;padding:3px 7px;border-radius:6px;font-weight:700;font-size:.74rem;">${esc(s.id_proyecto || s.proyecto || 'N/A')}</span></td>
     <td>${esc(s.tipo_vehiculo || s.vehiculo || '-')}</td>`,
    'Sin solicitudes.', 'solicitudes_de_vehiculos.html', 'mod-bandeja');

  filas('tbResp', responsivas.slice(0, 6), r =>
    `<td><strong style="font-family:'JetBrains Mono',monospace;color:#1e3a8a;">${esc(r.folio || ('#' + r.id_responsiva))}</strong></td>
     <td>${esc(r.conductor)}</td>
     <td>${esc(r.vehiculo)}</td>
     <td>${fmtFecha(r.fecha_salida)}</td>`,
    'No hay responsivas.', 'historial_responsivas.html', 'mod-responsivas');

  filas('tbLic', licVenc.slice(0, 6), l => {
    const d = diasHasta(l.fecha_vencimiento);
    return `<td><strong>${esc(l.nombre_completo || 'N/A')}</strong></td>
            <td>${esc(l.tipo_licencia || '-')}</td>
            <td>${fmtFecha(l.fecha_vencimiento)}</td>
            <td><span style="color:#be123c;font-weight:700;font-size:.71rem;background:#fff1f2;border:1px solid #fecdd3;padding:4px 8px;border-radius:6px;">${d < 0 ? ('Vencida hace ' + Math.abs(d) + 'd') : (d === 0 ? 'Vence hoy' : (d + ' días'))}</span></td>`;
  }, 'Sin alertas de licencias.', 'administracion_de_licencias.html', 'mod-licencias');

  // Tabla de Próximos Mantenimientos: prioriza alertas de servicio por km y luego historial
  const itemsTablaMant = alertasServicios.length
    ? alertasServicios.slice(0, 6).map(a => ({
        placa: (a.vehiculo.match(/\(([^)]+)\)/)?.[1]) || a.vehiculo,
        servicio: 'Servicio por kilometraje',
        fecha: a.oficina,
        estadoTxt: a.mensaje,
        urgente: a.nivel === 'requiere'
      }))
    : mantOrdenados.slice(0, 6).map(m => ({
        placa: m.placa,
        servicio: m.tipo_mantenimiento || m.tipo || m.servicio || '-',
        fecha: fmtFecha(m.fecha),
        estadoTxt: 'Registrado',
        urgente: false
      }));

  filas('tbMant', itemsTablaMant, m => {
    const badgeEstilo = m.urgente
      ? 'color:#be123c;background:#fff1f2;border:1px solid #fecdd3;'
      : 'color:#b45309;background:#fffbeb;border:1px solid #fde68a;';
    return `<td><strong style="font-family:'JetBrains Mono',monospace;">${esc(m.placa)}</strong></td>
            <td>${esc(m.servicio)}</td>
            <td>${esc(m.fecha)}</td>
            <td><span style="${badgeEstilo}font-weight:700;font-size:.71rem;padding:4px 8px;border-radius:6px;">${esc(m.estadoTxt)}</span></td>`;
  }, 'Sin mantenimientos pendientes.', 'vehiculos_mantenimientos.html', 'mod-mantenimiento');
}