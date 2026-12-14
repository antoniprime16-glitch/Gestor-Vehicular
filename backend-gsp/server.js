// server.js
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();

// Middlewares (límite ampliado a 25mb para soportar PDFs escaneados)
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, '..')));

// Configuración de PostgreSQL
const pool = new Pool({
  user: process.env.DB_USER || 'postgres',
  host: process.env.DB_HOST || 'localhost',
  database: process.env.DB_NAME || 'sistema_gestor_vehicular',
  password: process.env.DB_PASSWORD || 'ant0n10',
  port: process.env.DB_PORT || 5432,
});

// Probar conexión a la Base de Datos y asegurar columnas necesarias al arrancar
pool.connect(async (err, client, release) => {
    if (err) {
        return console.error('❌ Error de conexión a PostgreSQL:', err.stack);
    }
    console.log('✅ Conexión exitosa a la base de datos PostgreSQL.');
    try {
        await client.query(`
            ALTER TABLE responsiva
            ADD COLUMN IF NOT EXISTS pdf_firmado VARCHAR(255);
        `);
        await client.query(`
            ALTER TABLE vehiculo
            ADD COLUMN IF NOT EXISTS intervalo_servicio INTEGER DEFAULT 5000;
        `);
    } catch (alterErr) {
        console.error('⚠️ Aviso al verificar columnas:', alterErr.message);
    } finally {
        release();
    }
});

// Diccionarios para traducir oficinas
const mapOficinas = {
    "1": "San Angel", "2": "Rio Bamba", "3": "Toluca",
    "4": "Pachuca", "5": "Torreon", "6": "Queretaro", "7": "Baja California"
};
const reverseMapOficinas = {
    "San Angel": "1", "Rio Bamba": "2", "Toluca": "3",
    "Pachuca": "4", "Torreon": "5", "Queretaro": "6", "Baja California": "7"
};

// Función auxiliar para separar 1, 2, 3 o más nombres de los 2 apellidos
function extraerNombresYApellidos(body) {
    if (body.nombres !== undefined || body.apellido_p !== undefined || body.apellido_m !== undefined) {
        return {
            nombres: String(body.nombres || 'S/N').trim().substring(0, 50),
            apellido_p: String(body.apellido_p || '').trim().substring(0, 50),
            apellido_m: String(body.apellido_m || '').trim().substring(0, 50)
        };
    }

    const partes = String(body.nombre_completo || '').trim().split(/\s+/).filter(Boolean);
    if (partes.length === 0) return { nombres: 'S/N', apellido_p: '', apellido_m: '' };
    if (partes.length === 1) return { nombres: partes[0].substring(0, 50), apellido_p: '', apellido_m: '' };
    if (partes.length === 2) return { nombres: partes[0].substring(0, 50), apellido_p: partes[1].substring(0, 50), apellido_m: '' };

    const apellido_m = partes.pop();
    const apellido_p = partes.pop();
    const nombres = partes.join(' ');

    return {
        nombres: nombres.substring(0, 50),
        apellido_p: apellido_p.substring(0, 50),
        apellido_m: apellido_m.substring(0, 50)
    };
}

// Función auxiliar para resolver id_oficina y nombre_oficina simultáneamente
function resolverOficina(id_oficina, nombre_oficina) {
    let idFinal = id_oficina ? parseInt(id_oficina, 10) : null;
    if (!idFinal && nombre_oficina && reverseMapOficinas[nombre_oficina.trim()]) {
        idFinal = parseInt(reverseMapOficinas[nombre_oficina.trim()], 10);
    }
    const nombreFinal = (idFinal && mapOficinas[String(idFinal)]) || (nombre_oficina ? nombre_oficina.trim() : null);
    return { idFinal: Number.isFinite(idFinal) ? idFinal : null, nombreFinal };
}

// Función auxiliar: promueve automáticamente la siguiente solicitud "En espera" cuando un vehículo queda libre
async function procesarColaVehiculo(dbClient, idVehiculo) {
    if (!idVehiculo) return null;

    const enUsoRes = await dbClient.query(`
        SELECT 1
        FROM asignacion a
        INNER JOIN solicitud s ON s.id = a.id_solicitud
        WHERE a.id_vehiculo = $1
          AND s.estado = 'Aprobada'
        LIMIT 1
    `, [idVehiculo]);

    if (enUsoRes.rows.length > 0) return null;

    const siguienteRes = await dbClient.query(`
        SELECT s.id, s.folio
        FROM solicitud s
        INNER JOIN LATERAL (
            SELECT id_vehiculo
            FROM asignacion
            WHERE id_solicitud = s.id
            ORDER BY id DESC
            LIMIT 1
        ) a ON a.id_vehiculo = $1
        WHERE s.estado = 'En espera'
        ORDER BY s.id ASC
        LIMIT 1
        FOR UPDATE OF s
    `, [idVehiculo]);

    if (siguienteRes.rows.length === 0) return null;

    const siguiente = siguienteRes.rows[0];
    const folioGenerado = `GSP-SOL-${Math.floor(10000 + Math.random() * 90000)}`;

    const upd = await dbClient.query(`
        UPDATE solicitud
        SET estado = 'Aprobada',
            folio  = COALESCE(folio, $1)
        WHERE id = $2
        RETURNING id, folio
    `, [folioGenerado, siguiente.id]);

    return upd.rows[0] || null;
}

// ==========================================
// FOTOS Y PDFs (se guardan en disco, carpeta /uploads)
// ==========================================
const UPLOAD_ROOT = path.join(__dirname, 'uploads');
['licencias', 'vehiculos', 'tarjetas', 'polizas', 'responsivas'].forEach(c =>
    fs.mkdirSync(path.join(UPLOAD_ROOT, c), { recursive: true })
);
app.use('/uploads/vehiculos', express.static(path.join(UPLOAD_ROOT, 'vehiculos'), { maxAge: '1h' }));
app.use('/uploads/responsivas', express.static(path.join(UPLOAD_ROOT, 'responsivas'), { maxAge: '1h' }));

const MAX_FOTO_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const MIME_POR_EXT = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function guardarFoto(dataUrl, carpeta = 'licencias') {
    const i = typeof dataUrl === 'string' ? dataUrl.indexOf(',') : -1;
    const m = i > 0 ? /^data:image\/(jpeg|png|webp);base64$/.exec(dataUrl.slice(0, i)) : null;
    if (!m) throw Object.assign(new Error('Formato de imagen no válido'), { status: 400 });

    const buffer = Buffer.from(dataUrl.slice(i + 1), 'base64');
    if (buffer.length === 0 || buffer.length > MAX_FOTO_BYTES) {
        throw Object.assign(new Error('La imagen está vacía o supera 5 MB'), { status: 400 });
    }
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const nombre = `${crypto.randomUUID()}.${ext}`;
    fs.writeFileSync(path.join(UPLOAD_ROOT, carpeta, nombre), buffer);
    return nombre;
}

function guardarPdfResponsiva(dataUrl) {
    const i = typeof dataUrl === 'string' ? dataUrl.indexOf(',') : -1;
    const m = i > 0 ? /^data:application\/pdf(?:;[^,]*)?;base64$/i.exec(dataUrl.slice(0, i)) : null;
    if (!m) throw Object.assign(new Error('Formato de archivo no válido. Debe ser PDF.'), { status: 400 });

    const buffer = Buffer.from(dataUrl.slice(i + 1), 'base64');
    if (buffer.length === 0 || buffer.length > MAX_PDF_BYTES) {
        throw Object.assign(new Error('El PDF está vacío o supera el máximo de 15 MB.'), { status: 400 });
    }
    if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw Object.assign(new Error('El archivo no es un documento PDF válido.'), { status: 400 });
    }
    const nombre = `${crypto.randomUUID()}.pdf`;
    fs.writeFileSync(path.join(UPLOAD_ROOT, 'responsivas', nombre), buffer);
    return nombre;
}

function borrarFoto(nombre, carpeta = 'licencias') {
    if (!nombre) return;
    fs.unlink(path.join(UPLOAD_ROOT, carpeta, path.basename(nombre)), () => {});
}

function leerFotoComoDataUrl(nombre, carpeta = 'licencias') {
    const archivo = path.join(UPLOAD_ROOT, carpeta, path.basename(nombre));
    if (!fs.existsSync(archivo)) return null;
    const ext = path.extname(archivo).slice(1).toLowerCase();
    return `data:${MIME_POR_EXT[ext] || 'image/jpeg'};base64,${fs.readFileSync(archivo).toString('base64')}`;
}

// ==========================================
// 1. RESPONSIVAS E INSPECCIÓN VEHICULAR
// ==========================================

const entero = v => { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n) : null; };
const vacioANull = v => (v === undefined || v === null || v === '' ? null : v);

app.get('/api/responsivas', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                r.id AS id_responsiva,
                r.id_solicitud,
                s.folio,
                r.id_proyecto,
                TRIM(c.nombres || ' ' || COALESCE(c.apellido_p, '') || ' ' || COALESCE(c.apellido_m, '')) AS conductor,
                TRIM(v.marca || ' ' || v.submarca || ' ' || v.modelo) AS vehiculo,
                COALESCE(t.placa, v.serie) AS placa_vehiculo,
                r.cliente,
                r.destino_ruta,
                to_char(r.fecha_salida, 'YYYY-MM-DD') AS fecha_salida,
                to_char(r.hora_salida, 'HH24:MI')     AS hora_salida,
                to_char(r.fecha_llegada, 'YYYY-MM-DD') AS fecha_llegada,
                to_char(r.hora_llegada, 'HH24:MI')     AS hora_llegada,
                r.km_llegada,
                r.pdf_firmado,
                (r.fecha_llegada IS NOT NULL) AS cerrada
            FROM responsiva r
            LEFT JOIN solicitud s ON s.id = r.id_solicitud
            LEFT JOIN conductor c ON c.id = r.id_conductor
            LEFT JOIN vehiculo  v ON v.id = r.id_vehiculo
            LEFT JOIN LATERAL (
                SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1
            ) t ON true
            ORDER BY r.id DESC;
        `);
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/responsivas:', err);
        res.status(500).json({ error: 'Error al obtener responsivas' });
    }
});

app.get('/api/responsivas/:id', async (req, res) => {
    try {
        const resResp = await pool.query(`
            SELECT
                r.id AS id_responsiva, r.id_prestamo, r.id_proyecto, r.requiere_viaticos, r.no_tag,
                r.cliente, r.destino_ruta, r.tipo_proyecto, r.actividad_desarrollar,
                to_char(r.fecha_salida,  'YYYY-MM-DD') AS fecha_salida,
                to_char(r.hora_salida,   'HH24:MI')    AS hora_salida,
                r.km_salida,
                to_char(r.fecha_llegada, 'YYYY-MM-DD') AS fecha_llegada,
                to_char(r.hora_llegada,  'HH24:MI')    AS hora_llegada,
                r.km_llegada,
                r.pdf_firmado,
                (r.fecha_llegada IS NOT NULL) AS cerrada,
                r.firma_conductor, r.firma_jefe_grupo, r.firma_autorizacion,
                s.folio, s.solicitante, s.departamento, s.area, s.central, s.coordinador,
                s.rubro, s.ocupantes, s.equipamiento, s.direccion,
                s.actividad      AS actividad_solicitud,
                s.proyecto       AS proyecto_solicitud,
                s.observaciones  AS observaciones_solicitud,
                s.vehiculo       AS vehiculo_solicitado,
                o.nombre         AS oficina,
                to_char(s.fecha_salida,  'DD/MM/YYYY HH24:MI') AS solicitud_salida,
                to_char(s.fecha_llegada, 'DD/MM/YYYY HH24:MI') AS solicitud_llegada,
                TRIM(c.nombres || ' ' || COALESCE(c.apellido_p,'') || ' ' || COALESCE(c.apellido_m,'')) AS conductor,
                TRIM(v.marca || ' ' || v.submarca || ' ' || v.modelo) AS vehiculo,
                r.id_vehiculo AS numero_economico,
                COALESCE(t.placa, v.serie) AS placa_vehiculo,
                l.n_licencia AS numero_licencia,
                l.tipo       AS tipo_licencia,
                to_char(l.vigencia, 'YYYY-MM-DD') AS fecha_vencimiento
            FROM responsiva r
            LEFT JOIN solicitud s ON s.id = r.id_solicitud
            LEFT JOIN oficina   o ON o.id = s.id_oficina
            LEFT JOIN conductor c ON c.id = r.id_conductor
            LEFT JOIN vehiculo  v ON v.id = r.id_vehiculo
            LEFT JOIN LATERAL (SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1) t ON true
            LEFT JOIN LATERAL (SELECT * FROM licencia WHERE id_conductor = c.id ORDER BY id DESC LIMIT 1) l ON true
            WHERE r.id = $1
        `, [req.params.id]);

        if (resResp.rows.length === 0) return res.status(404).json({ error: 'Responsiva no encontrada' });
        const r = resResp.rows[0];

        const resInsp = await pool.query('SELECT * FROM inspeccion WHERE id_prestamo = $1 ORDER BY id DESC LIMIT 1', [r.id_prestamo]);
        const i = resInsp.rows[0] || {};

        const inspeccion = {
            nivel_gasolina: parseInt(i.gasolina) || 0,
            psi_del_izq: i.llantadelizq ?? '',
            psi_del_der: i.llantadelder ?? '',
            psi_tras_izq: i.llantatraizq ?? '',
            psi_tras_der: i.llantatrader ?? '',
            motor_aceite: i.aceite || '',
            motor_frenos: i.frenos || '',
            motor_anticongelante: i.anticongelante || '',
            motor_limpiaparabrisas: i.limpiaparabrisas || '',
            obs_motor: i.observaciones || '',
            checklist_items: i.checklist_items || [],
            carroceria_danio_canvas: i.carroceria_danio_canvas || ''
        };

        res.json({ responsiva: r, inspeccion });
    } catch (err) {
        console.error('Error en GET /api/responsivas/:id:', err);
        res.status(500).json({ error: 'Error al obtener detalle de responsiva' });
    }
});

// Subir o reemplazar PDF firmado y escaneado de una responsiva
app.post('/api/responsivas/:id/pdf', async (req, res) => {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) return res.status(400).json({ error: 'Identificador no válido.' });

    const { pdf_base64 } = req.body || {};
    if (!pdf_base64) return res.status(400).json({ error: 'No se recibió ningún archivo PDF.' });

    let archivoNuevo = null;
    try {
        const previo = await pool.query('SELECT id, pdf_firmado FROM responsiva WHERE id = $1', [id]);
        if (previo.rows.length === 0) {
            return res.status(404).json({ error: 'Responsiva no encontrada.' });
        }

        archivoNuevo = guardarPdfResponsiva(pdf_base64);
        const archivoAnterior = previo.rows[0].pdf_firmado;

        await pool.query('UPDATE responsiva SET pdf_firmado = $1 WHERE id = $2', [archivoNuevo, id]);
        if (archivoAnterior) borrarFoto(archivoAnterior, 'responsivas');

        res.json({ mensaje: 'PDF firmado guardado correctamente.', pdf_firmado: archivoNuevo });
    } catch (err) {
        borrarFoto(archivoNuevo, 'responsivas');
        console.error('Error en POST /api/responsivas/:id/pdf:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al guardar el PDF firmado.' });
    }
});

// Eliminar PDF firmado de una responsiva
app.delete('/api/responsivas/:id/pdf', async (req, res) => {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) return res.status(400).json({ error: 'Identificador no válido.' });

    try {
        const previo = await pool.query('SELECT pdf_firmado FROM responsiva WHERE id = $1', [id]);
        if (previo.rows.length === 0) {
            return res.status(404).json({ error: 'Responsiva no encontrada.' });
        }
        const archivoAnterior = previo.rows[0].pdf_firmado;
        await pool.query('UPDATE responsiva SET pdf_firmado = NULL WHERE id = $1', [id]);
        if (archivoAnterior) borrarFoto(archivoAnterior, 'responsivas');

        res.json({ mensaje: 'PDF eliminado correctamente.' });
    } catch (err) {
        console.error('Error en DELETE /api/responsivas/:id/pdf:', err);
        res.status(500).json({ error: 'Error al eliminar el PDF.' });
    }
});

const ZONA_HORARIA = 'America/Mexico_City';

app.put('/api/responsivas/:id/regreso', async (req, res) => {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) return res.status(400).json({ error: 'Identificador no válido.' });

    const km = parseFloat((req.body || {}).km_llegada);
    if (!Number.isFinite(km) || km < 0)
        return res.status(400).json({ error: 'Kilometraje de llegada no válido.' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const q = await client.query(`
            SELECT id, id_solicitud, id_vehiculo, fecha_llegada, km_salida,
                   to_char(NOW() AT TIME ZONE $2::text, 'YYYY-MM-DD') AS f_now,
                   to_char(NOW() AT TIME ZONE $2::text, 'HH24:MI')    AS h_now
            FROM responsiva WHERE id = $1 FOR UPDATE
        `, [id, ZONA_HORARIA]);

        if (q.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Responsiva no encontrada.' });
        }
        const r = q.rows[0];

        if (r.fecha_llegada) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Esta responsiva ya fue finalizada. No se puede modificar.' });
        }
        if (r.km_salida !== null && km < parseFloat(r.km_salida)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'El km de llegada no puede ser menor al km de salida (' + r.km_salida + ').' });
        }

        const upd = await client.query(`
            UPDATE responsiva
            SET fecha_llegada = $1, hora_llegada = $2, km_llegada = $3
            WHERE id = $4
            RETURNING id, to_char(fecha_llegada,'YYYY-MM-DD') AS fecha_llegada,
                      to_char(hora_llegada,'HH24:MI') AS hora_llegada, km_llegada
        `, [r.f_now, r.h_now, km, id]);

        if (r.id_vehiculo) {
            await client.query(
                'UPDATE vehiculo SET kilometraje = GREATEST(kilometraje, $1) WHERE id = $2',
                [Math.round(km), r.id_vehiculo]
            );
        }
        await client.query(
            `UPDATE solicitud SET estado = 'Finalizada' WHERE id = $1 AND estado = 'Aprobada'`,
            [r.id_solicitud]
        );

        const promovida = r.id_vehiculo ? await procesarColaVehiculo(client, r.id_vehiculo) : null;

        await client.query('COMMIT');
        res.json({
            mensaje: 'Llegada registrada. Responsiva finalizada correctamente.',
            responsiva: upd.rows[0],
            solicitud_promovida: promovida
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error en PUT /api/responsivas/:id/regreso:', err);
        res.status(500).json({ error: 'Error al registrar la llegada' });
    } finally {
        client.release();
    }
});

app.post('/api/responsivas', async (req, res) => {
    const b = req.body || {};
    const insp = b.inspeccion || {};

    if (!b.folio_solicitud) return res.status(400).json({ error: 'Falta el folio de la solicitud.' });

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const sol = await client.query(
            `SELECT id FROM solicitud WHERE folio = $1 AND estado = 'Aprobada' FOR UPDATE`,
            [b.folio_solicitud]
        );
        if (sol.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Solicitud no encontrada o no aprobada.' });
        }
        const idSolicitud = sol.rows[0].id;

        const dup = await client.query('SELECT id FROM responsiva WHERE id_solicitud = $1', [idSolicitud]);
        if (dup.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Ya existe una responsiva con este folio.' });
        }

        let idVehiculo = parseInt(b.id_vehiculo) || null;
        if (!idVehiculo) {
            const porPlaca = await client.query('SELECT id_vehiculo FROM tarjeta WHERE placa = $1 LIMIT 1', [b.placa_vehiculo]);
            if (porPlaca.rows.length > 0) idVehiculo = porPlaca.rows[0].id_vehiculo;
            else {
                const porSerie = await client.query('SELECT id FROM vehiculo WHERE serie = $1 LIMIT 1', [b.placa_vehiculo]);
                if (porSerie.rows.length > 0) idVehiculo = porSerie.rows[0].id;
            }
        }
        if (!idVehiculo) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'No se encontró el vehículo seleccionado.' });
        }

        let idAsignacion;
        const existenteAsig = await client.query(
            'SELECT id FROM asignacion WHERE id_solicitud = $1 ORDER BY id DESC LIMIT 1',
            [idSolicitud]
        );
        if (existenteAsig.rows.length > 0) {
            idAsignacion = existenteAsig.rows[0].id;
            await client.query('UPDATE asignacion SET id_vehiculo = $1 WHERE id = $2', [idVehiculo, idAsignacion]);
        } else {
            const asig = await client.query(
                'INSERT INTO asignacion (id_solicitud, id_vehiculo) VALUES ($1, $2) RETURNING id',
                [idSolicitud, idVehiculo]
            );
            idAsignacion = asig.rows[0].id;
        }
        const prest = await client.query(
            'INSERT INTO prestamo (id_asignacion) VALUES ($1) RETURNING id',
            [idAsignacion]
        );
        const idPrestamo = prest.rows[0].id;

        const resp = await client.query(`
            INSERT INTO responsiva (
                id_solicitud, id_prestamo, id_conductor, id_vehiculo, id_proyecto,
                requiere_viaticos, no_tag, cliente, destino_ruta, tipo_proyecto, actividad_desarrollar,
                fecha_salida, hora_salida, km_salida, fecha_llegada, hora_llegada, km_llegada,
                firma_conductor, firma_jefe_grupo, firma_autorizacion
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
            RETURNING id;
        `, [
            idSolicitud, idPrestamo, b.id_conductor, idVehiculo, vacioANull(b.id_proyecto),
            !!b.requiere_viaticos, vacioANull(b.no_tag), vacioANull(b.cliente), vacioANull(b.destino_ruta),
            vacioANull(b.tipo_proyecto), vacioANull(b.actividad_desarrollar),
            vacioANull(b.fecha_salida), vacioANull(b.hora_salida), vacioANull(b.km_salida),
            vacioANull(null), vacioANull(null), vacioANull(null),
            b.firma_conductor, b.firma_jefe_grupo, b.firma_autorizacion
        ]);

        await client.query(`
            INSERT INTO inspeccion (
                id_prestamo, llantadelizq, llantadelder, llantatraizq, llantatrader,
                aceite, frenos, anticongelante, limpiaparabrisas, gasolina, observaciones,
                checklist_items, carroceria_danio_canvas
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        `, [
            idPrestamo,
            entero(insp.psi_del_izq), entero(insp.psi_del_der), entero(insp.psi_tras_izq), entero(insp.psi_tras_der),
            insp.motor_aceite, insp.motor_frenos, insp.motor_anticongelante, insp.motor_limpiaparabrisas,
            String(insp.nivel_gasolina ?? 0), vacioANull(insp.obs_motor),
            JSON.stringify(insp.checklist_items || []), insp.carroceria_danio_canvas || null
        ]);

        await client.query('COMMIT');
        res.status(201).json({ mensaje: 'Responsiva guardada correctamente', id_responsiva: resp.rows[0].id, folio: b.folio_solicitud });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') return res.status(409).json({ error: 'Ya existe una responsiva con este folio.' });
        console.error('Error en POST /api/responsivas:', err);
        res.status(500).json({ error: 'Error al guardar la responsiva: ' + err.message + (err.detail ? ' | ' + err.detail : '') });
    } finally {
        client.release();
    }
});

app.get('/api/solicitudes/folio/:folio', async (req, res) => {
    try {
        const folio = String(req.params.folio || '').trim();
        const result = await pool.query(`
            SELECT s.*,
                   TRIM(c.nombres || ' ' || COALESCE(c.apellido_p,'') || ' ' || COALESCE(c.apellido_m,'')) AS conductor
            FROM solicitud s
            LEFT JOIN conductor c ON s.id_conductor = c.id
            WHERE UPPER(s.folio) = UPPER($1)
            LIMIT 1;
        `, [folio]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Solicitud no encontrada o no aprobada.' });
        }
        const row = result.rows[0];

        const resp = await pool.query(`
            SELECT r.id AS id_responsiva, r.id_proyecto, r.cliente, r.destino_ruta,
                   to_char(r.fecha_salida, 'YYYY-MM-DD') AS fecha_salida,
                   to_char(r.hora_salida,  'HH24:MI')    AS hora_salida,
                   r.km_salida,
                   (r.fecha_llegada IS NOT NULL) AS cerrada,
                   TRIM(c.nombres || ' ' || COALESCE(c.apellido_p,'') || ' ' || COALESCE(c.apellido_m,'')) AS conductor,
                   TRIM(v.marca || ' ' || v.submarca || ' ' || v.modelo) AS vehiculo,
                   COALESCE(t.placa, v.serie) AS placa
            FROM responsiva r
            LEFT JOIN conductor c ON c.id = r.id_conductor
            LEFT JOIN vehiculo  v ON v.id = r.id_vehiculo
            LEFT JOIN LATERAL (SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1) t ON true
            WHERE r.id_solicitud = $1
            ORDER BY r.id DESC LIMIT 1
        `, [row.id]);

        if (resp.rows.length > 0) {
            const r = resp.rows[0];
            if (r.cerrada) {
                return res.status(409).json({ error: 'El folio ya fue finalizado.' });
            }
            return res.json({ modo: 'llegada', folio: row.folio, ...r });
        }

        if (row.estado !== 'Aprobada') {
            return res.status(404).json({ error: 'Solicitud no encontrada o no aprobada.' });
        }

        const esMantenimiento = String(row.folio || '').toUpperCase().startsWith('GSP-MAN');

        let idVeh = (await pool.query(
            'SELECT id_vehiculo FROM asignacion WHERE id_solicitud = $1 ORDER BY id DESC LIMIT 1', [row.id]
        )).rows[0]?.id_vehiculo || null;
        if (!idVeh) {
            idVeh = (await pool.query('SELECT id_vehiculo FROM tarjeta WHERE placa = $1 LIMIT 1', [row.vehiculo])).rows[0]?.id_vehiculo
                 || (await pool.query('SELECT id FROM vehiculo WHERE serie = $1 LIMIT 1', [row.vehiculo])).rows[0]?.id
                 || null;
        }
        let vehiculo_asignado = null;
        if (idVeh) {
            vehiculo_asignado = (await pool.query(`
                SELECT v.id, v.marca, v.submarca, v.modelo, v.tipo, v.kilometraje,
                       COALESCE(t.placa, v.serie) AS placa
                FROM vehiculo v
                LEFT JOIN LATERAL (SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1) t ON true
                WHERE v.id = $1`, [idVeh])).rows[0] || null;
        }

        res.json({
            modo: 'salida',
            ...row,
            direccion_destino: row.direccion,
            vehiculo_asignado,
            ...(esMantenimiento ? { es_mantenimiento: true } : {})
        });
    } catch (err) {
        console.error('Error en GET /api/solicitudes/folio/:folio', err);
        res.status(500).json({ error: 'Error al obtener solicitud por folio.' });
    }
});

// ==========================================
// 2. CONDUCTORES Y LICENCIAS
// ==========================================

app.get('/api/conductores', async (req, res) => {
    try {
        const query = `
            SELECT
                c.id AS id_conductor,
                c.nombres,
                c.apellido_p,
                c.apellido_m,
                TRIM(c.nombres || ' ' || COALESCE(c.apellido_p, '') || ' ' || COALESCE(c.apellido_m, '')) AS nombre_completo,
                c.id_oficina,
                c.estatus AS activo,
                l.n_licencia AS numero_licencia,
                l.tipo AS tipo_licencia,
                l.vigencia AS fecha_vencimiento,
                COALESCE(o.nombre, l.nombre_oficina) AS nombre_oficina,
                (l.foto_licencia IS NOT NULL) AS tiene_foto,
                CASE WHEN l.vigencia IS NULL OR l.tipo ILIKE '%permanente%' THEN true ELSE false END AS es_permanente
            FROM conductor c
            LEFT JOIN licencia l ON c.id = l.id_conductor
            LEFT JOIN oficina o ON c.id_oficina = o.id
            ORDER BY c.id ASC;
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/conductores:', err);
        res.status(500).json({ error: 'Error al obtener conductores' });
    }
});

app.get('/api/conductores/:id/foto', async (req, res) => {
    try {
        const r = await pool.query(
            'SELECT foto_licencia FROM licencia WHERE id_conductor = $1 ORDER BY id DESC LIMIT 1',
            [req.params.id]
        );
        const nombre = r.rows[0]?.foto_licencia;
        res.json({ foto: nombre ? leerFotoComoDataUrl(nombre) : null });
    } catch (err) {
        console.error('Error en GET /api/conductores/:id/foto:', err);
        res.status(500).json({ error: 'Error al obtener la foto' });
    }
});

app.get('/api/oficinas', (req, res) => {
    const oficinas = Object.entries(mapOficinas).map(([id, nombre]) => ({
        id: parseInt(id),
        nombre
    }));
    res.json(oficinas);
});

app.post('/api/conductores', async (req, res) => {
    const { numero_licencia, tipo_licencia, id_oficina, nombre_oficina, es_permanente, fecha_vencimiento, foto_licencia } = req.body;
    let nombreFoto = null;
    const client = await pool.connect();
    try {
        if (foto_licencia) nombreFoto = guardarFoto(foto_licencia);

        await client.query('BEGIN');

        const { nombres, apellido_p, apellido_m } = extraerNombresYApellidos(req.body);
        const { idFinal, nombreFinal } = resolverOficina(id_oficina, nombre_oficina);

        const resCond = await client.query(
            `INSERT INTO conductor (nombres, apellido_p, apellido_m, id_oficina, estatus)
             VALUES ($1, $2, $3, $4, true) RETURNING id;`,
            [nombres, apellido_p, apellido_m, idFinal]
        );
        const idConductor = resCond.rows[0].id;

        const vigenciaFinal = (es_permanente || !fecha_vencimiento) ? null : fecha_vencimiento;

        const resLic = await client.query(
            `INSERT INTO licencia (id_conductor, n_licencia, vigencia, tipo, nombre_oficina, estatus, foto_licencia)
             VALUES ($1, $2, $3, $4, $5, true, $6)
             RETURNING id, id_conductor, n_licencia, vigencia, tipo, nombre_oficina;`,
            [idConductor, numero_licencia, vigenciaFinal, tipo_licencia || 'Particular', nombreFinal, nombreFoto]
        );

        await client.query('COMMIT');
        res.status(201).json({ mensaje: 'Conductor y licencia registrados con éxito', licencia: resLic.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        borrarFoto(nombreFoto);
        console.error('Error en POST /api/conductores:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al registrar conductor' });
    } finally {
        client.release();
    }
});

app.put('/api/conductores/estado-global', async (req, res) => {
    const { activo } = req.body;
    try {
        await pool.query('UPDATE conductor SET estatus = $1', [activo]);
        await pool.query('UPDATE licencia SET estatus = $1', [activo]);
        res.json({ mensaje: 'Estado global actualizado' });
    } catch (err) {
        res.status(500).json({ error: 'Error al actualizar' });
    }
});

app.put('/api/conductores/:id', async (req, res) => {
    const { id } = req.params;
    const { nombre_completo, nombres: nomBody, numero_licencia, tipo_licencia, id_oficina, nombre_oficina, es_permanente, fecha_vencimiento, activo, foto_licencia } = req.body;
    let fotoNueva = null;
    try {
        if (activo !== undefined && nombre_completo === undefined && nomBody === undefined) {
            await pool.query('UPDATE conductor SET estatus = $1 WHERE id = $2', [activo, id]);
            await pool.query('UPDATE licencia SET estatus = $1 WHERE id_conductor = $2', [activo, id]);
            return res.json({ mensaje: 'Estatus actualizado' });
        }

        const { nombres, apellido_p, apellido_m } = extraerNombresYApellidos(req.body);
        const { idFinal, nombreFinal } = resolverOficina(id_oficina, nombre_oficina);
        const vigenciaFinal = (es_permanente || !fecha_vencimiento) ? null : fecha_vencimiento;

        const cambiaFoto = foto_licencia !== undefined;
        if (typeof foto_licencia === 'string' && foto_licencia) fotoNueva = guardarFoto(foto_licencia);

        const anterior = cambiaFoto
            ? (await pool.query('SELECT foto_licencia FROM licencia WHERE id_conductor = $1', [id])).rows[0]?.foto_licencia
            : null;

        await pool.query(
            'UPDATE conductor SET nombres = $1, apellido_p = $2, apellido_m = $3, id_oficina = $4 WHERE id = $5',
            [nombres, apellido_p, apellido_m, idFinal, id]
        );
        await pool.query(
            `UPDATE licencia
             SET n_licencia = $1, tipo = $2, vigencia = $3, nombre_oficina = $4,
                 foto_licencia = CASE WHEN $5::boolean THEN $6::varchar ELSE foto_licencia END
             WHERE id_conductor = $7`,
            [numero_licencia, tipo_licencia, vigenciaFinal, nombreFinal, cambiaFoto, fotoNueva, id]
        );

        if (cambiaFoto) borrarFoto(anterior);
        res.json({ mensaje: 'Actualizado correctamente' });
    } catch (err) {
        borrarFoto(fotoNueva);
        console.error('Error en PUT /api/conductores:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al actualizar' });
    }
});

app.delete('/api/conductores/:id', async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query('DELETE FROM licencia WHERE id_conductor = $1 RETURNING foto_licencia', [id]);
        await client.query('DELETE FROM conductor WHERE id = $1', [id]);
        await client.query('COMMIT');
        r.rows.forEach(f => borrarFoto(f.foto_licencia));
        res.json({ mensaje: 'Eliminado correctamente' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error en DELETE /api/conductores:', err);
        res.status(500).json({ error: 'Error al eliminar' });
    } finally { client.release(); }
});

// ==========================================
// 3. VEHÍCULOS Y MANTENIMIENTO
// ==========================================

app.get('/api/vehiculos', async (req, res) => {
    try {
        const resultVehiculos = await pool.query('SELECT * FROM vehiculo ORDER BY id ASC');
        const vehiculos = resultVehiculos.rows;

        for (let v of vehiculos) {
            v.id_oficina = reverseMapOficinas[v.nombre_oficina] || "";
            v.intervalo_servicio = parseInt(v.intervalo_servicio, 10) || 5000;

            try {
                const resMantenimiento = await pool.query(
                    'SELECT id, to_char(fecha, \'YYYY-MM-DD\') AS fecha, kilometraje, tipo_mantenimiento, descripcion, costo FROM mantenimiento WHERE id_vehiculo = $1 ORDER BY id ASC',
                    [v.id]
                );
                v.historialFallas = resMantenimiento.rows;

                const resTarjetas = await pool.query(
                    'SELECT id, propietario, marca_linea, clave, to_char(vigencia, \'YYYY-MM-DD\') AS vigencia, n_tarjeta, placa, rfc FROM tarjeta WHERE id_vehiculo = $1 ORDER BY id DESC',
                    [v.id]
                );
                v.tarjetas = resTarjetas.rows;
                if (resTarjetas.rows.length > 0) v.placa = resTarjetas.rows[0].placa;

                const resPolizas = await pool.query(
                    'SELECT id, folio, aseguradora, to_char(fecha_vencimiento, \'YYYY-MM-DD\') AS vigencia FROM poliza WHERE id_vehiculo = $1 ORDER BY id DESC',
                    [v.id]
                );
                v.polizas = resPolizas.rows;

            } catch (subErr) {
                console.error('Error al obtener datos secundarios para vehículo ID:', v.id, subErr);
                v.historialFallas = [];
                v.tarjetas = [];
                v.polizas = [];
            }
        }
        res.json(vehiculos);
    } catch (err) {
        console.error('Error en GET /api/vehiculos:', err);
        res.status(500).json({ error: 'Error al obtener vehículos' });
    }
});

app.post('/api/vehiculos', async (req, res) => {
    const { marca, submarca, modelo, serie, kilometraje, intervalo_servicio, km_servicio, id_oficina, placa, tipo, foto_vehiculo } = req.body;
    let foto = null;
    const client = await pool.connect();
    try {
        if (foto_vehiculo) foto = guardarFoto(foto_vehiculo, 'vehiculos');

        const kmAct = parseInt(kilometraje, 10) || 0;
        const intervalo = parseInt(intervalo_servicio, 10) || 5000;
        const kmServ = parseInt(km_servicio, 10) || (kmAct + intervalo);

        await client.query('BEGIN');
        const r = await client.query(`
            INSERT INTO vehiculo (marca, submarca, modelo, serie, kilometraje, intervalo_servicio, km_servicio, fecha, nombre_oficina, estatus, tipo, foto_vehiculo)
            VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_DATE, $8, true, $9, $10) RETURNING *;
        `, [marca, submarca, modelo, serie, kmAct, intervalo, kmServ,
            mapOficinas[id_oficina] || null, tipo === 'Camioneta' ? 'Camioneta' : 'Carro', foto]);

        const p = String(placa || '').trim().toUpperCase().slice(0, 20);
        if (p) {
            await client.query(`
                INSERT INTO tarjeta (id_vehiculo, propietario, marca_linea, clave, n_tarjeta, placa, rfc)
                VALUES ($1, '', $2, '', '', $3, '')
            `, [r.rows[0].id, `${marca} ${submarca}`.slice(0, 50), p]);
        }
        await client.query('COMMIT');
        res.status(201).json(r.rows[0]);
    } catch (err) {
        await client.query('ROLLBACK');
        borrarFoto(foto, 'vehiculos');
        console.error('Error en POST /api/vehiculos:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al registrar vehículo' });
    } finally { client.release(); }
});

app.put('/api/vehiculos/estado-global', async (req, res) => {
    const { estatus } = req.body;
    try {
        await pool.query('UPDATE vehiculo SET estatus = $1', [estatus]);
        res.json({ mensaje: 'Estado global actualizado' });
    } catch (err) {
        res.status(500).json({ error: 'Error al actualizar' });
    }
});

app.put('/api/vehiculos/:id', async (req, res) => {
    const { id } = req.params;
    const { marca, submarca, modelo, serie, kilometraje, intervalo_servicio, km_servicio, estatus, id_oficina, placa, tipo, foto_vehiculo } = req.body;
    let fotoNueva = null;
    try {
        if (estatus !== undefined && marca === undefined) {
            await pool.query('UPDATE vehiculo SET estatus = $1 WHERE id = $2', [estatus, id]);
            return res.json({ mensaje: 'Estatus actualizado' });
        }

        const kmAct = parseInt(kilometraje, 10) || 0;
        const intervalo = parseInt(intervalo_servicio, 10) || 5000;
        const kmServ = parseInt(km_servicio, 10) || (kmAct + intervalo);

        const cambiaFoto = foto_vehiculo !== undefined;
        if (typeof foto_vehiculo === 'string' && foto_vehiculo) fotoNueva = guardarFoto(foto_vehiculo, 'vehiculos');
        const anterior = cambiaFoto
            ? (await pool.query('SELECT foto_vehiculo FROM vehiculo WHERE id = $1', [id])).rows[0]?.foto_vehiculo
            : null;

        const result = await pool.query(`
            UPDATE vehiculo
            SET marca = $1, submarca = $2, modelo = $3, serie = $4, kilometraje = $5,
                intervalo_servicio = $6, km_servicio = $7, nombre_oficina = $8, tipo = $9,
                foto_vehiculo = CASE WHEN $10::boolean THEN $11::varchar ELSE foto_vehiculo END
            WHERE id = $12 RETURNING *;
        `, [marca, submarca, modelo, serie, kmAct, intervalo, kmServ,
            mapOficinas[id_oficina] || null, tipo === 'Camioneta' ? 'Camioneta' : 'Carro', cambiaFoto, fotoNueva, id]);

        const p = String(placa || '').trim().toUpperCase().slice(0, 20);
        if (p) {
            const u = await pool.query('UPDATE tarjeta SET placa = $1 WHERE id_vehiculo = $2', [p, id]);
            if (u.rowCount === 0) {
                await pool.query(`
                    INSERT INTO tarjeta (id_vehiculo, propietario, marca_linea, clave, n_tarjeta, placa, rfc)
                    VALUES ($1, '', $2, '', '', $3, '')
                `, [id, `${marca} ${submarca}`.slice(0, 50), p]);
            }
        }
        if (cambiaFoto) borrarFoto(anterior, 'vehiculos');
        res.json(result.rows[0]);
    } catch (err) {
        borrarFoto(fotoNueva, 'vehiculos');
        console.error('Error en PUT /api/vehiculos:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al actualizar vehículo' });
    }
});

// Marcar servicio realizado: toma el mayor entre kilometraje actual y km_servicio, suma intervalo_servicio y registra en historial
app.put('/api/vehiculos/:id/servicio-realizado', async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const q = await client.query(
            'SELECT id, kilometraje, km_servicio, intervalo_servicio FROM vehiculo WHERE id = $1 FOR UPDATE',
            [id]
        );
        if (q.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Vehículo no encontrado.' });
        }

        const v = q.rows[0];
        const kmActual = parseInt(v.kilometraje, 10) || 0;
        const kmServAnterior = parseInt(v.km_servicio, 10) || 0;
        const intervalo = parseInt(v.intervalo_servicio, 10) || 5000;

        const baseKm = Math.max(kmActual, kmServAnterior);
        const nuevoKmServicio = baseKm + intervalo;

        const upd = await client.query(`
            UPDATE vehiculo
            SET kilometraje = $1,
                km_servicio = $2
            WHERE id = $3
            RETURNING *;
        `, [baseKm, nuevoKmServicio, id]);

        await client.query(`
            INSERT INTO mantenimiento (id_vehiculo, fecha, kilometraje, tipo_mantenimiento, descripcion, costo)
            VALUES ($1, CURRENT_DATE, $2, 'Mantenimiento Preventivo', $3, 0);
        `, [
            id,
            String(baseKm),
            `Servicio realizado a los ${baseKm.toLocaleString()} km. Próximo servicio programado a los ${nuevoKmServicio.toLocaleString()} km (+${intervalo.toLocaleString()} km).`
        ]);

        await client.query('COMMIT');
        res.json({
            mensaje: 'Servicio realizado registrado correctamente.',
            vehiculo: upd.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error en PUT /api/vehiculos/:id/servicio-realizado:', err);
        res.status(500).json({ error: 'Error al registrar servicio realizado.' });
    } finally {
        client.release();
    }
});

app.delete('/api/vehiculos/:id', async (req, res) => {
    const { id } = req.params;
    const aBorrar = [];
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const v = await client.query('SELECT foto_vehiculo FROM vehiculo WHERE id = $1', [id]);
        if (v.rows[0]?.foto_vehiculo) aBorrar.push([v.rows[0].foto_vehiculo, 'vehiculos']);

        await client.query('DELETE FROM mantenimiento WHERE id_vehiculo = $1', [id]);
        const t = await client.query('DELETE FROM tarjeta WHERE id_vehiculo = $1 RETURNING foto_tarjeta', [id]);
        t.rows.forEach(r => r.foto_tarjeta && aBorrar.push([r.foto_tarjeta, 'tarjetas']));
        const p = await client.query('DELETE FROM poliza WHERE id_vehiculo = $1 RETURNING foto_poliza', [id]);
        p.rows.forEach(r => r.foto_poliza && aBorrar.push([r.foto_poliza, 'polizas']));
        await client.query('DELETE FROM vehiculo WHERE id = $1', [id]);

        await client.query('COMMIT');
        aBorrar.forEach(([f, c]) => borrarFoto(f, c));
        res.json({ mensaje: 'Vehículo eliminado' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error en DELETE /api/vehiculos:', err);
        res.status(500).json({ error: 'Error al eliminar (puede tener responsivas o préstamos asociados)' });
    } finally { client.release(); }
});

app.get('/api/fallas/:id_vehiculo', async (req, res) => {
    try {
        const { id_vehiculo } = req.params;
        const query = 'SELECT id, to_char(fecha, \'YYYY-MM-DD\') AS fecha, kilometraje, tipo_mantenimiento, descripcion, costo FROM mantenimiento WHERE id_vehiculo = $1 ORDER BY id DESC';
        const result = await pool.query(query, [id_vehiculo]);
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/fallas/:id_vehiculo:', err);
        res.status(500).json({ error: 'Error al obtener el historial de mantenimientos' });
    }
});

app.post('/api/fallas', async (req, res) => {
    const { id_vehiculo, tipo_mantenimiento, descripcion, costo, kilometraje } = req.body;
    try {
        const query = `
            INSERT INTO mantenimiento (id_vehiculo, fecha, kilometraje, tipo_mantenimiento, descripcion, costo)
            VALUES ($1, CURRENT_DATE, $2, $3, $4, $5) RETURNING *;
        `;
        const result = await pool.query(query, [id_vehiculo, kilometraje || '0', tipo_mantenimiento, descripcion, costo || 0]);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('Error en POST /api/fallas:', err);
        res.status(500).json({ error: 'Error al registrar mantenimiento' });
    }
});

app.put('/api/fallas/:id', async (req, res) => {
    const { id } = req.params;
    const { tipo_mantenimiento, descripcion, costo } = req.body;
    try {
        const query = `
            UPDATE mantenimiento
            SET tipo_mantenimiento = $1, descripcion = $2, costo = $3
            WHERE id = $4 RETURNING *;
        `;
        const result = await pool.query(query, [tipo_mantenimiento, descripcion, costo, id]);
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error en PUT /api/fallas/:id:', err);
        res.status(500).json({ error: 'Error al actualizar mantenimiento' });
    }
});

const MOTIVOS_SALIDA = ['Mantenimiento Preventivo', 'Mantenimiento Correctivo', 'Falla Mecánica', 'Verificación Vehicular'];

app.post('/api/mantenimientos/salida', async (req, res) => {
    const { id_vehiculo, motivo, solicitante } = req.body || {};
    if (!MOTIVOS_SALIDA.includes(motivo)) {
        return res.status(400).json({ error: 'Motivo de salida no válido.' });
    }
    try {
        const v = await pool.query(`
            SELECT v.id, v.marca, v.submarca, v.modelo, v.serie, v.nombre_oficina,
                   COALESCE(t.placa, v.serie) AS placa
            FROM vehiculo v
            LEFT JOIN LATERAL (SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1) t ON true
            WHERE v.id = $1
        `, [id_vehiculo]);
        if (v.rows.length === 0) return res.status(404).json({ error: 'Vehículo no encontrado.' });
        const veh = v.rows[0];

        let folio = null;
        for (let i = 0; i < 10 && !folio; i++) {
            const candidato = `GSP-MAN-${Math.floor(10000 + Math.random() * 90000)}`;
            const existe = await pool.query('SELECT 1 FROM solicitud WHERE folio = $1', [candidato]);
            if (existe.rows.length === 0) folio = candidato;
        }
        if (!folio) return res.status(500).json({ error: 'No se pudo generar un folio único, intenta de nuevo.' });

        const idOficina = parseInt(reverseMapOficinas[veh.nombre_oficina]) || 1;
        const detalle = `${motivo} - ${veh.marca} ${veh.submarca} ${veh.modelo} (${veh.placa})`;

        const r = await pool.query(`
            INSERT INTO solicitud (
                solicitante, departamento, id_oficina, proyecto, area, central,
                coordinador, id_conductor, rubro, ocupantes, vehiculo,
                fecha_salida, equipamiento, direccion, actividad, observaciones,
                estado, folio
            ) VALUES ($1, 'Mantenimiento', $2, 'MANTENIMIENTO', 'Flota vehicular', 'N/A',
                      'N/A', NULL, $3, 'Ninguno', $4,
                      NOW(), 'Ninguno', 'Taller / centro de servicio', $5, $6,
                      'Aprobada', $7)
            RETURNING id, folio;
        `, [
            String(solicitante || 'Administrador').slice(0, 50), idOficina,
            motivo.slice(0, 50), String(veh.placa).slice(0, 50), motivo.slice(0, 50), detalle, folio
        ]);

        res.status(201).json({ mensaje: 'Folio de mantenimiento generado', folio: r.rows[0].folio, id_solicitud: r.rows[0].id });
    } catch (err) {
        console.error('Error en POST /api/mantenimientos/salida:', err);
        res.status(500).json({ error: 'Error al generar el folio de mantenimiento' });
    }
});

app.put('/api/tarjetas/:id', async (req, res) => {
    const { id } = req.params;
    const { propietario, n_tarjeta, vigencia } = req.body;
    try {
        const query = `
            UPDATE tarjeta
            SET propietario = $1, n_tarjeta = $2, vigencia = $3
            WHERE id = $4 RETURNING *;
        `;
        const result = await pool.query(query, [propietario, n_tarjeta, vigencia, id]);
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error en PUT /api/tarjetas/:id:', err);
        res.status(500).json({ error: 'Error al actualizar tarjeta de circulación' });
    }
});

app.put('/api/polizas/:id', async (req, res) => {
    const { id } = req.params;
    const { aseguradora, folio, vigencia } = req.body;
    try {
        const query = `
            UPDATE poliza
            SET aseguradora = $1, folio = $2, fecha_vencimiento = $3
            WHERE id = $4 RETURNING *;
        `;
        const result = await pool.query(query, [aseguradora, folio, vigencia, id]);
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error en PUT /api/polizas/:id:', err);
        res.status(500).json({ error: 'Error al actualizar póliza de seguro' });
    }
});

// ==========================================
// 4. SOLICITUDES DE VEHÍCULOS
// ==========================================

app.get('/api/vehiculos-disponibles', async (req, res) => {
    try {
        const query = `
            SELECT v.id, v.marca, v.submarca, v.modelo,
                   v.nombre_oficina,
                   COALESCE(t.placa, v.serie) AS serie,
                   t.placa,
                   EXISTS (
                       SELECT 1
                       FROM asignacion a
                       INNER JOIN solicitud s ON s.id = a.id_solicitud
                       WHERE a.id_vehiculo = v.id
                         AND s.estado = 'Aprobada'
                   ) AS en_uso,
                   (
                       SELECT COUNT(*)::int
                       FROM asignacion a
                       INNER JOIN solicitud s ON s.id = a.id_solicitud
                       WHERE a.id_vehiculo = v.id
                         AND s.estado = 'En espera'
                   ) AS en_espera_count,
                   (
                       SELECT s.solicitante
                       FROM asignacion a
                       INNER JOIN solicitud s ON s.id = a.id_solicitud
                       WHERE a.id_vehiculo = v.id
                         AND s.estado = 'Aprobada'
                       ORDER BY s.id DESC
                       LIMIT 1
                   ) AS usuario_actual
            FROM vehiculo v
            LEFT JOIN LATERAL (
                SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1
            ) t ON true
            WHERE v.estatus = true
            ORDER BY en_uso ASC, v.id ASC;
        `;
        const result = await pool.query(query);
        res.json(result.rows.map(v => ({
            ...v,
            id_oficina: reverseMapOficinas[v.nombre_oficina] || null
        })));
    } catch (err) {
        console.error('Error en GET /api/vehiculos-disponibles:', err);
        res.status(500).json({ error: 'Error al obtener vehículos disponibles' });
    }
});

app.get('/api/solicitudes', async (req, res) => {
    try {
        const vehiculosEnCola = await pool.query(`
            SELECT DISTINCT a.id_vehiculo
            FROM solicitud s
            INNER JOIN LATERAL (
                SELECT id_vehiculo
                FROM asignacion
                WHERE id_solicitud = s.id
                ORDER BY id DESC
                LIMIT 1
            ) a ON true
            WHERE s.estado = 'En espera'
              AND a.id_vehiculo IS NOT NULL
        `);

        for (const row of vehiculosEnCola.rows) {
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                await procesarColaVehiculo(client, row.id_vehiculo);
                await client.query('COMMIT');
            } catch (e) {
                await client.query('ROLLBACK');
            } finally {
                client.release();
            }
        }

        const { solicitante } = req.query;
        const params = [];
        let whereClause = '';

        if (solicitante && solicitante.trim() !== '') {
            params.push(solicitante.trim());
            whereClause = 'WHERE LOWER(TRIM(s.solicitante)) = LOWER(TRIM($1))';
        }

        const query = `
            SELECT
                s.id AS id_solicitud,
                s.id,
                s.solicitante,
                s.proyecto AS id_proyecto,
                s.proyecto,
                s.id_oficina,
                s.direccion AS direccion_destino,
                s.direccion,
                s.vehiculo AS tipo_vehiculo,
                s.vehiculo,
                s.departamento,
                s.actividad,
                to_char(s.fecha_salida  AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD') AS fecha_salida,
                to_char(s.fecha_salida  AT TIME ZONE 'America/Mexico_City', 'HH24:MI')    AS hora_salida,
                to_char(s.fecha_llegada AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD') AS fecha_llegada,
                to_char(s.fecha_llegada AT TIME ZONE 'America/Mexico_City', 'HH24:MI')    AS hora_llegada,
                s.id_conductor,
                TRIM(c.nombres || ' ' || COALESCE(c.apellido_p,'') || ' ' || COALESCE(c.apellido_m,'')) AS conductor_nombre,
                v.id          AS id_vehiculo_asignado,
                v.marca       AS marca_vehiculo,
                v.submarca    AS submarca_vehiculo,
                v.modelo      AS modelo_vehiculo,
                COALESCE(t.placa, v.serie) AS placa_vehiculo_asignado,
                COALESCE(s.estado, 'Pendiente') AS estado,
                s.observaciones AS comentario_rechazo,
                s.folio
            FROM solicitud s
            LEFT JOIN conductor c ON c.id = s.id_conductor
            LEFT JOIN LATERAL (
                SELECT id_vehiculo FROM asignacion
                WHERE id_solicitud = s.id
                ORDER BY id DESC LIMIT 1
            ) a ON true
            LEFT JOIN vehiculo v ON v.id = a.id_vehiculo
            LEFT JOIN LATERAL (
                SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1
            ) t ON true
            ${whereClause}
            ORDER BY s.id DESC;
        `;
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/solicitudes:', err);
        res.status(500).json({ error: 'Error al obtener solicitudes: ' + err.message });
    }
});

app.post('/api/solicitudes', async (req, res) => {
    let {
        solicitante, departamento, id_oficina, proyecto, area, central,
        coordinador, id_conductor, rubro, ocupantes, vehiculo,
        fecha_salida, fecha_llegada, equipamiento, direccion, actividad, observaciones
    } = req.body;

    try {
        let conductorValido = parseInt(id_conductor, 10);
        if (isNaN(conductorValido)) {
            return res.status(400).json({ error: 'Debe seleccionar un conductor válido.' });
        }

        const checkLic = await pool.query(`
            SELECT
                c.id,
                l.vigencia,
                l.tipo,
                (l.vigencia IS NULL OR l.tipo ILIKE '%permanente%') AS es_permanente,
                (l.vigencia < (NOW() AT TIME ZONE $2)::date) AS vencida
            FROM conductor c
            LEFT JOIN LATERAL (
                SELECT vigencia, tipo
                FROM licencia
                WHERE id_conductor = c.id
                ORDER BY id DESC LIMIT 1
            ) l ON true
            WHERE c.id = $1
        `, [conductorValido, ZONA_HORARIA]);

        if (checkLic.rows.length === 0) {
            return res.status(404).json({ error: 'El conductor seleccionado no existe.' });
        }

        const lic = checkLic.rows[0];

        if (!lic.vigencia && !lic.es_permanente) {
            return res.status(400).json({
                error: 'No se puede realizar la solicitud: el conductor no cuenta con una licencia vigente registrada.'
            });
        }

        if (!lic.es_permanente && lic.vencida) {
            return res.status(400).json({
                error: 'No se puede realizar la solicitud: la licencia del conductor se encuentra vencida.'
            });
        }

        const fechaSalidaValida = fecha_salida ? fecha_salida.replace('T', ' ') : new Date().toISOString();
        const fechaLlegadaValida = fecha_llegada ? fecha_llegada.replace('T', ' ') : null;

        if (fecha_salida && fecha_llegada && new Date(fecha_llegada) < new Date(fecha_salida)) {
            return res.status(400).json({
                error: 'La fecha y hora de llegada no puede ser anterior a la fecha y hora de salida.'
            });
        }

        const query = `
            INSERT INTO solicitud (
                solicitante, departamento, id_oficina, proyecto, area, central,
                coordinador, id_conductor, rubro, ocupantes, vehiculo,
                fecha_salida, fecha_llegada, equipamiento, direccion, actividad, observaciones,
                estado, folio
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'Pendiente', NULL)
            RETURNING *, id AS id_solicitud;
        `;
        const values = [
            String(solicitante || 'Usuario').slice(0, 100),
            String(departamento || 'General').slice(0, 100),
            parseInt(id_oficina) || 1,
            String(proyecto || 'N/A').slice(0, 100),
            String(area || 'General').slice(0, 100),
            String(central || 'N/A').slice(0, 100),
            String(coordinador || 'N/A').slice(0, 100),
            conductorValido,
            String(rubro || 'General').slice(0, 100),
            ocupantes || 'Ninguno',
            String(vehiculo || 'Carro').slice(0, 50),
            fechaSalidaValida,
            fechaLlegadaValida,
            equipamiento || 'Ninguno',
            direccion || 'Sin especificar',
            actividad || 'Sin especificar',
            observaciones || 'Ninguna'
        ];
        const result = await pool.query(query, values);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('Error en POST /api/solicitudes:', err);
        res.status(500).json({ error: 'Error al registrar la solicitud: ' + err.message });
    }
});

app.put('/api/solicitudes/:id/aprobar', async (req, res) => {
    const { id } = req.params;
    const { id_vehiculo } = req.body;

    if (!id_vehiculo) {
        return res.status(400).json({ error: 'Debe seleccionar un vehículo de la base de datos.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const veh = await client.query(
            `SELECT v.id, v.marca, v.submarca, v.modelo, v.serie,
                    COALESCE(t.placa, v.serie) AS placa
             FROM vehiculo v
             LEFT JOIN LATERAL (SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1) t ON true
             WHERE v.id = $1 AND v.estatus = true`,
            [id_vehiculo]
        );
        if (veh.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Vehículo no encontrado o inactivo.' });
        }
        const vehiculo = veh.rows[0];

        const ocupadoRes = await client.query(`
            SELECT 1
            FROM asignacion a
            INNER JOIN solicitud s ON s.id = a.id_solicitud
            WHERE a.id_vehiculo = $1
              AND s.id <> $2
              AND s.estado IN ('Aprobada', 'En espera')
            LIMIT 1
        `, [id_vehiculo, id]);

        const estaEnUso = ocupadoRes.rows.length > 0;

        const existente = await client.query(
            'SELECT id FROM asignacion WHERE id_solicitud = $1 ORDER BY id DESC LIMIT 1',
            [id]
        );
        if (existente.rows.length > 0) {
            await client.query('UPDATE asignacion SET id_vehiculo = $1 WHERE id = $2',
                [id_vehiculo, existente.rows[0].id]);
        } else {
            await client.query('INSERT INTO asignacion (id_solicitud, id_vehiculo) VALUES ($1, $2)',
                [id, id_vehiculo]);
        }

        if (estaEnUso) {
            const result = await client.query(
                `UPDATE solicitud
                 SET estado = 'En espera'
                 WHERE id = $1
                 RETURNING *`,
                [id]
            );
            if (result.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Solicitud no encontrada.' });
            }

            await client.query('COMMIT');
            return res.json({
                en_espera: true,
                mensaje: 'El vehículo está actualmente en uso. La solicitud quedó en espera y se aprobará automáticamente al liberarse la unidad.',
                folio: null,
                vehiculo_asignado: {
                    id: vehiculo.id,
                    marca: vehiculo.marca,
                    submarca: vehiculo.submarca,
                    modelo: vehiculo.modelo,
                    placa: vehiculo.placa
                },
                solicitud: result.rows[0]
            });
        }

        const folioGenerado = `GSP-SOL-${Math.floor(10000 + Math.random() * 90000)}`;
        const result = await client.query(
            `UPDATE solicitud
             SET estado = 'Aprobada',
                 folio  = COALESCE(folio, $1)
             WHERE id = $2
             RETURNING *`,
            [folioGenerado, id]
        );
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Solicitud no encontrada.' });
        }

        await client.query('COMMIT');
        res.json({
            en_espera: false,
            mensaje: 'Solicitud aprobada con éxito',
            folio: result.rows[0].folio || folioGenerado,
            vehiculo_asignado: {
                id: vehiculo.id,
                marca: vehiculo.marca,
                submarca: vehiculo.submarca,
                modelo: vehiculo.modelo,
                placa: vehiculo.placa
            },
            solicitud: result.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error en PUT /api/solicitudes/:id/aprobar:', err);
        res.status(500).json({ error: 'Error interno al aprobar la solicitud: ' + err.message });
    } finally {
        client.release();
    }
});

app.put('/api/solicitudes/:id/cambiar-vehiculo', async (req, res) => {
    const { id } = req.params;
    const { id_vehiculo } = req.body;

    if (!id_vehiculo) {
        return res.status(400).json({ error: 'Debe seleccionar un nuevo vehículo.' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const sol = await client.query(
            `SELECT id, folio, estado FROM solicitud WHERE id = $1 FOR UPDATE`,
            [id]
        );
        if (sol.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Solicitud no encontrada.' });
        }
        if (!['Aprobada', 'En espera'].includes(sol.rows[0].estado)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Solo se puede cambiar el vehículo de solicitudes aprobadas o en espera.' });
        }

        const veh = await client.query(
            `SELECT v.id, v.marca, v.submarca, v.modelo, v.serie,
                    COALESCE(t.placa, v.serie) AS placa
             FROM vehiculo v
             LEFT JOIN LATERAL (SELECT placa FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id LIMIT 1) t ON true
             WHERE v.id = $1 AND v.estatus = true`,
            [id_vehiculo]
        );
        if (veh.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'El nuevo vehículo no existe o está inactivo.' });
        }
        const vehiculo = veh.rows[0];

        const existente = await client.query(
            'SELECT id, id_vehiculo FROM asignacion WHERE id_solicitud = $1 ORDER BY id DESC LIMIT 1',
            [id]
        );
        const vehiculoAnteriorId = existente.rows[0]?.id_vehiculo || null;

        const ocupadoRes = await client.query(`
            SELECT 1
            FROM asignacion a
            INNER JOIN solicitud s ON s.id = a.id_solicitud
            WHERE a.id_vehiculo = $1
              AND s.id <> $2
              AND s.estado IN ('Aprobada', 'En espera')
            LIMIT 1
        `, [id_vehiculo, id]);
        const nuevoEnUso = ocupadoRes.rows.length > 0;

        if (existente.rows.length > 0) {
            await client.query('UPDATE asignacion SET id_vehiculo = $1 WHERE id = $2',
                [id_vehiculo, existente.rows[0].id]);
        } else {
            await client.query('INSERT INTO asignacion (id_solicitud, id_vehiculo) VALUES ($1, $2)',
                [id, id_vehiculo]);
        }

        let nuevoEstado = sol.rows[0].estado;
        let nuevoFolio = sol.rows[0].folio;

        if (nuevoEnUso) {
            nuevoEstado = 'En espera';
            await client.query('UPDATE solicitud SET estado = $1 WHERE id = $2', [nuevoEstado, id]);
        } else {
            nuevoEstado = 'Aprobada';
            nuevoFolio = nuevoFolio || `GSP-SOL-${Math.floor(10000 + Math.random() * 90000)}`;
            await client.query('UPDATE solicitud SET estado = $1, folio = $2 WHERE id = $3', [nuevoEstado, nuevoFolio, id]);
        }

        if (vehiculoAnteriorId && String(vehiculoAnteriorId) !== String(id_vehiculo)) {
            await procesarColaVehiculo(client, vehiculoAnteriorId);
        }

        await client.query('COMMIT');
        res.json({
            en_espera: nuevoEstado === 'En espera',
            estado: nuevoEstado,
            mensaje: nuevoEstado === 'En espera'
                ? 'Vehículo reservado en espera hasta que se libere.'
                : 'Vehículo reasignado y solicitud aprobada correctamente.',
            folio: nuevoEstado === 'Aprobada' ? nuevoFolio : null,
            vehiculo_asignado: {
                id: vehiculo.id,
                marca: vehiculo.marca,
                submarca: vehiculo.submarca,
                modelo: vehiculo.modelo,
                placa: vehiculo.placa
            }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error en PUT /api/solicitudes/:id/cambiar-vehiculo:', err);
        res.status(500).json({ error: 'Error interno al cambiar el vehículo: ' + err.message });
    } finally {
        client.release();
    }
});

app.put('/api/solicitudes/:id/rechazar', async (req, res) => {
    const { id } = req.params;
    const { motivo } = req.body;

    try {
        const query = `
            UPDATE solicitud
            SET estado = 'Denegada',
                observaciones = $1
            WHERE id = $2
            RETURNING *;
        `;
        const result = await pool.query(query, [motivo || 'Sin comentarios especificados.', id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Solicitud no encontrada.' });
        }

        res.json({
            mensaje: 'Solicitud denegada correctamente',
            solicitud: result.rows[0]
        });
    } catch (err) {
        console.error('Error en PUT /api/solicitudes/:id/rechazar:', err);
        res.status(500).json({ error: 'Error interno al rechazar la solicitud' });
    }
});

// ==========================================
// 5. USUARIOS
// ==========================================

app.get('/api/usuarios', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT u.id, u.nombres, u.apellidos, u.correo, u.contraseña, u.rol, u.estatus,
                   u.id_oficina, o.nombre AS nombre_oficina
            FROM usuarios u
            LEFT JOIN oficina o ON u.id_oficina = o.id
            ORDER BY u.id ASC
        `);
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/usuarios:', err);
        res.status(500).json({ error: 'Error al obtener usuarios' });
    }
});

app.post('/api/usuarios', async (req, res) => {
    const { nombres, apellidos, correo, contraseña, rol, estatus, id_oficina } = req.body;
    const oficinaId = id_oficina ? parseInt(id_oficina, 10) : null;
    try {
        const query = `
            INSERT INTO usuarios (nombres, apellidos, correo, contraseña, rol, estatus, id_oficina)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const result = await pool.query(query, [nombres, apellidos, correo, contraseña, rol, estatus, oficinaId]);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('Error en POST /api/usuarios:', err);
        res.status(500).json({ error: 'Error al registrar usuario' });
    }
});

app.put('/api/usuarios/:id', async (req, res) => {
    const { id } = req.params;
    const { nombres, apellidos, correo, contraseña, rol, estatus, id_oficina } = req.body;
    const oficinaId = id_oficina ? parseInt(id_oficina, 10) : null;
    try {
        const query = `
            UPDATE usuarios
            SET nombres = $1, apellidos = $2, correo = $3, contraseña = $4, rol = $5, estatus = $6, id_oficina = $7
            WHERE id = $8 RETURNING *;
        `;
        const result = await pool.query(query, [nombres, apellidos, correo, contraseña, rol, estatus, oficinaId, id]);
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error en PUT /api/usuarios/:id:', err);
        res.status(500).json({ error: 'Error al actualizar usuario' });
    }
});

app.post('/api/login', async (req, res) => {
    const { correo, contraseña } = req.body;
    try {
        const query = `
            SELECT u.id, u.nombres, u.apellidos, u.correo, u.rol, u.estatus,
                   u.id_oficina, o.nombre AS nombre_oficina
            FROM usuarios u
            LEFT JOIN oficina o ON u.id_oficina = o.id
            WHERE LOWER(u.correo) = LOWER($1) AND u.contraseña = $2;
        `;
        const result = await pool.query(query, [correo.trim(), contraseña]);

        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Credenciales inválidas o usuario no registrado.' });
        }

        const usuario = result.rows[0];

        if (!usuario.estatus) {
            return res.status(403).json({ error: 'Esta cuenta se encuentra temporalmente inactiva.' });
        }

        res.json({
            mensaje: 'Autenticación exitosa',
            usuario: {
                id: usuario.id,
                nombre: `${usuario.nombres} ${usuario.apellidos}`,
                correo: usuario.correo,
                rol: usuario.rol,
                id_oficina: usuario.id_oficina,
                nombre_oficina: usuario.nombre_oficina
            }
        });
    } catch (err) {
        console.error('Error en POST /api/login:', err);
        res.status(500).json({ error: 'Error interno en el servidor al procesar el login' });
    }
});

app.delete('/api/usuarios/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM usuarios WHERE id = $1', [id]);
        res.json({ mensaje: 'Usuario eliminado' });
    } catch (err) {
        res.status(500).json({ error: 'Error al eliminar usuario' });
    }
});

// ==========================================
// 6. EXPEDIENTES
// ==========================================

app.get('/api/expedientes/:id_vehiculo', async (req, res) => {
    try {
        const { id_vehiculo } = req.params;
        const detalleMec = await pool.query('SELECT * FROM detallesmecanico WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [id_vehiculo]);
        const tarjetaCirc = await pool.query('SELECT * FROM tarjeta WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [id_vehiculo]);
        const polizaSeg = await pool.query('SELECT * FROM poliza WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [id_vehiculo]);

        const d = detalleMec.rows[0] || {};
        const t = tarjetaCirc.rows[0] || {};
        const p = polizaSeg.rows[0] || {};

        res.json({
            cilindros: d.cilindros !== undefined && d.cilindros !== null ? d.cilindros : '',
            combustible: d.combustible || '',
            litros: d.litros !== undefined && d.litros !== null ? d.litros : '',
            capacidad: d.capacidad !== undefined && d.capacidad !== null ? d.capacidad : '',
            servicio: d.servicio || '',
            propietario: t.propietario || '',
            marca_linea: t.marca_linea || '',
            clave: t.clave || '',
            vigencia_tarjeta: t.vigencia ? new Date(t.vigencia).toISOString().split('T')[0] : '',
            no_tarjeta: t.n_tarjeta || '',
            placa: t.placa || '',
            rfc: t.rfc || '',
            aseguradora: p.aseguradora || '',
            folio_poliza: p.folio || '',
            fecha_inicio_poliza: p.fecha_inicio ? new Date(p.fecha_inicio).toISOString().split('T')[0] : '',
            fecha_vencimiento_poliza: p.fecha_vencimiento ? new Date(p.fecha_vencimiento).toISOString().split('T')[0] : ''
        });
    } catch (err) {
        console.error('❌ Error en GET /api/expedientes:', err.message);
        res.status(500).json({ error: 'Error al obtener el expediente: ' + err.message });
    }
});

app.get('/api/expedientes/:id/fotos', async (req, res) => {
    try {
        const t = await pool.query('SELECT foto_tarjeta FROM tarjeta WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [req.params.id]);
        const p = await pool.query('SELECT foto_poliza  FROM poliza  WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [req.params.id]);
        const ft = t.rows[0]?.foto_tarjeta, fp = p.rows[0]?.foto_poliza;
        res.json({
            tarjeta: ft ? leerFotoComoDataUrl(ft, 'tarjetas') : null,
            poliza:  fp ? leerFotoComoDataUrl(fp, 'polizas') : null
        });
    } catch (err) {
        console.error('Error en GET /api/expedientes/:id/fotos:', err);
        res.status(500).json({ error: 'Error al obtener las fotos' });
    }
});

app.put('/api/expedientes/:id/fotos', async (req, res) => {
    const id = req.params.id;
    const { tarjeta, poliza } = req.body || {};
    const nuevas = [], viejas = [];
    try {
        if (tarjeta !== undefined) {
            const n = typeof tarjeta === 'string' && tarjeta ? guardarFoto(tarjeta, 'tarjetas') : null;
            if (n) nuevas.push([n, 'tarjetas']);
            const r = await pool.query('SELECT id, foto_tarjeta FROM tarjeta WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [id]);
            if (r.rows.length) {
                viejas.push([r.rows[0].foto_tarjeta, 'tarjetas']);
                await pool.query('UPDATE tarjeta SET foto_tarjeta = $1 WHERE id = $2', [n, r.rows[0].id]);
            } else {
                await pool.query(`
                    INSERT INTO tarjeta (id_vehiculo, propietario, marca_linea, clave, n_tarjeta, placa, rfc, foto_tarjeta)
                    SELECT id, '', LEFT(marca || ' ' || submarca, 50), '', '', COALESCE(serie, ''), '', $2
                    FROM vehiculo WHERE id = $1
                `, [id, n]);
            }
        }
        if (poliza !== undefined) {
            const n = typeof poliza === 'string' && poliza ? guardarFoto(poliza, 'polizas') : null;
            if (n) nuevas.push([n, 'polizas']);
            const r = await pool.query('SELECT id, foto_poliza FROM poliza WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [id]);
            if (r.rows.length) {
                viejas.push([r.rows[0].foto_poliza, 'polizas']);
                await pool.query('UPDATE poliza SET foto_poliza = $1 WHERE id = $2', [n, r.rows[0].id]);
            } else {
                await pool.query(`INSERT INTO poliza (id_vehiculo, folio, aseguradora, foto_poliza) VALUES ($1, '', '', $2)`, [id, n]);
            }
        }
        viejas.forEach(([f, c]) => borrarFoto(f, c));
        res.json({ mensaje: 'Fotos guardadas' });
    } catch (err) {
        nuevas.forEach(([f, c]) => borrarFoto(f, c));
        console.error('Error en PUT /api/expedientes/:id/fotos:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Error al guardar las fotos' });
    }
});

app.post('/api/expedientes', async (req, res) => {
    const client = await pool.connect();
    try {
        const {
            id_vehiculo, cilindros, combustible, litros, capacidad, servicio,
            propietario, marca_linea, clave, vigencia_tarjeta,
            no_tarjeta, placa, rfc, aseguradora, folio_poliza,
            fecha_inicio_poliza, fecha_vencimiento_poliza
        } = req.body;

        const idVeh = parseInt(id_vehiculo, 10);
        if (!Number.isFinite(idVeh)) {
            return res.status(400).json({ error: 'ID de vehículo no válido.' });
        }

        const toInt = val => {
            const n = parseInt(String(val ?? '').replace(/[^\d-]/g, ''), 10);
            return Number.isFinite(n) ? n : null;
        };
        const toFloat = val => {
            const n = parseFloat(String(val ?? '').replace(/[^\d.-]/g, ''));
            return Number.isFinite(n) ? n : null;
        };
        const txt = (val, max) => String(val ?? '').trim().slice(0, max);

        const vCilindros = toInt(cilindros);
        const vLitros = toFloat(litros);
        const vCapacidad = toInt(capacidad);
        const vCombustible = txt(combustible, 30);
        const vServicio = txt(servicio, 50);

        const vPropietario = txt(propietario, 50);
        const vMarcaLinea = txt(marca_linea, 50);
        const vClave = txt(clave, 15);
        const vVigenciaTarj = vigencia_tarjeta ? vigencia_tarjeta : null;
        const vNoTarjeta = txt(no_tarjeta, 35);
        const vPlaca = txt(placa, 20).toUpperCase();
        const vRfc = txt(rfc, 15).toUpperCase();

        const vAseguradora = txt(aseguradora, 35);
        const vFolioPoliza = txt(folio_poliza, 20);
        const vFechaInicioPol = fecha_inicio_poliza ? fecha_inicio_poliza : null;
        const vFechaVencPol = fecha_vencimiento_poliza ? fecha_vencimiento_poliza : null;

        await client.query('BEGIN');

        const checkDet = await client.query('SELECT id FROM detallesmecanico WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [idVeh]);
        if (checkDet.rows.length > 0) {
            await client.query(`
                UPDATE detallesmecanico
                SET cilindros = $2, combustible = $3, litros = $4, capacidad = $5, servicio = $6
                WHERE id = $1
            `, [checkDet.rows[0].id, vCilindros, vCombustible, vLitros, vCapacidad, vServicio]);
        } else {
            await client.query(`
                INSERT INTO detallesmecanico (id_vehiculo, cilindros, combustible, litros, capacidad, servicio)
                VALUES ($1, $2, $3, $4, $5, $6)
            `, [idVeh, vCilindros, vCombustible, vLitros, vCapacidad, vServicio]);
        }

        const checkTarj = await client.query('SELECT id FROM tarjeta WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [idVeh]);
        if (checkTarj.rows.length > 0) {
            await client.query(`
                UPDATE tarjeta
                SET propietario = $1, marca_linea = $2, clave = $3, vigencia = $4, n_tarjeta = $5, placa = $6, rfc = $7
                WHERE id = $8
            `, [vPropietario, vMarcaLinea, vClave, vVigenciaTarj, vNoTarjeta, vPlaca, vRfc, checkTarj.rows[0].id]);
        } else {
            await client.query(`
                INSERT INTO tarjeta (id_vehiculo, propietario, marca_linea, clave, vigencia, n_tarjeta, placa, rfc)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `, [idVeh, vPropietario, vMarcaLinea, vClave, vVigenciaTarj, vNoTarjeta, vPlaca, vRfc]);
        }

        const checkPol = await client.query('SELECT id FROM poliza WHERE id_vehiculo = $1 ORDER BY id DESC LIMIT 1', [idVeh]);
        if (checkPol.rows.length > 0) {
            await client.query(`
                UPDATE poliza
                SET folio = $2, aseguradora = $3, fecha_inicio = $4, fecha_vencimiento = $5
                WHERE id = $1
            `, [checkPol.rows[0].id, vFolioPoliza, vAseguradora, vFechaInicioPol, vFechaVencPol]);
        } else {
            await client.query(`
                INSERT INTO poliza (id_vehiculo, folio, aseguradora, fecha_inicio, fecha_vencimiento)
                VALUES ($1, $2, $3, $4, $5)
            `, [idVeh, vFolioPoliza, vAseguradora, vFechaInicioPol, vFechaVencPol]);
        }

        await client.query('COMMIT');
        res.json({ mensaje: 'Expediente actualizado y guardado correctamente en todas las tablas.' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('❌ Error detallado en POST /api/expedientes:', err.message);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// ==========================================
// 7. ALERTAS Y VENCIMIENTOS PARA DASHBOARD
// ==========================================
app.get('/api/alertas-vencimientos', async (req, res) => {
    try {
        const query = `
            SELECT 
                v.id,
                v.marca,
                v.submarca,
                v.modelo,
                v.kilometraje,
                v.km_servicio,
                v.nombre_oficina,
                COALESCE(t.placa, v.serie) AS placa,
                to_char(t.vigencia, 'YYYY-MM-DD') AS vigencia_tarjeta,
                to_char(p.fecha_vencimiento, 'YYYY-MM-DD') AS vigencia_poliza,
                (t.vigencia - CURRENT_DATE) AS dias_tarjeta,
                (p.fecha_vencimiento - CURRENT_DATE) AS dias_poliza
            FROM vehiculo v
            LEFT JOIN LATERAL (
                SELECT placa, vigencia FROM tarjeta WHERE id_vehiculo = v.id ORDER BY id DESC LIMIT 1
            ) t ON true
            LEFT JOIN LATERAL (
                SELECT fecha_vencimiento FROM poliza WHERE id_vehiculo = v.id ORDER BY id DESC LIMIT 1
            ) p ON true
            WHERE v.estatus = true
            ORDER BY v.id ASC;
        `;
        const { rows } = await pool.query(query);
        const alertas = [];

        rows.forEach(v => {
            const vehiculoNombre = `${v.marca} ${v.submarca} (${v.placa || 'S/P'})`;

            // 1. Servicio por Kilometraje
            const diffKm = (parseInt(v.km_servicio, 10) || 0) - (parseInt(v.kilometraje, 10) || 0);
            if (diffKm <= 0) {
                alertas.push({
                    id_vehiculo: v.id,
                    tipo: 'servicio',
                    nivel: 'requiere',
                    vehiculo: vehiculoNombre,
                    oficina: v.nombre_oficina || 'Sin asignar',
                    mensaje: `Servicio vencido (${Math.abs(diffKm).toLocaleString()} km excedidos)`
                });
            } else if (diffKm <= 500) {
                alertas.push({
                    id_vehiculo: v.id,
                    tipo: 'servicio',
                    nivel: 'proximo',
                    vehiculo: vehiculoNombre,
                    oficina: v.nombre_oficina || 'Sin asignar',
                    mensaje: `Servicio en ${diffKm.toLocaleString()} km`
                });
            }

            // 2. Tarjeta de Circulación (30 días)
            if (v.dias_tarjeta !== null) {
                const dTarj = parseInt(v.dias_tarjeta, 10);
                if (dTarj <= 0) {
                    alertas.push({
                        id_vehiculo: v.id,
                        tipo: 'tarjeta',
                        nivel: 'requiere',
                        vehiculo: vehiculoNombre,
                        oficina: v.nombre_oficina || 'Sin asignar',
                        mensaje: dTarj === 0
                            ? `Tarjeta vence HOY (${v.vigencia_tarjeta})`
                            : `Tarjeta vencida hace ${Math.abs(dTarj)}d (${v.vigencia_tarjeta})`
                    });
                } else if (dTarj <= 30) {
                    alertas.push({
                        id_vehiculo: v.id,
                        tipo: 'tarjeta',
                        nivel: 'proximo',
                        vehiculo: vehiculoNombre,
                        oficina: v.nombre_oficina || 'Sin asignar',
                        mensaje: `Tarjeta vence en ${dTarj}d (${v.vigencia_tarjeta})`
                    });
                }
            }

            // 3. Póliza de Seguro (30 días)
            if (v.dias_poliza !== null) {
                const dPol = parseInt(v.dias_poliza, 10);
                if (dPol <= 0) {
                    alertas.push({
                        id_vehiculo: v.id,
                        tipo: 'poliza',
                        nivel: 'requiere',
                        vehiculo: vehiculoNombre,
                        oficina: v.nombre_oficina || 'Sin asignar',
                        mensaje: dPol === 0
                            ? `Póliza vence HOY (${v.vigencia_poliza})`
                            : `Póliza vencida hace ${Math.abs(dPol)}d (${v.vigencia_poliza})`
                    });
                } else if (dPol <= 30) {
                    alertas.push({
                        id_vehiculo: v.id,
                        tipo: 'poliza',
                        nivel: 'proximo',
                        vehiculo: vehiculoNombre,
                        oficina: v.nombre_oficina || 'Sin asignar',
                        mensaje: `Póliza vence en ${dPol}d (${v.vigencia_poliza})`
                    });
                }
            }
        });

        res.json({
            total: alertas.length,
            vencidos: alertas.filter(a => a.nivel === 'requiere').length,
            proximos: alertas.filter(a => a.nivel === 'proximo').length,
            alertas
        });
    } catch (err) {
        console.error('Error en GET /api/alertas-vencimientos:', err);
        res.status(500).json({ error: 'Error al calcular alertas de vencimientos' });
    }
});

const PORT = 3000;
app.listen(PORT, () => {
    console.log(`🚀 Servidor corriendo en http://localhost:${PORT}`);
});