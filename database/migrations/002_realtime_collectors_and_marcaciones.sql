-- =============================================================================
-- MIGRACION SQL IDEMPOTENTE 002
-- DRAC CAJAMARCA: COLECTORES BIOMETRICOS, MARCACIONES EN TIEMPO REAL Y SESIONES
-- Compatible con PostgreSQL 16 / 17 en Windows Server (Idempotente)
-- =============================================================================

BEGIN;

-- 1. Ampliar tabla marcaciones_raw con campos obligatorios de colector y verificacion
ALTER TABLE IF EXISTS marcaciones_raw
    ADD COLUMN IF NOT EXISTS verify_type VARCHAR(40),
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN IF NOT EXISTS collector_id VARCHAR(80);

-- Backfill seguro de verify_type desde verify_mode para filas existentes
UPDATE marcaciones_raw
SET verify_type = COALESCE(verify_type, verify_mode, 'FINGERPRINT')
WHERE verify_type IS NULL;

-- Normalizar source historico ('DIRECT_READ' -> 'TCP') sin romper datos existentes
UPDATE marcaciones_raw
SET source = CASE
    WHEN UPPER(COALESCE(source, '')) IN ('ADMS', 'PUSH', 'ICLOCK') THEN 'ADMS'
    WHEN UPPER(COALESCE(source, '')) LIKE '%BIOTIME%' THEN 'BIOTIME'
    ELSE 'TCP'
END
WHERE source IS NULL OR UPPER(source) NOT IN ('TCP', 'ADMS', 'BIOTIME');

ALTER TABLE IF EXISTS marcaciones_raw
    ALTER COLUMN source SET DEFAULT 'TCP';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_marcaciones_source' AND conrelid = 'marcaciones_raw'::regclass
    ) THEN
        ALTER TABLE marcaciones_raw
            ADD CONSTRAINT chk_marcaciones_source CHECK (source IN ('TCP', 'ADMS', 'BIOTIME'));
    END IF;
END $$;

-- Garantizar restriccion UNIQUE (device_sn, employee_code, timestamp)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_marcaciones_sn_code_ts' AND conrelid = 'marcaciones_raw'::regclass
    ) THEN
        ALTER TABLE marcaciones_raw
            ADD CONSTRAINT uq_marcaciones_sn_code_ts UNIQUE (device_sn, employee_code, timestamp);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_received_at ON marcaciones_raw(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_collector ON marcaciones_raw(collector_id);

-- 2. Tabla de Colectores Biometricos Electron (tokens guardados unicamente como hash SHA-256)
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

-- 3. Asegurar columnas de refresh token seguro en user_sessions
ALTER TABLE IF EXISTS user_sessions
    ADD COLUMN IF NOT EXISTS refresh_token_hash VARCHAR(128),
    ADD COLUMN IF NOT EXISTS refresh_expires_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_user_sessions_refresh_hash
    ON user_sessions(refresh_token_hash)
    WHERE refresh_token_hash IS NOT NULL AND revoked_at IS NULL;

-- 4. Unificar roles institucionales heredados (ADMIN_GENERAL -> SUPER_ADMIN)
UPDATE usuarios
SET primary_role = 'SUPER_ADMIN',
    roles = ARRAY['SUPER_ADMIN']::TEXT[]
WHERE primary_role = 'ADMIN_GENERAL'
   OR 'ADMIN_GENERAL' = ANY(roles);

-- 5. Trigger AFTER INSERT en marcaciones_raw para pg_notify('drac_changes', ...) con payload compacto
CREATE OR REPLACE FUNCTION fn_notify_marcacion_raw()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM pg_notify(
        'drac_changes',
        json_build_object(
            'tipo', 'MARCACION_NUEVA',
            'table', 'marcaciones_raw',
            'operation', 'INSERT',
            'id', NEW.id,
            'device_sn', NEW.device_sn,
            'employee_code', NEW.employee_code,
            'timestamp', NEW.timestamp
        )::TEXT
    );
    RETURN NEW;
EXCEPTION WHEN others THEN
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_notify_marcaciones_raw ON marcaciones_raw;
DROP TRIGGER IF EXISTS trg_notify_marcaciones_raw_insert ON marcaciones_raw;
CREATE TRIGGER trg_notify_marcaciones_raw_insert
AFTER INSERT ON marcaciones_raw
FOR EACH ROW EXECUTE FUNCTION fn_notify_marcacion_raw();

-- 6. Reafirmar inmutabilidad estricta en tabla auditoria (append-only)
CREATE OR REPLACE FUNCTION fn_prevent_auditoria_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'La tabla auditoria es estrictamente inmutable (append-only). Operacion % denegada.', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_auditoria_immutable ON auditoria;
CREATE TRIGGER trg_auditoria_immutable
BEFORE UPDATE OR DELETE ON auditoria
FOR EACH ROW EXECUTE FUNCTION fn_prevent_auditoria_mutation();

-- 7. Registrar migracion aplicada de forma idempotente
INSERT INTO schema_migrations (id, version, description, status)
VALUES (
    '002_realtime_collectors_and_marcaciones',
    '2026.11.27.002',
    'Agrega verify_type/received_at/collector_id en marcaciones_raw, tabla colectores_biometricos, refresh_token_hash y trigger AFTER INSERT pg_notify',
    'APPLIED'
)
ON CONFLICT (id) DO NOTHING;

COMMIT;
