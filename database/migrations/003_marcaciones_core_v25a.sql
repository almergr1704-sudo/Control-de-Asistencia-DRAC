-- =============================================================================
-- MIGRACION SQL IDEMPOTENTE 003 (FASE 2.5 - PARTE A)
-- DRAC CAJAMARCA: NUCLEO DE MARCACIONES, CURSORES SEQ_ID, REGLAS DE VALIDEZ,
-- VINCULACIONES CON VIGENCIA TEMPORAL (btree_gist), HARDENING ADMS Y LEASES
-- Compatible con PostgreSQL 16 / 17 en Windows Server
-- =============================================================================

BEGIN;

-- 0. Extension requerida para exclusion temporal sin solapes (tstzrange + =)
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- 1. Ampliar marcaciones_raw con cursor incremental seq_id y trazabilidad de validez/vinculo
ALTER TABLE IF EXISTS marcaciones_raw
    ADD COLUMN IF NOT EXISTS seq_id BIGINT,
    ADD COLUMN IF NOT EXISTS estado_validez VARCHAR(30) NOT NULL DEFAULT 'PENDIENTE',
    ADD COLUMN IF NOT EXISTS motivo_descarte VARCHAR(80),
    ADD COLUMN IF NOT EXISTS ventana_asignada VARCHAR(30),
    ADD COLUMN IF NOT EXISTS recalculada_en TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS vinculo_estado VARCHAR(30) NOT NULL DEFAULT 'VINCULADO';

CREATE SEQUENCE IF NOT EXISTS marcaciones_raw_seq_id_seq AS BIGINT;
ALTER TABLE marcaciones_raw ALTER COLUMN seq_id SET DEFAULT nextval('marcaciones_raw_seq_id_seq');
ALTER SEQUENCE marcaciones_raw_seq_id_seq OWNED BY marcaciones_raw.seq_id;

-- Backfill ordenado por received_at / timestamp para filas previas sin seq_id
WITH ordered_rows AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY received_at ASC, timestamp ASC, id ASC) AS rn
    FROM marcaciones_raw
    WHERE seq_id IS NULL
)
UPDATE marcaciones_raw m
SET seq_id = o.rn + COALESCE((SELECT MAX(seq_id) FROM marcaciones_raw WHERE seq_id IS NOT NULL), 0)
FROM ordered_rows o
WHERE m.id = o.id;

SELECT setval(
    'marcaciones_raw_seq_id_seq',
    GREATEST(1, COALESCE((SELECT MAX(seq_id) FROM marcaciones_raw), 1)),
    COALESCE((SELECT COUNT(*) > 0 FROM marcaciones_raw), FALSE)
);

ALTER TABLE marcaciones_raw ALTER COLUMN seq_id SET NOT NULL;

UPDATE marcaciones_raw
SET vinculo_estado = CASE WHEN employee_id IS NULL THEN 'SIN_VINCULAR' ELSE 'VINCULADO' END
WHERE vinculo_estado IS NULL OR (employee_id IS NULL AND vinculo_estado = 'VINCULADO');

UPDATE marcaciones_raw
SET estado_validez = CASE
    WHEN employee_id IS NULL THEN 'PENDIENTE'
    WHEN validation_status = 'PENDIENTE_IDENTIFICACION' THEN 'PENDIENTE'
    ELSE 'VALIDA'
END
WHERE estado_validez = 'PENDIENTE';

CREATE UNIQUE INDEX IF NOT EXISTS idx_marcaciones_raw_seq_id ON marcaciones_raw(seq_id);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_estado_validez ON marcaciones_raw(estado_validez, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_marcaciones_raw_sin_vincular ON marcaciones_raw(vinculo_estado, device_sn, employee_code)
    WHERE vinculo_estado = 'SIN_VINCULAR';

-- 2. Catalogo configurable de reglas de asistencia (anti-rebote, salida, tolerancia, redondeo)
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

-- 3. Vigencia temporal en vinculaciones_usuario_reloj (sin sobrescribir historial)
ALTER TABLE IF EXISTS vinculaciones_usuario_reloj
    DROP CONSTRAINT IF EXISTS uq_vinculacion_device_user,
    DROP CONSTRAINT IF EXISTS uq_vinculacion_sn_pin;

ALTER TABLE IF EXISTS vinculaciones_usuario_reloj
    ADD COLUMN IF NOT EXISTS vigente_desde TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN IF NOT EXISTS vigente_hasta TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS migrado_desde_sn VARCHAR(80),
    ADD COLUMN IF NOT EXISTS migrado_en TIMESTAMP WITH TIME ZONE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_vinculacion_vigencia_orden'
          AND conrelid = 'vinculaciones_usuario_reloj'::regclass
    ) THEN
        ALTER TABLE vinculaciones_usuario_reloj
            ADD CONSTRAINT chk_vinculacion_vigencia_orden
            CHECK (vigente_hasta IS NULL OR vigente_hasta > vigente_desde);
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'excl_vinculacion_sn_pin_rango'
          AND conrelid = 'vinculaciones_usuario_reloj'::regclass
    ) THEN
        ALTER TABLE vinculaciones_usuario_reloj
            ADD CONSTRAINT excl_vinculacion_sn_pin_rango
            EXCLUDE USING gist (
                UPPER(device_sn) WITH =,
                pin WITH =,
                tstzrange(vigente_desde, COALESCE(vigente_hasta, 'infinity'::timestamptz), '[)') WITH &&
            )
            WHERE (trabajador_id IS NOT NULL);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_vinculacion_temporal_lookup
    ON vinculaciones_usuario_reloj(UPPER(device_sn), pin, vigente_desde DESC, vigente_hasta);

-- 4. Hardening ADMS y Lease exclusivo por colector en dispositivos_zkteco
ALTER TABLE IF EXISTS dispositivos_zkteco
    ADD COLUMN IF NOT EXISTS habilitado BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS adms_habilitado BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS ips_permitidas TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN IF NOT EXISTS modo_captura VARCHAR(30) NOT NULL DEFAULT 'TCP_POLLING',
    ADD COLUMN IF NOT EXISTS colector_asignado_id VARCHAR(80),
    ADD COLUMN IF NOT EXISTS colector_lease_expira_en TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS colector_lease_renovado_en TIMESTAMP WITH TIME ZONE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_dispositivos_modo_captura'
          AND conrelid = 'dispositivos_zkteco'::regclass
    ) THEN
        ALTER TABLE dispositivos_zkteco
            ADD CONSTRAINT chk_dispositivos_modo_captura
            CHECK (modo_captura IN ('TCP_POLLING', 'ADMS_PUSH', 'HIBRIDO', 'BIOTIME'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_dispositivos_lease ON dispositivos_zkteco(colector_asignado_id, colector_lease_expira_en);

-- 5. Bitacora persistente de eventos ADMS rechazados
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

-- 6. Actualizar trigger pg_notify para incluir seq_id y eventos de recalculo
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

-- 7. Registrar migracion aplicada
INSERT INTO schema_migrations (id, version, description, status)
VALUES (
    '003_marcaciones_core_v25a',
    '2026.11.30.003',
    'Agrega seq_id en marcaciones_raw, reglas_asistencia, vigencia temporal btree_gist en vinculaciones_usuario_reloj, hardening ADMS y lease de colector',
    'APPLIED'
)
ON CONFLICT (id) DO NOTHING;

COMMIT;
