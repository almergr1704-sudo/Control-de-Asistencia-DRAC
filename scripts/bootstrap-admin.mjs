#!/usr/bin/env node
/**
 * DRAC Cajamarca - Script de Instalación Inicial de Administrador (SUPER_ADMIN)
 * Uso:
 *   node scripts/bootstrap-admin.mjs
 * Lee ADMIN_BOOTSTRAP_USERNAME, ADMIN_BOOTSTRAP_EMAIL y ADMIN_BOOTSTRAP_PASSWORD desde variables de entorno
 * (o solicita por consola interactiva). Nunca almacena contraseñas por defecto en el código.
 */
import crypto from 'crypto';
import readline from 'readline';
import pg from 'pg';

const { Pool } = pg;

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (ans) => {
      rl.close();
      resolve(String(ans || '').trim());
    });
  });
}

async function hashScrypt(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const buf = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
  return { salt, packed: `scrypt:${salt}:${buf.toString('hex')}` };
}

async function main() {
  const dbUrl = process.env.DATABASE_URL;
  const pool = new Pool(
    dbUrl
      ? { connectionString: dbUrl }
      : {
          host: process.env.PGHOST || '127.0.0.1',
          port: Number(process.env.PGPORT) || 5432,
          database: process.env.PGDATABASE || 'drac_asistencia',
          user: process.env.PGUSER || 'drac_app',
          password: process.env.PGPASSWORD || undefined,
        }
  );

  try {
    const username = (process.env.ADMIN_BOOTSTRAP_USERNAME || (await promptHidden('Usuario SUPER_ADMIN (ej. admin.drac): '))).toLowerCase();
    const email = (process.env.ADMIN_BOOTSTRAP_EMAIL || (await promptHidden('Correo institucional: '))).toLowerCase();
    const dni = (process.env.ADMIN_BOOTSTRAP_DNI || (await promptHidden('DNI (8 dígitos): '))).trim();
    const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || (await promptHidden('Contraseña inicial (mínimo 8 caracteres, se exigirá cambio al entrar): '));

    if (!username || !email || !dni || password.length < 8) {
      throw new Error('Datos inválidos: usuario, email, DNI y contraseña (mín. 8 caracteres) son obligatorios.');
    }

    const { salt, packed } = await hashScrypt(password);

    await pool.query('BEGIN');
    await pool.query(
      `INSERT INTO dependencias (id, codigo, nombre, tipo, direccion, activo)
       VALUES ('dep-01', 'SEDE-01', 'Sede Central - DRAC Cajamarca', 'SEDE_CENTRAL', 'Jr. Huánuco N° 100, Cajamarca', TRUE)
       ON CONFLICT (id) DO NOTHING`
    );

    await pool.query(
      `INSERT INTO trabajadores (id, codigo_drac, dni, nombres, apellido_paterno, apellido_materno, email, dependencia_id, cargo_nombre, es_jefe, estado)
       VALUES ('emp-super-admin', 'DRAC-0001', $1, 'Administrador', 'General', 'DRAC', $2, 'dep-01', 'Administrador del Sistema', TRUE, 'ACTIVO')
       ON CONFLICT (dni) DO UPDATE SET email = EXCLUDED.email, updated_at = CURRENT_TIMESTAMP`,
      [dni, email]
    );

    const empRes = await pool.query(`SELECT id FROM trabajadores WHERE dni = $1 LIMIT 1`, [dni]);
    const trabajadorId = empRes.rows[0].id;

    await pool.query(
      `INSERT INTO usuarios (username, trabajador_id, email, roles, primary_role, password_algo, password_hash, password_salt, requiere_cambio_password, activo)
       VALUES ($1, $2, $3, ARRAY['SUPER_ADMIN']::TEXT[], 'SUPER_ADMIN', 'scrypt', $4, $5, TRUE, TRUE)
       ON CONFLICT (username) DO UPDATE SET
         password_algo = 'scrypt',
         password_hash = EXCLUDED.password_hash,
         password_salt = EXCLUDED.password_salt,
         roles = ARRAY['SUPER_ADMIN']::TEXT[],
         primary_role = 'SUPER_ADMIN',
         requiere_cambio_password = TRUE,
         activo = TRUE,
         updated_at = CURRENT_TIMESTAMP`,
      [username, trabajadorId, email, packed, salt]
    );

    await pool.query('COMMIT');
    console.log(`[OK] Administrador inicial '${username}' creado/actualizado con rol SUPER_ADMIN y cambio de contraseña obligatorio en el primer ingreso.`);
  } catch (err) {
    await pool.query('ROLLBACK').catch(() => {});
    console.error('[ERROR bootstrap-admin]', err?.message || err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
