const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' })); // Límite amplio para recibir firmas Base64 e inspecciones pesadas

// Configuración de conexión a PostgreSQL
const pool = new Pool({
    user: 'postgres',
    host: 'localhost',
    database: 'sistema_gestor_vehicular',
    password: 'ant0n10', // Tu contraseña de PostgreSQL / pgAdmin
    port: 5432,
});

// Comprobar la conexión a la Base de Datos al arrancar
pool.connect((err, client, release) => {
    if (err) {
        return console.error('❌ Error al conectar con PostgreSQL:', err.stack);
    }
    console.log('✅ Conexión exitosa a PostgreSQL (gestion_vehiculos)');
    release();
});

// ==========================================
// 1. RUTAS PARA CONDUCTORES / LICENCIAS
// ==========================================

// Obtener todos los conductores
app.get('/api/conductores', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM conductores ORDER BY id_conductor DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/conductores:', err);
        res.status(500).json({ error: err.message });
    }
});

// Registrar un nuevo conductor (Dar de alta)
app.post('/api/conductores', async (req, res) => {
    const { nombre_completo, numero_licencia, tipo_licencia, fecha_vencimiento, es_permanente } = req.body;
    try {
        const esPerm = Boolean(es_permanente);
        const fechaVal = (esPerm || !fecha_vencimiento || fecha_vencimiento.trim() === '') ? null : fecha_vencimiento;

        const query = `
            INSERT INTO conductores (nombre_completo, numero_licencia, tipo_licencia, fecha_vencimiento, es_permanente, activo, fecha_registro)
            VALUES ($1, $2, $3, $4, $5, true, NOW()) RETURNING *;
        `;
        const result = await pool.query(query, [nombre_completo, numero_licencia, tipo_licencia, fechaVal, esPerm]);
        res.status(201).json({ status: 'ok', data: result.rows[0] });
    } catch (err) {
        console.error('Error en POST /api/conductores:', err);
        res.status(500).json({ error: err.message });
    }
});

// Eliminar un conductor
app.delete('/api/conductores/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM conductores WHERE id_conductor = $1 RETURNING *', [id]);
        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Conductor no encontrado' });
        }
        res.json({ mensaje: 'Conductor eliminado correctamente' });
    } catch (err) {
        console.error('Error en DELETE /api/conductores:', err);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// 2. RUTAS PARA VEHÍCULOS Y MANTENIMIENTO
// ==========================================

// Obtener todos los vehículos con su historial de mantenimientos
app.get('/api/vehiculos', async (req, res) => {
    try {
        const resultVehiculos = await pool.query('SELECT * FROM vehiculos ORDER BY placa ASC');
        const vehiculos = resultVehiculos.rows;

        for (let v of vehiculos) {
            try {
                const resFallas = await pool.query(
                    'SELECT id_mantenimiento, fecha_reporte, tipo_reporte, descripcion FROM mantenimientos_fallas WHERE placa_vehiculo = $1 ORDER BY id_mantenimiento DESC',
                    [v.placa]
                );
                v.historialFallas = resFallas.rows;
            } catch (fallaErr) {
                v.historialFallas = [];
            }
        }

        res.json(vehiculos);
    } catch (err) {
        console.error('Error en GET /api/vehiculos:', err);
        res.status(500).json({ error: err.message });
    }
});

// Registrar nuevo vehículo
app.post('/api/vehiculos', async (req, res) => {
    const { nombre_modelo, numero_economico, placa, fecha_compra_llantas, km_actual, km_proximo_servicio } = req.body;
    try {
        const query = `
            INSERT INTO vehiculos (placa, nombre_modelo, numero_economico, km_actual, km_proximo_servicio, fecha_compra_llantas, activo, fecha_registro)
            VALUES ($1, $2, $3, $4, $5, $6, true, NOW()) RETURNING *;
        `;
        const result = await pool.query(query, [placa, nombre_modelo, numero_economico, km_actual, km_proximo_servicio, fecha_compra_llantas || null]);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('Error en POST /api/vehiculos:', err);
        res.status(500).json({ error: err.message });
    }
});

// Registrar Mantenimiento / Falla
app.post('/api/fallas', async (req, res) => {
    const { placa_vehiculo, tipo_reporte, descripcion } = req.body;
    try {
        const query = `
            INSERT INTO mantenimientos_fallas (placa_vehiculo, tipo_reporte, descripcion, fecha_reporte)
            VALUES ($1, $2, $3, CURRENT_DATE) RETURNING *;
        `;
        const result = await pool.query(query, [placa_vehiculo, tipo_reporte, descripcion]);
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('Error en POST /api/fallas:', err);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// 3. RUTAS PARA RESPONSIVAS E INSPECCIONES
// ==========================================

// Guardar Registro Completo de Responsiva e Inspección
app.post('/api/responsivas', async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN'); // Transacción segura

        const {
            id_proyecto, requiere_viaticos, no_tag, id_conductor, placa_vehiculo,
            cliente, destino_ruta, tipo_proyecto, actividad_desarrollar,
            fecha_salida, hora_salida, km_salida, fecha_llegada, hora_llegada, km_llegada,
            firma_conductor, firma_jefe_grupo, firma_autorizacion, inspeccion
        } = req.body;

        // 1. Insertar en la tabla responsivas
        const queryResponsiva = `
            INSERT INTO responsivas (
                id_proyecto, requiere_viaticos, no_tag, id_conductor, placa_vehiculo,
                cliente, destino_ruta, tipo_proyecto, actividad_desarrollar,
                fecha_salida, hora_salida, km_salida, fecha_llegada, hora_llegada, km_llegada,
                firma_conductor, firma_jefe_grupo, firma_autorizacion
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
            RETURNING id_responsiva;
        `;

        const resResp = await client.query(queryResponsiva, [
            id_proyecto, requiere_viaticos, no_tag, id_conductor, placa_vehiculo,
            cliente, destino_ruta, tipo_proyecto, actividad_desarrollar,
            fecha_salida, hora_salida, km_salida, fecha_llegada || null, hora_llegada || null, km_llegada || null,
            firma_conductor, firma_jefe_grupo, firma_autorizacion
        ]);

        const id_responsiva = resResp.rows[0].id_responsiva;

        // 2. Insertar en la tabla inspecciones_vehiculo (si viene la inspección)
        if (inspeccion) {
            const queryInspeccion = `
                INSERT INTO inspecciones_vehiculo (
                    id_responsiva, nivel_gasolina, psi_del_izq, psi_del_der, psi_tras_izq, psi_tras_der,
                    motor_aceite, motor_frenos, motor_anticongelante, motor_limpiaparabrisas, obs_motor,
                    checklist_items, carroceria_danio_canvas
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13);
            `;

            await client.query(queryInspeccion, [
                id_responsiva,
                inspeccion.nivel_gasolina,
                inspeccion.psi_del_izq,
                inspeccion.psi_del_der,
                inspeccion.psi_tras_izq,
                inspeccion.psi_tras_der,
                inspeccion.motor_aceite,
                inspeccion.motor_frenos,
                inspeccion.motor_anticongelante,
                inspeccion.motor_limpiaparabrisas,
                inspeccion.obs_motor,
                JSON.stringify(inspeccion.checklist_items),
                inspeccion.carroceria_danio_canvas
            ]);
        }

        // 3. Actualizar kilometraje actual en la tabla vehiculos
        await client.query('UPDATE vehiculos SET km_actual = $1 WHERE placa = $2', [km_salida, placa_vehiculo]);

        await client.query('COMMIT');
        res.status(201).json({ status: 'éxito', id_responsiva });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error al guardar responsiva:', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Obtener todas las responsivas (para historial)
app.get('/api/responsivas', async (req, res) => {
    try {
        const query = `
            SELECT 
                r.id_responsiva, 
                r.id_proyecto, 
                c.nombre_completo AS conductor, 
                v.nombre_modelo AS vehiculo, 
                r.placa_vehiculo, 
                r.cliente, 
                r.destino_ruta, 
                r.fecha_salida, 
                r.hora_salida 
            FROM responsivas r
            JOIN conductores c ON r.id_conductor = c.id_conductor
            JOIN vehiculos v ON r.placa_vehiculo = v.placa
            ORDER BY r.id_responsiva DESC;
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        console.error('Error en GET /api/responsivas:', err);
        res.status(500).json({ error: err.message });
    }
});

// ==========================================
// INICIALIZACIÓN DEL SERVIDOR
// ==========================================
app.listen(3000, () => {
    console.log('🚀 Servidor activo en http://localhost:3000');
});