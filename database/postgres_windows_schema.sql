-- =============================================================================
-- ESQUEMA INSTITUCIONAL STANDALONE POSTGRESQL 16/17 - WINDOWS SERVER (OCI)
-- Sistema de Control de Asistencia Institucional - DRAC Cajamarca
-- Versión: 2026.05.01-OCI-WIN
-- =============================================================================
-- CARACTERÍSTICAS:
--   * Cero dependencias de Supabase (sin auth.users, sin supabase_realtime, sin anon/authenticated RLS).
--   * Idempotente y no destructivo (CREATE IF NOT EXISTS, sin DROP TABLE / TRUNCATE).
--   * Autenticación propia en PostgreSQL (usuarios, user_sessions, password_history).
--   * Almacenamiento de adjuntos desacoplado hacia Oracle Object Storage (archivos_institucionales).
--   * Notificaciones en tiempo real nativas vía LISTEN/NOTIFY (fn_notify_drac_change).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "btree_gist";

-- =============================================================================
-- 1. TIPOS ENUMERADOS (ENUMS)
-- =============================================================================
DO $$ BEGIN
    CREATE TYPE app_origin_enum AS ENUM ('WEB', 'DESKTOP', 'ZK_AGENT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE rol_usuario_enum AS ENUM (
        'ADMIN_GENERAL',
        'JEFE_RRHH',
        'DIRECTOR_GENERAL',
        'CONTROL_ASISTENCIA',
        'JEFE_INMEDIATO',
        'TRABAJADOR',
        'SEGURIDAD_GARITA',
        'JEFE',
        'VIGILANCIA',
        'EMPLOYEE',
        'SUPERVISOR',
        'HR_ADMIN',
        'SECURITY_GUARD'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE dependencia_tipo_enum AS ENUM ('SEDE_CENTRAL', 'AGENCIA_AGRARIA');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE papeleta_estado_enum AS ENUM (
        'DRAFT', 'PENDING_BOSS', 'PENDING_HR', 'APPROVED',
        'IN_PROGRESS', 'IN_OUTING', 'COMPLETED', 'REJECTED', 'CANCELLED',
        'AUTORIZADA_JEFE', 'VALIDADA_RRHH', 'RECHAZADA',
        'SALIDA_EFECTUADA', 'RETORNO_REGISTRADO', 'PENDIENTE_JEFE',
        'PENDIENTE_RRHH', 'APROBADA', 'EMITIDA'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE vacacion_estado_enum AS ENUM (
        'PENDING_BOSS', 'PENDING_HR', 'APPROVED', 'IN_PROGRESS', 'COMPLETED', 'REJECTED',
        'SOLICITADA', 'VISTO_BUENO_JEFE', 'VB_JEFE', 'OBSERVADA',
        'RECHAZADA', 'APROBADA_RRHH', 'APROBADA', 'PROGRAMADA',
        'EN_CURSO', 'FINALIZADA', 'CANCELADA'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE encargatura_estado_enum AS ENUM (
        'PENDIENTE', 'ACTIVE', 'VIGENTE', 'FINISHED', 'FINALIZADA', 'CANCELLED', 'ANULADA', 'INACTIVE'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE zkteco_protocol_enum AS ENUM ('PUSH_ADMS', 'AGENT_TCP', 'TCP_DIRECT', 'TCP', 'UDP');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- =============================================================================
-- 2. CONTROL DE MIGRACIONES Y SINCRONIZACIÓN
-- =============================================================================
CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(100) PRIMARY KEY,
    version VARCHAR(40) NOT NULL,
    description TEXT NOT NULL,
    checksum VARCHAR(128),
    applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    app_version VARCHAR(40),
    status VARCHAR(30) NOT NULL DEFAULT 'APPLIED'
);

CREATE TABLE IF NOT EXISTS drac_sync_records (
    entity_type VARCHAR(80) NOT NULL,
    entity_id VARCHAR(160) NOT NULL,
    payload JSONB NOT NULL,
    record_version INT NOT NULL DEFAULT 1,
    origin VARCHAR(20) NOT NULL DEFAULT 'DESKTOP',
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_drac_sync_records_updated ON drac_sync_records(entity_type, updated_at DESC);

CREATE TABLE IF NOT EXISTS sync_outbox_audit (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    idempotency_key VARCHAR(200) UNIQUE NOT NULL,
    entity_type VARCHAR(80) NOT NULL,
    entity_id VARCHAR(120) NOT NULL,
    operation VARCHAR(20) NOT NULL,
    record_version INT NOT NULL DEFAULT 1,
    origin VARCHAR(20) NOT NULL DEFAULT 'DESKTOP',
    payload JSONB,
    status VARCHAR(30) NOT NULL DEFAULT 'SINCRONIZADO',
    synced_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_audit_entity ON sync_outbox_audit(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_audit_synced ON sync_outbox_audit(synced_at DESC);

-- =============================================================================
-- 3. ESTRUCTURA ORGANIZACIONAL
-- =============================================================================
CREATE TABLE IF NOT EXISTS dependencias (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(180) NOT NULL,
    tipo VARCHAR(40) NOT NULL DEFAULT 'SEDE_CENTRAL',
    ubigeo VARCHAR(20),
    direccion TEXT,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS direcciones (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(180) NOT NULL,
    tipo VARCHAR(50) DEFAULT 'DIRECCION',
    dependencia_id VARCHAR(80) NOT NULL REFERENCES dependencias(id) ON DELETE RESTRICT,
    director_id VARCHAR(80),
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS areas_oficinas (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(180) NOT NULL,
    tipo VARCHAR(40) DEFAULT 'AREA',
    direccion_id VARCHAR(80) REFERENCES direcciones(id) ON DELETE RESTRICT,
    dependencia_id VARCHAR(80) NOT NULL REFERENCES dependencias(id) ON DELETE RESTRICT,
    parent_area_id VARCHAR(80),
    jefe_actual_id VARCHAR(80),
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS cargos (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(180) NOT NULL,
    nivel_jerarquico VARCHAR(60),
    area_id VARCHAR(80) REFERENCES areas_oficinas(id) ON DELETE SET NULL,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS regimenes_laborales (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(120) NOT NULL,
    descripcion TEXT,
    activo BOOLEAN NOT NULL DEFAULT TRUE
);

-- =============================================================================
-- 4. PADRÓN OFICIAL DE TRABAJADORES
-- =============================================================================
CREATE TABLE IF NOT EXISTS trabajadores (
    id VARCHAR(80) PRIMARY KEY,
    codigo_drac VARCHAR(30) UNIQUE NOT NULL,
    dni VARCHAR(20) UNIQUE NOT NULL,
    nombres VARCHAR(120) NOT NULL,
    apellido_paterno VARCHAR(120) NOT NULL,
    apellido_materno VARCHAR(120) NOT NULL DEFAULT '',
    email VARCHAR(180),
    telefono VARCHAR(30),
    direccion TEXT,
    dependencia_id VARCHAR(80) REFERENCES dependencias(id) ON DELETE RESTRICT,
    direccion_organo_id VARCHAR(80) REFERENCES direcciones(id) ON DELETE SET NULL,
    area_id VARCHAR(80) REFERENCES areas_oficinas(id) ON DELETE SET NULL,
    subarea_id VARCHAR(80),
    cargo_id VARCHAR(80) REFERENCES cargos(id) ON DELETE SET NULL,
    cargo_nombre VARCHAR(180),
    regimen_id VARCHAR(80) REFERENCES regimenes_laborales(id) ON DELETE SET NULL,
    regimen_laboral VARCHAR(80),
    condicion_laboral VARCHAR(60) DEFAULT 'NOMBRADO',
    supervisor_id VARCHAR(80),
    es_jefe BOOLEAN NOT NULL DEFAULT FALSE,
    unidad_dirigida_id VARCHAR(80),
    unidad_dirigida_type VARCHAR(50),
    zkteco_pin VARCHAR(60),
    biometric_user_id VARCHAR(60),
    estado VARCHAR(30) NOT NULL DEFAULT 'ACTIVO',
    fecha_ingreso DATE NOT NULL DEFAULT CURRENT_DATE,
    record_version INT NOT NULL DEFAULT 1,
    updated_by_origin VARCHAR(20) DEFAULT 'WEB',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_trabajadores_dni ON trabajadores(dni);
CREATE INDEX IF NOT EXISTS idx_trabajadores_codigo_drac ON trabajadores(codigo_drac);
CREATE INDEX IF NOT EXISTS idx_trabajadores_zkteco_pin ON trabajadores(zkteco_pin);
CREATE INDEX IF NOT EXISTS idx_trabajadores_area ON trabajadores(area_id);
CREATE INDEX IF NOT EXISTS idx_trabajadores_dependencia ON trabajadores(dependencia_id);

-- =============================================================================
-- 5. FUNCIÓN TRANSACCIONAL CORRELATIVO DRAC CON RELLENO DE HUECOS
-- =============================================================================
CREATE OR REPLACE FUNCTION generate_next_drac_code()
RETURNS VARCHAR AS $$
DECLARE
    v_next_num INT := 1;
    v_cand INT := 1;
    v_found BOOLEAN;
BEGIN
    PERFORM pg_advisory_xact_lock(74291845);
    FOR v_cand IN 1..99999 LOOP
        SELECT EXISTS (
            SELECT 1 FROM trabajadores
            WHERE codigo_drac = 'DRAC-' || LPAD(v_cand::TEXT, 4, '0')
        ) INTO v_found;
        IF NOT v_found THEN
            v_next_num := v_cand;
            EXIT;
        END IF;
    END LOOP;
    RETURN 'DRAC-' || LPAD(v_next_num::TEXT, 4, '0');
END;
$$ LANGUAGE plpgsql;

-- =============================================================================
-- 6. AUTENTICACIÓN PROPIA EN POSTGRESQL (SIN SUPABASE GOTRUE)
-- =============================================================================
CREATE TABLE IF NOT EXISTS usuarios (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    username VARCHAR(100) UNIQUE NOT NULL,
    trabajador_id VARCHAR(80) UNIQUE REFERENCES trabajadores(id) ON DELETE CASCADE,
    email VARCHAR(180) UNIQUE NOT NULL,
    roles TEXT[] NOT NULL DEFAULT ARRAY['TRABAJADOR']::TEXT[],
    primary_role VARCHAR(60) NOT NULL DEFAULT 'TRABAJADOR',
    password_algo VARCHAR(30) NOT NULL DEFAULT 'scrypt', -- 'argon2id' o 'scrypt'
    password_hash TEXT,
    password_salt TEXT,
    requiere_cambio_password BOOLEAN NOT NULL DEFAULT TRUE,
    failed_attempts INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMP WITH TIME ZONE,
    token_version INT NOT NULL DEFAULT 1,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    ultimo_acceso TIMESTAMP WITH TIME ZONE,
    last_password_change TIMESTAMP WITH TIME ZONE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_usuarios_username_lower ON usuarios(LOWER(username));
CREATE INDEX IF NOT EXISTS idx_usuarios_email_lower ON usuarios(LOWER(email));

CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    usuario_id UUID NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    token_jti VARCHAR(128) UNIQUE NOT NULL,
    refresh_token_hash VARCHAR(256),
    refresh_expires_at TIMESTAMP WITH TIME ZONE,
    app_origin VARCHAR(20) NOT NULL DEFAULT 'WEB',
    ip_address VARCHAR(64),
    user_agent TEXT,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    revoked_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_usuario ON user_sessions(usuario_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_sessions_refresh_hash ON user_sessions(refresh_token_hash) WHERE refresh_token_hash IS NOT NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS password_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    usuario_id UUID NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    password_algo VARCHAR(30) NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- =============================================================================
-- 7. HORARIOS, TURNOS Y ASIGNACIONES
-- =============================================================================
CREATE TABLE IF NOT EXISTS turnos (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(150) NOT NULL,
    hora_inicio TIME NOT NULL,
    hora_fin TIME NOT NULL,
    window_entry_start TIME,
    window_exit_limit TIME,
    tolerancia_minutos INT NOT NULL DEFAULT 10,
    tolerancia_salida_minutos INT NOT NULL DEFAULT 0,
    is_overnight BOOLEAN NOT NULL DEFAULT FALSE,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS horarios (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    nombre VARCHAR(150) NOT NULL,
    total_turnos INT NOT NULL CHECK (total_turnos IN (1, 2)),
    turno1_id VARCHAR(80) NOT NULL REFERENCES turnos(id) ON DELETE RESTRICT,
    turno2_id VARCHAR(80) REFERENCES turnos(id) ON DELETE RESTRICT,
    working_days JSONB NOT NULL DEFAULT '["MON","TUE","WED","THU","FRI"]'::jsonb,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS asignacion_horarios (
    id VARCHAR(80) PRIMARY KEY,
    trabajador_id VARCHAR(80) NOT NULL REFERENCES trabajadores(id) ON DELETE CASCADE,
    horario_id VARCHAR(80) NOT NULL REFERENCES horarios(id) ON DELETE RESTRICT,
    fecha_inicio DATE NOT NULL,
    fecha_fin DATE,
    tipo_asignacion VARCHAR(30) DEFAULT 'PERMANENTE',
    motivo TEXT,
    documento_sustento VARCHAR(160),
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_asignacion_horarios_trab ON asignacion_horarios(trabajador_id, fecha_inicio, fecha_fin);

CREATE TABLE IF NOT EXISTS reglas_asistencia (
    id VARCHAR(80) PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL,
    rebote_minutos INT NOT NULL DEFAULT 2 CHECK (rebote_minutos >= 0 AND rebote_minutos <= 60),
    salida_criterio VARCHAR(20) NOT NULL DEFAULT 'PRIMERA' CHECK (salida_criterio IN ('PRIMERA', 'ULTIMA')),
    tolerancia_entrada_min INT NOT NULL DEFAULT 10 CHECK (tolerancia_entrada_min >= 0 AND tolerancia_entrada_min <= 120),
    tolerancia_salida_min INT NOT NULL DEFAULT 0 CHECK (tolerancia_salida_min >= 0 AND tolerancia_salida_min <= 120),
    redondeo_minutos INT NOT NULL DEFAULT 0 CHECK (redondeo_minutos >= 0 AND redondeo_minutos <= 60),
    redondeo_modo VARCHAR(20) NOT NULL DEFAULT 'NINGUNO' CHECK (redondeo_modo IN ('NINGUNO', 'HACIA_ARRIBA', 'HACIA_ABAJO', 'MAS_CERCANO')),
    ventanas_default_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO reglas_asistencia (
    id, nombre, rebote_minutos, salida_criterio, tolerancia_entrada_min,
    tolerancia_salida_min, redondeo_minutos, redondeo_modo, ventanas_default_json, activo
)
VALUES (
    'default-drac',
    'Regla Institucional DRAC Cajamarca',
    2,
    'PRIMERA',
    10,
    0,
    0,
    'NINGUNO',
    '{"entry_before_min": 90, "entry_after_min": 120, "exit_before_min": 60, "exit_after_min": 240}'::jsonb,
    TRUE
)
ON CONFLICT (id) DO NOTHING;

-- =============================================================================
-- 8. ENCARGATURAS, PAPELETAS Y VACACIONES
-- =============================================================================
CREATE TABLE IF NOT EXISTS encargaturas (
    id VARCHAR(80) PRIMARY KEY,
    unidad_id VARCHAR(80) NOT NULL,
    jefe_titular_id VARCHAR(80) NOT NULL REFERENCES trabajadores(id) ON DELETE RESTRICT,
    encargado_id VARCHAR(80) NOT NULL REFERENCES trabajadores(id) ON DELETE RESTRICT,
    tipo_documento VARCHAR(50) DEFAULT 'MEMORANDO',
    documento VARCHAR(150) NOT NULL,
    fecha_documento DATE,
    fecha_inicio DATE NOT NULL,
    fecha_fin DATE NOT NULL,
    motivo TEXT,
    estado VARCHAR(40) NOT NULL DEFAULT 'ACTIVE',
    observaciones TEXT,
    created_by VARCHAR(150),
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_encargatura_fechas CHECK (fecha_fin >= fecha_inicio),
    CONSTRAINT chk_distintos_jefes CHECK (jefe_titular_id <> encargado_id)
);

CREATE INDEX IF NOT EXISTS idx_encargaturas_unidad_fechas ON encargaturas(unidad_id, fecha_inicio, fecha_fin, estado);

CREATE OR REPLACE FUNCTION fn_obtener_jefe_activo_unidad(
    p_unidad_id VARCHAR(80),
    p_fecha DATE DEFAULT CURRENT_DATE
)
RETURNS VARCHAR AS $$
DECLARE
    v_encargado_id VARCHAR(80);
    v_titular_id VARCHAR(80);
BEGIN
    SELECT encargado_id INTO v_encargado_id
    FROM encargaturas
    WHERE unidad_id = p_unidad_id
      AND p_fecha BETWEEN fecha_inicio AND fecha_fin
      AND estado IN ('ACTIVE', 'VIGENTE')
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_encargado_id IS NOT NULL THEN
        RETURN v_encargado_id;
    END IF;

    SELECT jefe_actual_id INTO v_titular_id
    FROM areas_oficinas
    WHERE id = p_unidad_id;

    RETURN v_titular_id;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS papeletas (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40) UNIQUE NOT NULL,
    trabajador_id VARCHAR(80) NOT NULL REFERENCES trabajadores(id) ON DELETE CASCADE,
    aprobador_id VARCHAR(80) REFERENCES trabajadores(id) ON DELETE SET NULL,
    motivo VARCHAR(60) NOT NULL,
    fundamentacion TEXT NOT NULL,
    destino TEXT,
    fecha DATE NOT NULL,
    hora_salida_estimada TIME,
    hora_retorno_estimada TIME,
    hora_real_salida TIME,
    hora_real_retorno TIME,
    sin_retorno BOOLEAN NOT NULL DEFAULT FALSE,
    estado VARCHAR(40) NOT NULL DEFAULT 'PENDING_BOSS',
    boss_approved_at TIMESTAMP WITH TIME ZONE,
    boss_comment TEXT,
    hr_approved_at TIMESTAMP WITH TIME ZONE,
    hr_comment TEXT,
    security_guard_id VARCHAR(80) REFERENCES trabajadores(id) ON DELETE SET NULL,
    rejection_reason TEXT,
    signature_file_id UUID, -- Referencia a archivo en OCI Object Storage (sin base64 pesado en BD)
    record_version INT NOT NULL DEFAULT 1,
    updated_by_origin VARCHAR(20) DEFAULT 'WEB',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_papeletas_trabajador ON papeletas(trabajador_id);
CREATE INDEX IF NOT EXISTS idx_papeletas_fecha_estado ON papeletas(fecha, estado);

CREATE TABLE IF NOT EXISTS vacaciones (
    id VARCHAR(80) PRIMARY KEY,
    codigo VARCHAR(40),
    trabajador_id VARCHAR(80) NOT NULL REFERENCES trabajadores(id) ON DELETE CASCADE,
    tipo VARCHAR(30) NOT NULL DEFAULT 'PARCIAL',
    fecha_inicio DATE NOT NULL,
    fecha_fin DATE NOT NULL,
    dias INT NOT NULL,
    periodo_anual INT NOT NULL,
    estado VARCHAR(40) NOT NULL DEFAULT 'SOLICITADA',
    aprobado_por_rrhh_id VARCHAR(80) REFERENCES trabajadores(id) ON DELETE SET NULL,
    observaciones TEXT,
    record_version INT NOT NULL DEFAULT 1,
    updated_by_origin VARCHAR(20) DEFAULT 'WEB',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_vacaciones_trabajador ON vacaciones(trabajador_id, fecha_inicio, fecha_fin);

-- =============================================================================
-- 9. DISPOSITIVOS BIOMÉTRICOS ZKTECO, USUARIOS DEL RELOJ Y MARCACIONES
-- =============================================================================
CREATE TABLE IF NOT EXISTS dispositivos_zkteco (
    id VARCHAR(80) PRIMARY KEY,
    serial_number VARCHAR(80) UNIQUE,
    name VARCHAR(150) NOT NULL,
    ip_address VARCHAR(60) NOT NULL,
    port INT NOT NULL DEFAULT 4370,
    netmask VARCHAR(40),
    gateway VARCHAR(40),
    dns VARCHAR(40),
    mac_address VARCHAR(40),
    comm_key VARCHAR(40),
    device_id_num INT DEFAULT 1,
    model VARCHAR(80),
    protocol VARCHAR(30) DEFAULT 'TCP',
    dependencia_id VARCHAR(80),
    status VARCHAR(30) DEFAULT 'ONLINE',
    habilitado BOOLEAN NOT NULL DEFAULT TRUE,
    adms_habilitado BOOLEAN NOT NULL DEFAULT TRUE,
    ips_permitidas TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    modo_captura VARCHAR(30) NOT NULL DEFAULT 'TCP_POLLING' CHECK (modo_captura IN ('TCP_POLLING', 'ADMS_PUSH', 'HIBRIDO', 'BIOTIME')),
    colector_asignado_id VARCHAR(80),
    colector_lease_expira_en TIMESTAMP WITH TIME ZONE,
    colector_lease_renovado_en TIMESTAMP WITH TIME ZONE,
    location_detail TEXT,
    last_modified_by VARCHAR(150),
    last_modified_at TIMESTAMP WITH TIME ZONE,
    record_version INT NOT NULL DEFAULT 1,
    updated_by_origin VARCHAR(20) DEFAULT 'DESKTOP',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dispositivos_lease ON dispositivos_zkteco(colector_asignado_id, colector_lease_expira_en);

CREATE TABLE IF NOT EXISTS usuarios_reloj (
    id VARCHAR(160) PRIMARY KEY,
    device_id VARCHAR(80),
    device_sn VARCHAR(80) NOT NULL,
    device_name VARCHAR(150),
    pin VARCHAR(60) NOT NULL,
    uid VARCHAR(60),
    clock_name VARCHAR(150),
    clock_employee_code VARCHAR(60),
    card_number VARCHAR(60),
    privilege_code INT,
    privilege_label VARCHAR(60),
    clock_status VARCHAR(40),
    source_method VARCHAR(40) NOT NULL DEFAULT 'TCP_RAW_ZK',
    source_scope VARCHAR(40) NOT NULL DEFAULT 'DIRECT_CLOCK',
    available_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
    present_on_device BOOLEAN NOT NULL DEFAULT TRUE,
    first_seen_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_queried_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_clock_updated_at TIMESTAMP WITH TIME ZONE,
    missing_since_at TIMESTAMP WITH TIME ZONE,
    record_version INT NOT NULL DEFAULT 1,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_usuarios_reloj_sn_pin UNIQUE (device_sn, pin)
);

CREATE INDEX IF NOT EXISTS idx_usuarios_reloj_sn ON usuarios_reloj(device_sn);
CREATE INDEX IF NOT EXISTS idx_usuarios_reloj_pin ON usuarios_reloj(pin);

CREATE TABLE IF NOT EXISTS vinculaciones_usuario_reloj (
    id VARCHAR(180) PRIMARY KEY,
    device_user_id VARCHAR(160) NOT NULL REFERENCES usuarios_reloj(id) ON DELETE CASCADE,
    device_sn VARCHAR(80) NOT NULL,
    pin VARCHAR(60) NOT NULL,
    trabajador_id VARCHAR(80) REFERENCES trabajadores(id) ON DELETE SET NULL,
    codigo_drac VARCHAR(40),
    dni VARCHAR(20),
    nombre_institucional VARCHAR(200),
    dependencia_name VARCHAR(150),
    area_name VARCHAR(150),
    cargo_name VARCHAR(150),
    estado_vinculacion VARCHAR(40) NOT NULL DEFAULT 'PENDIENTE_VINCULACION',
    link_type VARCHAR(30),
    conflicto_detalle TEXT,
    posible_trabajador_id VARCHAR(80),
    posible_trabajador_nombre VARCHAR(200),
    posible_motivo TEXT,
    observaciones TEXT,
    vinculado_por VARCHAR(150),
    vinculado_en TIMESTAMP WITH TIME ZONE,
    desvinculado_en TIMESTAMP WITH TIME ZONE,
    vigente_desde TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    vigente_hasta TIMESTAMP WITH TIME ZONE,
    migrado_desde_sn VARCHAR(80),
    migrado_en TIMESTAMP WITH TIME ZONE,
    record_version INT NOT NULL DEFAULT 1,
    updated_by_origin VARCHAR(20) DEFAULT 'DESKTOP',
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_vinculacion_vigencia_orden CHECK (vigente_hasta IS NULL OR vigente_hasta > vigente_desde),
    CONSTRAINT excl_vinculacion_sn_pin_rango EXCLUDE USING gist (
        UPPER(device_sn) WITH =,
        pin WITH =,
        tstzrange(vigente_desde, COALESCE(vigente_hasta, 'infinity'::timestamptz), '[)') WITH &&
    ) WHERE (trabajador_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_vinculacion_temporal_lookup
    ON vinculaciones_usuario_reloj(UPPER(device_sn), pin, vigente_desde DESC, vigente_hasta);

CREATE TABLE IF NOT EXISTS historial_usuarios_reloj (
    id VARCHAR(120) PRIMARY KEY,
    device_user_id VARCHAR(160) NOT NULL REFERENCES usuarios_reloj(id) ON DELETE CASCADE,
    device_sn VARCHAR(80) NOT NULL,
    pin VARCHAR(60) NOT NULL,
    tipo_evento VARCHAR(60) NOT NULL,
    trabajador_anterior_id VARCHAR(80),
    trabajador_nuevo_id VARCHAR(80),
    valores_anteriores JSONB,
    valores_nuevos JSONB,
    observacion TEXT,
    usuario_operador VARCHAR(150),
    rol_operador VARCHAR(50),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS consultas_usuarios_reloj (
    id VARCHAR(120) PRIMARY KEY,
    device_id VARCHAR(80),
    device_sn VARCHAR(80),
    device_name VARCHAR(150),
    metodo VARCHAR(40) NOT NULL,
    alcance VARCHAR(40) NOT NULL,
    exito BOOLEAN NOT NULL DEFAULT FALSE,
    mensaje TEXT,
    total_recuperados INT NOT NULL DEFAULT 0,
    nuevos INT NOT NULL DEFAULT 0,
    new_user_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    actualizados INT NOT NULL DEFAULT 0,
    sin_cambios INT NOT NULL DEFAULT 0,
    no_encontrados_en_reloj INT NOT NULL DEFAULT 0,
    reaparecidos INT NOT NULL DEFAULT 0,
    pendientes_vinculacion INT NOT NULL DEFAULT 0,
    vinculados INT NOT NULL DEFAULT 0,
    ejecutado_por VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS colectores_biometricos (
    id VARCHAR(80) PRIMARY KEY,
    nombre VARCHAR(150) NOT NULL,
    sede_dependencia_id VARCHAR(80),
    token_hash VARCHAR(128) UNIQUE NOT NULL,
    token_prefix VARCHAR(24) NOT NULL,
    activo BOOLEAN NOT NULL DEFAULT TRUE,
    revoked_at TIMESTAMP WITH TIME ZONE,
    last_seen_at TIMESTAMP WITH TIME ZONE,
    last_ip VARCHAR(64),
    app_version VARCHAR(40),
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_colectores_activo ON colectores_biometricos(activo) WHERE activo = TRUE;

CREATE TABLE IF NOT EXISTS marcaciones_raw (
    id VARCHAR(140) PRIMARY KEY,
    seq_id BIGSERIAL NOT NULL,
    device_id VARCHAR(80),
    device_sn VARCHAR(80) NOT NULL,
    device_name VARCHAR(150),
    employee_id VARCHAR(80) REFERENCES trabajadores(id) ON DELETE SET NULL,
    employee_codigo_drac VARCHAR(40),
    employee_dni VARCHAR(30),
    employee_code VARCHAR(60) NOT NULL,
    employee_name VARCHAR(200),
    timestamp TIMESTAMP WITH TIME ZONE NOT NULL,
    punch_type VARCHAR(30) NOT NULL DEFAULT 'AUTO',
    punch_state INT DEFAULT 0,
    verify_mode VARCHAR(40) NOT NULL DEFAULT 'FINGERPRINT',
    verify_type VARCHAR(40) NOT NULL DEFAULT 'FINGERPRINT',
    processed BOOLEAN NOT NULL DEFAULT FALSE,
    validation_status VARCHAR(40) NOT NULL DEFAULT 'VALIDA',
    estado_validez VARCHAR(30) NOT NULL DEFAULT 'PENDIENTE',
    motivo_descarte VARCHAR(80),
    ventana_asignada VARCHAR(30),
    recalculada_en TIMESTAMP WITH TIME ZONE,
    vinculo_estado VARCHAR(30) NOT NULL DEFAULT 'VINCULADO',
    source VARCHAR(40) NOT NULL DEFAULT 'TCP' CHECK (source IN ('TCP', 'ADMS', 'BIOTIME')),
    received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    collector_id VARCHAR(80),
    raw_payload JSONB,
    record_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_marcaciones_sn_code_ts UNIQUE (device_sn, employee_code, timestamp)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_marcaciones_raw_seq_id ON marcaciones_raw(seq_id);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_ts ON marcaciones_raw(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_received_at ON marcaciones_raw(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_emp ON marcaciones_raw(employee_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_code ON marcaciones_raw(device_sn, employee_code);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_collector ON marcaciones_raw(collector_id);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_estado_validez ON marcaciones_raw(estado_validez, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_sin_vincular ON marcaciones_raw(vinculo_estado, device_sn, employee_code)
    WHERE vinculo_estado = 'SIN_VINCULAR';

CREATE TABLE IF NOT EXISTS adms_eventos_rechazados (
    id VARCHAR(120) PRIMARY KEY,
    device_sn VARCHAR(80),
    ip_origen VARCHAR(64),
    endpoint VARCHAR(80) NOT NULL,
    motivo VARCHAR(120) NOT NULL,
    detalle TEXT,
    payload_muestra TEXT,
    payload_bytes INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_adms_rechazados_fecha ON adms_eventos_rechazados(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_adms_rechazados_sn ON adms_eventos_rechazados(device_sn, created_at DESC);

-- =============================================================================
-- 10. ASISTENCIAS CONSOLIDADAS Y PERÍODOS CERRADOS
-- =============================================================================
CREATE TABLE IF NOT EXISTS asistencias (
    id VARCHAR(80) PRIMARY KEY,
    trabajador_id VARCHAR(80) NOT NULL REFERENCES trabajadores(id) ON DELETE CASCADE,
    dni VARCHAR(20) NOT NULL,
    codigo_drac VARCHAR(40),
    dependencia_nombre VARCHAR(180),
    direccion_nombre VARCHAR(180),
    area_nombre VARCHAR(180),
    cargo_nombre VARCHAR(180),
    fecha DATE NOT NULL,
    horario_id VARCHAR(80) REFERENCES horarios(id) ON DELETE SET NULL,
    t1_ingreso TIME,
    t1_salida TIME,
    t2_ingreso TIME,
    t2_salida TIME,
    minutos_tardanza INT NOT NULL DEFAULT 0,
    minutos_tardanza_neto INT NOT NULL DEFAULT 0,
    horas_efectivas NUMERIC(5, 2) NOT NULL DEFAULT 0,
    estado VARCHAR(40) NOT NULL DEFAULT 'PUNCTUAL',
    tiene_papeleta BOOLEAN NOT NULL DEFAULT FALSE,
    papeleta_id VARCHAR(80) REFERENCES papeletas(id) ON DELETE SET NULL,
    es_dia_vacaciones BOOLEAN NOT NULL DEFAULT FALSE,
    observaciones TEXT,
    record_version INT NOT NULL DEFAULT 1,
    updated_by_origin VARCHAR(20) DEFAULT 'WEB',
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_asistencia_trabajador_fecha UNIQUE (trabajador_id, fecha)
);

CREATE INDEX IF NOT EXISTS idx_asistencias_fecha ON asistencias(fecha DESC);

CREATE TABLE IF NOT EXISTS closed_periods (
    period VARCHAR(20) PRIMARY KEY, -- YYYY-MM
    closed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closed_by VARCHAR(150) NOT NULL,
    reason TEXT
);

-- =============================================================================
-- 11. ARCHIVOS INSTITUCIONALES (METADATOS -> ORACLE OBJECT STORAGE)
-- =============================================================================
CREATE TABLE IF NOT EXISTS archivos_institucionales (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entidad_tipo VARCHAR(60) NOT NULL, -- 'PAPELETA_FIRMA', 'ENCARGATURA_DOC', 'AUTORIZACION_DOC', 'BACKUP'
    entidad_id VARCHAR(120) NOT NULL,
    nombre_original VARCHAR(255) NOT NULL,
    mime_type VARCHAR(120) NOT NULL,
    size_bytes BIGINT NOT NULL,
    sha256_checksum VARCHAR(128) NOT NULL,
    oci_namespace VARCHAR(120) NOT NULL,
    oci_bucket VARCHAR(120) NOT NULL,
    object_key VARCHAR(400) UNIQUE NOT NULL,
    subido_por_usuario_id UUID REFERENCES usuarios(id) ON DELETE SET NULL,
    subido_por_nombre VARCHAR(150),
    deleted_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_archivos_entidad ON archivos_institucionales(entidad_tipo, entidad_id);

-- =============================================================================
-- 12. AUDITORÍA INMUTABLE
-- =============================================================================
CREATE TABLE IF NOT EXISTS auditoria (
    id VARCHAR(120) PRIMARY KEY,
    usuario_id VARCHAR(80) NOT NULL,
    usuario_nombre VARCHAR(180),
    rol VARCHAR(60),
    modulo VARCHAR(60) NOT NULL,
    accion VARCHAR(60) NOT NULL,
    registro_afectado_id VARCHAR(120) NOT NULL,
    detalles TEXT,
    previous_values JSONB,
    new_values JSONB,
    ip_address VARCHAR(64),
    app_origin VARCHAR(20) NOT NULL DEFAULT 'WEB',
    resultado VARCHAR(20) NOT NULL DEFAULT 'SUCCESS',
    timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_auditoria_timestamp ON auditoria(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_auditoria_modulo ON auditoria(modulo);

CREATE OR REPLACE FUNCTION fn_prevent_auditoria_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'La tabla auditoria es estrictamente inmutable (append-only). Operación % denegada.', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auditoria_immutable ON auditoria;
CREATE TRIGGER trg_auditoria_immutable
BEFORE UPDATE OR DELETE ON auditoria
FOR EACH ROW EXECUTE FUNCTION fn_prevent_auditoria_mutation();

-- =============================================================================
-- 13. NOTIFICACIÓN NATIVA EN TIEMPO REAL POSTGRESQL (REEMPLAZA SUPABASE REALTIME)
-- =============================================================================
CREATE OR REPLACE FUNCTION fn_notify_drac_change()
RETURNS TRIGGER AS $$
DECLARE
    v_record_id TEXT;
BEGIN
    v_record_id := COALESCE(
        CASE WHEN TG_OP = 'DELETE' THEN OLD.id::TEXT ELSE NEW.id::TEXT END,
        ''
    );
    PERFORM pg_notify(
        'drac_changes',
        json_build_object(
            'table', TG_TABLE_NAME,
            'operation', TG_OP,
            'id', v_record_id,
            'timestamp', CURRENT_TIMESTAMP
        )::TEXT
    );
    RETURN COALESCE(NEW, OLD);
EXCEPTION WHEN others THEN
    RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_notify_marcacion_raw()
RETURNS TRIGGER AS $$
DECLARE
    v_tipo TEXT;
BEGIN
    IF TG_OP = 'UPDATE' AND (
        OLD.estado_validez IS DISTINCT FROM NEW.estado_validez OR
        OLD.vinculo_estado IS DISTINCT FROM NEW.vinculo_estado OR
        OLD.employee_id IS DISTINCT FROM NEW.employee_id OR
        OLD.ventana_asignada IS DISTINCT FROM NEW.ventana_asignada
    ) THEN
        v_tipo := 'MARCACION_RECALCULADA';
    ELSIF TG_OP = 'INSERT' THEN
        v_tipo := 'MARCACION_NUEVA';
    ELSE
        RETURN NEW;
    END IF;

    PERFORM pg_notify(
        'drac_changes',
        json_build_object(
            'tipo', v_tipo,
            'table', 'marcaciones_raw',
            'operation', TG_OP,
            'id', NEW.id,
            'seq_id', NEW.seq_id,
            'device_sn', NEW.device_sn,
            'employee_code', NEW.employee_code,
            'estado_validez', NEW.estado_validez,
            'motivo_descarte', NEW.motivo_descarte,
            'ventana_asignada', NEW.ventana_asignada,
            'vinculo_estado', NEW.vinculo_estado,
            'timestamp', NEW.timestamp
        )::TEXT
    );
    RETURN NEW;
EXCEPTION WHEN others THEN
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_notify_marcaciones_raw_insert ON marcaciones_raw;
DROP TRIGGER IF EXISTS trg_notify_marcaciones_raw_events ON marcaciones_raw;
CREATE TRIGGER trg_notify_marcaciones_raw_events
AFTER INSERT OR UPDATE ON marcaciones_raw
FOR EACH ROW EXECUTE FUNCTION fn_notify_marcacion_raw();

DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'trabajadores',
        'papeletas',
        'vacaciones',
        'encargaturas',
        'dispositivos_zkteco',
        'usuarios_reloj',
        'vinculaciones_usuario_reloj',
        'asistencias',
        'closed_periods'
    ]
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_notify_%I ON %I;', tbl, tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_notify_%I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fn_notify_drac_change();',
            tbl, tbl
        );
    END LOOP;
END $$;

-- =============================================================================
-- 14. REGISTRO DE MIGRACIÓN BASE OCI WINDOWS SERVER
-- =============================================================================
INSERT INTO schema_migrations (id, version, description, app_version, status)
VALUES
    ('001_baseline_schema_v1', '2026.01.01', 'Esquema institucional base DRAC - ZKTeco.', '1.0.0', 'APPLIED'),
    ('002_realtime_collectors_and_marcaciones', '2026.11.27.002', 'Agrega verify_type/received_at/collector_id en marcaciones_raw, tabla colectores_biometricos, refresh_token_hash y trigger AFTER INSERT pg_notify.', '1.0.0', 'APPLIED'),
    ('003_marcaciones_core_v25a', '2026.11.30.003', 'Agrega seq_id en marcaciones_raw, reglas_asistencia, vigencia temporal btree_gist en vinculaciones_usuario_reloj, hardening ADMS y lease de colector.', '1.0.0', 'APPLIED')
ON CONFLICT (id) DO NOTHING;
