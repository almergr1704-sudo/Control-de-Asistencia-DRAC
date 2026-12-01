/**
 * HRMS / WFM System - Core Types
 * Dirección Regional de Agricultura Cajamarca (DRAC)
 */

export type RoleType =
  | 'SUPER_ADMIN'
  | 'ADMINISTRADOR_SISTEMA'
  | 'JEFE_RRHH'
  | 'RRHH'
  | 'DIRECTOR_DEPENDENCIA'
  | 'JEFE_AREA'
  | 'CONTROL_ASISTENCIA'
  | 'VIGILANCIA'
  | 'TRABAJADOR';

export type DependenciaType = 'SEDE_CENTRAL' | 'AGENCIA_AGRARIA';

export type OrganoType =
  | 'DIRECCION'
  | 'ORGANO_APOYO'
  | 'JEFATURA_AGENCIA'
  | 'OFICINA_AGRARIA';

export type RegimenLaboral =
  | 'D. LEG. 276'
  | 'D. LEG. 728'
  | 'D. LEG. 1057 - CAS'
  | 'PRACTICANTE'
  | 'D.L. 276'
  | 'D.L. 728'
  | 'CAS D.L. 1057'
  | 'LEY 30057 - SERVICIO CIVIL'
  | 'LOCACION_SERVICIOS'
  | 'OTRO';

export type CondicionLaboral = 'NOMBRADO' | 'CONTRATADO' | 'DESIGNADO' | 'PRACTICANTE' | 'INDETERMINADO';

export interface Dependencia {
  id: string;
  code: string; // Ej: SEDE-01, AA-CAJ, AA-JAEN, AA-CHOTA
  name: string; // Ej: Sede Central DRAC, Agencia Agraria Jaén
  type: DependenciaType;
  ubigeo?: string;
  address?: string;
  active: boolean;
  created_at: string;
}

export interface DireccionOrgano {
  id: string;
  code: string; // Ej: DIR-ADM, DIR-AGR, JEF-JAEN
  name: string; // Ej: Dirección de Administración, Dirección de Competitividad Agraria
  type: OrganoType;
  dependencia_id: string;
  dependencia_name: string;
  director_id?: string | null;
  director_name?: string;
  active: boolean;
  created_at: string;
}

export interface Area {
  id: string;
  code: string;
  name: string;
  tipo?: 'AREA' | 'OFICINA' | 'UNIDAD_FUNCIONAL' | 'SUB_AREA';
  description?: string;
  dependencia_id?: string;
  dependencia_name?: string;
  direccion_organo_id: string; // ID de la Dirección / Órgano de Apoyo / Oficina Agraria (Obligatorio)
  direccion_organo_name: string; // Nombre de la Dirección / Órgano de Apoyo / Oficina Agraria
  unidad_superior_id?: string; // Alias para vinculación relacional
  parent_area_id?: string | null;
  parent_area_name?: string;
  responsible_employee_id?: string | null;
  responsible_employee_name?: string;
  active: boolean;
  created_at: string;
}

export interface Cargo {
  id: string;
  code: string;
  name: string; // Ej: Director Regional, Especialista Agrario, Técnico Administrativo, Vigilante
  nivel?: string;
  active: boolean;
}

export interface ResponsableDesignation {
  id: string;
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  title: 'DIRECTOR' | 'JEFE' | 'RESPONSABLE' | 'ENCARGADO';
  unit_type: 'DEPENDENCIA' | 'DIRECCION_ORGANO' | 'AREA_OFICINA';
  unit_id: string;
  unit_name: string;
  start_date: string;
  end_date?: string | null;
  active: boolean;
}

export interface EmployeeAssignmentHistory {
  id: string;
  employee_id: string;
  employee_dni: string;
  start_date: string;
  end_date?: string | null; // null if current
  dependencia_id: string;
  dependencia_name: string;
  direccion_organo_id?: string;
  direccion_organo_name?: string;
  area_id: string;
  area_name: string;
  subarea_id?: string;
  subarea_name?: string;
  position: string;
  cargo_id?: string;
  supervisor_id?: string | null;
  supervisor_name?: string;
  reason?: string;
  change_reason?: string;
  created_at: string;
}

export interface RoleHistoryEntry {
  id: string;
  previous_role: RoleType;
  new_role: RoleType;
  previous_status?: 'ACTIVE' | 'INACTIVE';
  new_status?: 'ACTIVE' | 'INACTIVE';
  changed_at: string;
  changed_by: string;
  reason?: string;
}

export type EncargaturaMotivo =
  | 'VACACIONES'
  | 'PERMISO'
  | 'COMISION_SERVICIOS'
  | 'LICENCIA'
  | 'TRABAJO_FUERA_SEDE'
  | 'OTRO';

export type EncargaturaDocumentType =
  | 'MEMORANDO'
  | 'RESOLUCION_DIRECTORAL'
  | 'OFICIO'
  | 'DECRETO'
  | 'OTRO';

export type EncargaturaStatus = 'PENDIENTE' | 'VIGENTE' | 'FINALIZADA' | 'ANULADA';

export interface Encargatura {
  id: string;
  // Trabajador Titular (quien se ausenta)
  titular_employee_id: string;
  titular_dni: string;
  titular_name: string;
  titular_cargo: string;
  titular_area_name: string;
  titular_direccion_organo_name?: string;

  // Trabajador Encargado (quien asume temporalmente la jefatura)
  encargado_employee_id: string;
  encargado_dni: string;
  encargado_name: string;
  encargado_cargo: string;
  encargado_area_procedencia_id: string;
  encargado_area_procedencia_name: string;
  encargado_dependencia_procedencia_name?: string;

  // Unidad Orgánica Encargada (Ámbito de Jefatura Delegada)
  dependencia_id: string;
  dependencia_name: string;
  direccion_organo_id?: string;
  direccion_organo_name?: string;
  direccion_organo_type?: OrganoType;
  area_id?: string;
  area_name?: string;
  cargo_encargado: string; // Ej: "Director de Administración (e)", "Jefe de Oficina Agraria Celendín (e)"

  // Sustento y Vigencia Administrativa
  motivo: EncargaturaMotivo;
  motivo_detalle?: string;
  start_date: string; // YYYY-MM-DD
  end_date: string; // YYYY-MM-DD
  document_type: EncargaturaDocumentType;
  document_number: string; // Ej: "Memorando N.º 025-2026-DRAC"
  document_date: string; // YYYY-MM-DD
  document_file_name?: string;
  status: EncargaturaStatus;

  // Trazabilidad y Auditoría
  papeletas_approved_count?: number;
  created_at: string;
  created_by?: string;
  observaciones?: string;
}

export interface Employee {
  id: string;
  codigo_trabajador: string; // Ej: DRAC-2026-001 - NON-EDITABLE after creation
  dni: string; // NON-EDITABLE after creation
  first_name: string;
  last_name: string;
  apellido_paterno?: string;
  apellido_materno?: string;
  email: string; // EDITABLE
  phone: string; // EDITABLE
  address?: string; // EDITABLE
  
  // DRAC Current Structure
  dependencia_id: string;
  dependencia_name: string;
  direccion_organo_id?: string;
  direccion_organo_name?: string;
  area_id: string;
  area_name: string;
  subarea_id?: string;
  subarea_name?: string;
  
  supervisor_id?: string | null; // Auto-calculated or override
  supervisor_name?: string;
  hr_contact_id?: string | null;
  hr_contact_name?: string;
  
  // Perfil y Cuenta de Acceso al Sistema
  has_system_access?: boolean; // ¿Tendrá acceso al sistema? Sí / No
  username?: string; // Nombre de usuario para iniciar sesión (autogenerado con regla institucional)
  account_status?: 'ACTIVE' | 'INACTIVE'; // Estado de la cuenta
  auth_method?: 'PASSWORD' | 'BIOMETRIC' | 'INSTITUTIONAL'; // Método de acceso
  role: RoleType; // Perfil primario/activo en sesión
  assigned_roles?: RoleType[]; // Conjunto de perfiles acumulativos (siempre incluye TRABAJADOR)
  role_history?: RoleHistoryEntry[]; // Historial de cambios de perfil para trazabilidad

  // Seguridad & Credenciales de Acceso
  password_hash?: string; // Hash criptográfico de la contraseña (NUNCA texto plano)
  password_salt?: string; // Salt criptográfico aleatorio
  password_change_required?: boolean; // true = Obliga cambio en primer ingreso (PENDIENTE)
  primer_ingreso?: 'PENDIENTE' | 'COMPLETADO'; // Estado visible de primer ingreso
  last_password_change?: string; // Fecha de último cambio de contraseña
  
  // Cargo y Datos Laborales
  position: string; // Nombre del Cargo institucional
  cargo_id?: string; // ID del catálogo de cargos
  regimen_laboral: RegimenLaboral;
  condicion_laboral: CondicionLaboral;
  is_jefe_director?: boolean; // Es titular de Dirección, Órgano Apoyo, Jefatura Agencia u Oficina Agraria
  unidad_dirigida_id?: string; // ID de la unidad que dirige formalmente como titular
  unidad_dirigida_name?: string; // Nombre de la unidad que dirige
  unidad_dirigida_type?: OrganoType; // Tipo orgánico (DIRECCION, ORGANO_APOYO, JEFATURA_AGENCIA, OFICINA_AGRARIA)
  
  // Compatibilidad de alias
  cargo_name?: string;
  dependencia_tipo?: string;
  nombres?: string;
  apellidos?: string;
  cargo?: string;
  condicion?: string;
  estado?: string;
  
  hire_date?: string; // Original hire date
  active: boolean; // DESACTIVABLE
  schedule_id?: string;
  schedule_name?: string;
  zkteco_pin?: string; // PIN for ZKTeco terminal
  
  // ZKTeco Biometric Synchronization
  biometric_user_id?: string; // Unique User ID in device (e.g. "000123" or numeric string)
  biometric_sync_status?: 'SINCRONIZADO' | 'PENDIENTE' | 'ERROR' | 'NO_REGISTRADO' | 'DESACTIVADO';
  biometric_last_sync?: string; // Date of last sync e.g. "2026-08-20 09:35:10"
  biometric_sync_device_id?: string; // Main synced device ID
  biometric_sync_device_name?: string; // Main synced device Name
  biometric_sync_error?: string; // Error detail if sync failed
  assigned_device_ids?: string[]; // IDs of biometric terminals assigned to employee
  device_sync_records?: Record<string, {
    user_id: string;
    status: 'SINCRONIZADO' | 'PENDIENTE' | 'ERROR' | 'DESACTIVADO';
    last_sync: string;
    error_message?: string;
    privilege?: number;
  }>;
}

export interface Turno {
  id: string;
  code: string;
  name: string;
  description?: string;
  // 1. HORARIO DEL TURNO (Jornada Estándar)
  start_time: string; // Hora inicio estándar de la jornada (TIME)
  end_time: string; // Hora fin estándar de la jornada (TIME) - Evaluación estricta

  // 2. VENTANA DE MARCACIÓN (Permitida en Biométrico)
  window_entry_start?: string; // Hora inicio marcación de entrada (TIME)
  window_exit_limit?: string; // Hora límite marcación de salida (TIME)

  tolerance_minutes: number; // Tolerancia de entrada (mins)
  tolerance_exit_minutes?: number; // Tolerancia de salida (mins)
  is_overnight: boolean;
  active?: boolean;
  is_historical?: boolean;
  created_at: string;
}

export interface Horario {
  id: string;
  code: string;
  name: string; // Ej: "Jornada Partida Institucional DRAC"
  turn_count: 1 | 2; // 1 o 2 turnos por día
  turno1_id: string;
  turno1_name?: string;
  turno2_id?: string | null;
  turno2_name?: string;
  working_days: string[]; // ["MON", "TUE", "WED", "THU", "FRI"]
  active: boolean;
  effective_start_date?: string; // Vigencia inicio (YYYY-MM-DD)
  effective_end_date?: string | null; // Vigencia fin (YYYY-MM-DD o null si vigente)
  version?: number;
  total_hours?: number;
  total_duration_text?: string;
}

export type TipoAsignacionHorario = 'PERMANENTE' | 'TEMPORAL' | 'ROTATIVO' | 'EXCEPCIONAL';

export interface AsignacionHorario {
  id: string;
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  employee_cargo?: string;
  dependencia_name?: string;
  area_name?: string;
  horario_id: string;
  horario_name: string;
  horario_code?: string;
  fecha_inicio: string; // YYYY-MM-DD
  fecha_fin?: string | null; // YYYY-MM-DD (null si indefinido / permanente)
  tipo_asignacion: TipoAsignacionHorario;
  motivo?: string; // Justificación institucional (ej: "Campaña Agraria", "Horario regular", "Reemplazo")
  documento_sustento?: string; // Ej: "Memorando N° 102-2026-DRAC"
  activo: boolean;
  created_at: string;
  updated_at?: string;
}

export interface MarcacionCorrection {
  id: string;
  raw_marcacion_id?: string;
  employee_dni: string;
  employee_name?: string;
  original_timestamp?: string;
  corrected_timestamp: string;
  incident_type: 'OLVIDO_MARCACION' | 'FALLO_BIOMETRICO' | 'SALIDA_OFICIAL_JUSTIFICADA' | 'OTRO';
  reason: string;
  authorized_by_id: string;
  authorized_by_name: string;
  created_at: string;
}

export interface AsistenciaCorrectionLog {
  id: string;
  asistencia_id: string;
  employee_dni: string;
  fecha_asistencia: string;
  field_changed: string;
  original_value: string;
  new_value: string;
  reason: string;
  authorized_by_name: string;
  timestamp: string;
}

export type DeviceStatus = 'ONLINE' | 'OFFLINE' | 'CONFIGURED' | 'ERROR' | 'INACTIVE';

export interface DeviceStageDetail {
  stage: number;
  name: string;
  status: 'PENDING' | 'PASSED' | 'WARNING' | 'FAILED' | 'SKIPPED';
  message: string;
  latencyMs?: number;
}

export interface DeviceTestRecord {
  date: string;
  result: 'SUCCESS' | 'FAILED';
  status?: 'ONLINE' | 'OFFLINE' | 'ONLINE_ATT_ERROR' | 'BUSY' | 'ERROR';
  message: string;
  cause?: string;
  user: string;
  latency_ms?: number;
  ip: string;
  port: number;
  model?: string;
  serial_number?: string;
  user_count?: number;
  clock_punches_count?: number | string;
  new_punches_count?: number;
  saved_punches_count?: number;
  error_count?: number;
  formatted_output?: string;
  step_details?: {
    tcp_ok?: boolean;
    auth_ok?: boolean;
    device_info_ok?: boolean;
    users_ok?: boolean;
    punches_ok?: boolean;
    saved_ok?: boolean;
    api_verified_ok?: boolean;
    [key: string]: any;
  } | DeviceStageDetail[];
}

export interface DeviceCapabilities {
  tcp_zk: boolean;
  adms_push: boolean;
  fingerprint: boolean;
  face: boolean;
  palm: boolean;
  card: boolean;
  pin: boolean;
  user_management: boolean;
  punch_query: boolean;
  realtime_push: boolean;
}

export interface DevicePushConfig {
  push_enabled: boolean;
  server_address: string; // Dirección IP o Dominio del Servidor Express DRAC
  server_port: number; // Puerto HTTP/HTTPS (ej. 3000)
  protocol: 'HTTP' | 'HTTPS';
  endpoint: string; // Ej. "/api/zkteco/push" o "/iclock/cdata"
  push_interval_sec?: number;
  status: 'PUSH_ONLINE' | 'PUSH_OFFLINE' | 'WAITING_PUNCHES' | 'ERROR';
  last_connection?: string | null;
  last_punch_received?: string | null;
  last_heartbeat?: string | null;
}

export interface PushReceptionLog {
  id: string;
  dispositivo: string;
  serial: string;
  ip_origen?: string;
  employeeCode: string;
  employee_name?: string;
  employee_dni?: string;
  punch_time: string; // fecha/hora de marcación en reloj
  reception_time: string; // fecha/hora de recepción en servidor DRAC
  event_type?: string; // CHECK_IN, CHECK_OUT, VERIFY_FACE, VERIFY_FP, HEARTBEAT
  payload_original: string;
  estado: 'VALIDA' | 'PROCESADA' | 'YA_EXISTENTE_IGNORADA' | 'PENDIENTE_IDENTIFICACION' | 'IGNORADA' | 'ERROR';
  error?: string | null;
  stage_diagnostics?: {
    clock_network: boolean;
    tcp_socket: boolean;
    adms_config: boolean;
    push_endpoint: boolean;
    auth: boolean;
    payload_received: boolean;
    storage_saved: boolean;
    processed_attendance: boolean;
    api_available: boolean;
    frontend_rendered: boolean;
  };
}

export interface PushDashboardSummary {
  push_online: boolean;
  status_message: string;
  tcp_status: 'OK' | 'ERROR' | 'UNAVAILABLE_CLOUD';
  tcp_message?: string;
  adms_status: 'OK' | 'WAITING_PUNCHES' | 'ERROR';
  adms_message?: string;
  last_connection: string | null;
  last_punch: string | null;
  punches_today: number;
  punches_new: number;
  punches_processed: number;
  error_count: number;
  server_address: string;
  server_domain?: string;
  server_port: number;
  protocol: 'HTTP' | 'HTTPS';
  endpoint?: string;
  listener_endpoints: string[];
  total_raw_punches?: number;
  registered_devices_count?: number;
  online_devices_count?: number;
  devices?: any[];
  server_time?: string;
}

export interface DispositivoZkTeco {
  id: string;
  serial_number: string;
  name: string;
  brand?: string; // Default ZKTeco
  model?: string; // e.g. G3-id, SilkBio-101TC, uFace 800, K40, MB20, iClock 880, SpeedFace-V5L
  ip_address: string;
  port: number;
  comm_key?: number | string; // Clave de comunicación ZKTeco (por defecto 0)
  protocol: 'PUSH_ADMS' | 'UDP' | 'TCP';
  dependencia_tipo: DependenciaType; // SEDE_CENTRAL o AGENCIA_AGRARIA
  dependencia_id: string;
  dependencia_name: string;
  area_id?: string;
  area_name?: string;
  location_detail: string;
  last_activity: string;
  status: DeviceStatus;
  firmware_version?: string;
  last_test?: DeviceTestRecord;
  capabilities?: DeviceCapabilities;
  enrolled_user_count?: number;
  enrolled_fingerprint_count?: number;
  enrolled_face_count?: number;
  log_count?: number;
  adms_url?: string;
  push_config?: DevicePushConfig;
  biotime_config?: BioTimeConfig;
  assigned_agent_id?: string;
  agent_status?: 'ONLINE' | 'OFFLINE' | 'SYNCING' | 'ERROR';
  tcp_status?: any;
  last_latency_ms?: number;
  device_type?: string;
  mac_address?: string;
  last_sync?: string;
  push_enabled?: boolean;
  push_server_address?: string;
  push_server_port?: number;
  push_endpoint?: string;
  push_protocol?: string;
  push_interval?: number;
  netmask?: string;
  gateway?: string;
  dns?: string;
  device_id_num?: number;
  platform?: string;
  operator_pc?: string;
  last_modified_by?: string;
  last_modified_at?: string;
  updated_at?: string;
  config_version?: number;
  habilitado?: boolean;
  adms_habilitado?: boolean;
  ips_permitidas?: string[];
  modo_captura?: 'TCP_POLLING' | 'ADMS_PUSH' | 'HIBRIDO';
  colector_asignado_id?: string | null;
  colector_lease_expira_en?: string | null;
}

export interface AdmsRejectedEvent {
  id: string;
  device_sn?: string | null;
  ip_origen?: string | null;
  endpoint?: string | null;
  motivo: string;
  detalle?: string | null;
  payload_muestra?: string | null;
  payload_bytes?: number;
  created_at: string;
}

export interface ReglasAsistenciaConfig {
  id: string;
  nombre: string;
  rebote_minutos: number;
  salida_criterio: 'PRIMERA' | 'ULTIMA';
  tolerancia_entrada_min: number;
  tolerancia_salida_min: number;
  redondeo_modo: 'NINGUNO' | 'HACIA_ARRIBA' | 'HACIA_ABAJO' | 'MAS_CERCANO';
  redondeo_minutos: number;
  ventanas_default_json?: {
    entry_before_min?: number;
    entry_after_min?: number;
    exit_before_min?: number;
    exit_after_min?: number;
  };
  activo?: boolean;
  updated_at?: string;
  updated_by?: string | null;
}

export interface BioTimeConfig {
  enabled: boolean;
  web_port: number; // e.g. 89
  db_type: string; // PostgreSQL
  db_host: string; // 127.0.0.1
  db_port: number; // 7496
  db_name: string; // biotime
  db_user: string; // postgres
  service_type?: string; // Apache
  install_path?: string; // C:\BioTime
}

export interface DracZkAgent {
  id: string;
  name: string;
  hostname: string;
  ip_lan: string;
  version: string;
  status: 'ONLINE' | 'SYNCING' | 'OFFLINE' | 'ERROR';
  assigned_device_ids: string[];
  assigned_device_sns: string[];
  last_ping: string;
  last_sync: string;
  pending_queue_count: number;
  sync_interval_seconds: number;
  auto_sync: boolean;
  auth_token: string;
  os_info?: string;
  last_error?: string | null;
  total_punches_bridged?: number;
  total_users_pushed?: number;
}

export interface AgentCommand {
  id: string;
  agent_id: string;
  device_id?: string;
  device_ip?: string;
  device_port?: number;
  command: 'TEST_CONNECTION' | 'GET_INFO' | 'DOWNLOAD_PUNCHES' | 'SYNC_USER' | 'SYNC_BATCH_USERS' | 'CLEAR_LOGS';
  params?: any;
  status: 'PENDING' | 'EXECUTING' | 'COMPLETED' | 'FAILED';
  created_at: string;
  completed_at?: string;
  result?: any;
  error?: string;
}

export type BiometricSyncStatus = 'SINCRONIZADO' | 'PENDIENTE' | 'ERROR' | 'NO_REGISTRADO' | 'DESACTIVADO';

export interface ZkDeviceUserComparison {
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  employee_cargo: string;
  biometric_user_id: string;
  system_status: 'ACTIVO' | 'INACTIVO';
  in_device: boolean;
  device_user_id?: string;
  device_name?: string;
  device_privilege?: string;
  device_enabled?: boolean;
  status_match: 'MATCH' | 'MISSING_IN_DEVICE' | 'MISMATCH' | 'DISABLED_IN_DEVICE';
  diagnosis: string;
}

export interface ZkPunchQueryRecord {
  uid: string;
  device_id: string;
  device_name: string;
  device_sn: string;
  user_id: string;
  employee_dni?: string;
  employee_name?: string;
  timestamp: string; // YYYY-MM-DD HH:mm:ss
  punch_type: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_OUT' | 'BREAK_IN' | 'AUTO';
  verify_mode: 'FINGERPRINT' | 'FACE' | 'PALM' | 'CARD' | 'PASSWORD';
  is_already_imported: boolean;
}

export interface ZkSyncBatchResult {
  total: number;
  synced_count: number;
  error_count: number;
  details: {
    employee_id: string;
    employee_dni: string;
    name: string;
    biometric_user_id: string;
    status: 'SUCCESS' | 'ERROR';
    message: string;
  }[];
}

export type PunchValidationStatus = 'VALIDA' | 'RECHAZADA_DEPENDENCIA' | 'EXCEPCION_AUTORIZADA' | 'PENDIENTE_IDENTIFICACION';
export type PunchValidityStatus = 'VALIDA' | 'DESCARTADA' | 'PENDIENTE' | 'PENDIENTE_REVISION';
export type PunchWindowType = 'ENTRADA_T1' | 'SALIDA_T1' | 'ENTRADA_T2' | 'SALIDA_T2';
export type PunchVinculoEstado = 'VINCULADO' | 'SIN_VINCULAR';

export interface MarcacionRaw {
  id: string;
  seq_id?: number;
  device_id: string;
  device_sn?: string;
  device_name: string;
  device_dependencia_tipo?: DependenciaType;
  device_dependencia_name?: string;
  employee_dni: string;
  employee_code?: string;
  employee_name?: string;
  employee_dependencia_tipo?: DependenciaType;
  employee_dependencia_name?: string;
  timestamp: string; // "2026-08-12 08:03:12" or ISO UTC
  punch_type: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_OUT' | 'BREAK_IN' | 'AUTO';
  punch_state?: number;
  verify_mode: 'FINGERPRINT' | 'FACE' | 'PALM' | 'CARD' | 'PASSWORD';
  processed: boolean;
  processed_at?: string;
  raw_payload?: string;
  validation_status?: PunchValidationStatus;
  rejection_reason?: string;
  authorization_id?: string;
  estado_validez?: PunchValidityStatus;
  motivo_descarte?: string | null;
  ventana_asignada?: PunchWindowType | null;
  recalculada_en?: string | null;
  vinculo_estado?: PunchVinculoEstado;
  
  // Compatibilidad y auditoría de sincronización + enriquecimiento oficial DRAC
  employee_id?: string | null;
  employee_codigo_drac?: string | null;
  dependencia_name?: string | null;
  direccion_organo_name?: string | null;
  area_name?: string | null;
  cargo_name?: string | null;
  clock_name_origin?: string | null;
  record_version?: number;
  original_punch_id?: string;
  fecha?: string;
  hora?: string;
  source?: string;
  synced_at?: string;
  created_at?: string;
  linked_at?: string;
  linked_by?: string;
  deviceId?: string;
  pin?: string;
}

export interface AutorizacionMarcacionTemporal {
  id: string;
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  employee_cargo?: string;
  dependencia_origen_tipo: DependenciaType;
  dependencia_origen_name: string;
  dependencia_autorizada_tipo: DependenciaType;
  dependencia_autorizada_name: string;
  device_id?: string; // ID específico o vacío para todos los marcadores de la dependencia
  device_name?: string;
  device_sn?: string;
  start_date: string; // YYYY-MM-DD
  end_date: string; // YYYY-MM-DD
  motivo: string; // Ej: "Comisión de Servicios", "Apoyo técnico en Agencia", "Capacitación en Sede Central", "Auditoría en campo"
  documento_autorizacion: string; // Ej: "Memorando N° 142-2026-GR.CAJ/DRA-RRHH"
  document_file_name?: string;
  status: 'ACTIVA' | 'VENCIDA' | 'REVOCADA';
  created_at: string;
  created_by: string;
  revoked_at?: string;
  revoked_by?: string;
  revoked_reason?: string;
}

export type PapeletaStatus =
  | 'DRAFT'
  | 'PENDING_BOSS'
  | 'PENDING_HR'
  | 'APPROVED'
  | 'IN_OUTING'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'AUTORIZADA_JEFE'
  | 'VALIDADA_RRHH'
  | 'RECHAZADA'
  | 'SALIDA_EFECTUADA'
  | 'RETORNO_REGISTRADO'
  | 'PENDIENTE_JEFE'
  | 'PENDIENTE_RRHH'
  | 'APROBADA'
  | 'EMITIDA';

export type PapeletaMotivo =
  | 'COMISION_SERVICIOS'
  | 'SALUD_MEDICA'
  | 'CAPACITACION_INSTITUCIONAL'
  | 'ASUNTOS_PARTICULARES'
  | 'PERSONAL'
  | 'DILIGENCIA_OFICIAL'
  | 'OTRO';

export type PapeletaOrigen = 'PORTAL_TRABAJADOR' | 'ADMINISTRATIVO';

export interface PapeletaAudit {
  id: string;
  papeleta_id: string;
  previous_status?: PapeletaStatus;
  new_status: PapeletaStatus;
  action_by_user_id: string;
  action_by_user_name: string;
  action_by_role: RoleType | string;
  action_type?: string;
  origin?: PapeletaOrigen | string;
  comment?: string;
  rejection_reason?: string;
  boss_approver_name?: string;
  boss_approver_dni?: string;
  boss_approver_function?: string;
  delegation_info?: PapeletaBossDelegationInfo;
  timestamp: string;
}

export interface PapeletaBossDelegationInfo {
  is_encargado: boolean;
  encargatura_id?: string;
  unidad_encargada: string;
  documento: string; // Ej: "Memorando N.º 025-2026-DRAC"
  vigencia: string; // Ej: "01/09/2026 – 15/09/2026"
  motivo?: string;
}

export interface PapeletaSalida {
  id: string;
  code: string; // Ej: PAP-2026-001
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  dependencia_name: string;
  direccion_organo_id?: string;
  direccion_organo_name?: string;
  area_name: string;
  
  supervisor_id: string;
  supervisor_name: string;
  supervisor_dni?: string;
  supervisor_function?: string;
  supervisor_delegation_info?: PapeletaBossDelegationInfo;
  
  motivo: PapeletaMotivo;
  descripcion: string;
  destino: string;
  fecha: string; // YYYY-MM-DD
  hora_estimada_salida?: string; // "10:30" (Opcional para el trabajador solicitante)
  hora_estimada_retorno?: string; // "12:00" (Opcional para el trabajador solicitante)
  hora_real_salida?: string | null; // Guarded by Vigilancia
  hora_real_retorno?: string | null; // Guarded by Vigilancia
  sin_retorno?: boolean; // Salida sin retorno (Comisión final de jornada, etc.)
  status: PapeletaStatus;
  origin?: PapeletaOrigen;
  
  // Compatibilidad de alias para reportes
  type?: string;
  reason?: string;
  start_time?: string;
  end_time?: string;
  
  digital_signature_data?: string; // Digital signature image / vector
  signed_at?: string;
  
  boss_approved_at?: string;
  boss_comment?: string;
  boss_approver_name?: string;
  boss_approver_dni?: string;
  boss_approver_profile?: string; // Ej: "Trabajador" | "Trabajador + Jefe Inmediato"
  boss_approver_function?: string; // Ej: "Jefe Titular" | "Jefe Encargado"
  boss_delegation_info?: PapeletaBossDelegationInfo;

  hr_approved_at?: string;
  hr_comment?: string;
  hr_approver_name?: string;
  hr_approver_dni?: string;
  
  security_guard_id?: string;
  security_guard_name?: string;
  rejection_reason?: string;
  created_by?: string;
  created_by_role?: string;
  audits?: PapeletaAudit[];
  created_at: string;
  updated_at: string;
}

export type VacacionTipo = 'TOTAL' | 'PARCIAL' | 'TOTAL_30' | 'FRACCIONADO';

export type VacacionStatus =
  | 'SOLICITADA'
  | 'VISTO_BUENO_JEFE'
  | 'VB_JEFE'
  | 'OBSERVADA'
  | 'RECHAZADA'
  | 'APROBADA_RRHH'
  | 'APROBADA'
  | 'PROGRAMADA'
  | 'EN_CURSO'
  | 'FINALIZADA'
  | 'CANCELADA';

export type VacacionOrigen = 'PROFILE_VACATION_REQUEST' | 'ATTENDANCE_VACATION_PROGRAMMING';

export interface VacacionAudit {
  id: string;
  vacacion_id: string;
  previous_status?: VacacionStatus;
  new_status: VacacionStatus;
  action_by_user_id: string;
  action_by_user_name: string;
  action_by_role: RoleType;
  action_type:
    | 'SOLICITAR'
    | 'VISTO_BUENO_JEFE'
    | 'OBSERVAR'
    | 'RECHAZAR'
    | 'APROBAR_RRHH'
    | 'PROGRAMAR'
    | 'CANCELAR'
    | 'EDITAR'
    | 'ACTUALIZACION_SISTEMA';
  origin: VacacionOrigen;
  comment?: string;
  rejection_reason?: string;
  timestamp: string;
  boss_approver_name?: string;
  boss_approver_dni?: string;
  boss_approver_function?: string;
  delegation_info?: {
    is_encargado: boolean;
    encargatura_id?: string;
    unidad_encargada?: string;
    documento?: string;
    vigencia?: string;
  };
}

export interface Vacacion {
  id: string;
  code?: string; // Ej: VAC-2026-001
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  dependencia_id?: string;
  dependencia_name?: string;
  direccion_organo_name?: string;
  area_id?: string;
  area_name?: string;
  position?: string;
  regimen_laboral?: RegimenLaboral;
  condicion_laboral?: CondicionLaboral;

  tipo: VacacionTipo;
  start_date: string;
  end_date: string;
  total_days: number;
  dias_solicitados?: number;
  period_year: number;

  status: VacacionStatus;
  origin: VacacionOrigen;

  // V°B° Jefe Inmediato
  supervisor_id?: string;
  supervisor_name?: string;
  boss_approved_at?: string;
  boss_approver_id?: string;
  boss_approver_dni?: string;
  boss_approver_name?: string;
  boss_approver_function?: string; // 'Jefe Titular' | 'Jefe Encargado'
  boss_delegation_info?: {
    is_encargado: boolean;
    encargatura_id?: string;
    unidad_encargada?: string;
    documento?: string;
    vigencia?: string;
  };
  boss_comment?: string;
  rejection_reason?: string;
  observation_comment?: string;

  // RRHH / Control
  approved_by_hr?: string;
  hr_approved_at?: string;
  hr_approver_id?: string;
  hr_approver_name?: string;
  hr_comment?: string;

  comments?: string;
  created_at: string;
  created_by?: string;
  created_by_role?: RoleType;
  updated_at?: string;

  audits?: VacacionAudit[];
}

export type AsistenciaEstado =
  | 'PUNCTUAL'
  | 'TOLERANCE'
  | 'LATE'
  | 'ABSENT'
  | 'VACATION'
  | 'OUTING_PERMISSION'
  | 'REST_DAY'
  | 'WORK_ON_REST_DAY';

export interface AsistenciaProcesada {
  id: string;
  employee_id: string;
  employee_dni: string;
  employee_name: string;
  employee_codigo_drac?: string | null;
  dependencia_name?: string;
  direccion_organo_name?: string;
  area_name: string;
  cargo_name?: string | null;
  record_version?: number;
  fecha: string; // YYYY-MM-DD
  horario_name: string;
  // Turn 1
  t1_scheduled_in?: string;
  t1_scheduled_out?: string;
  t1_window_entry_start?: string;
  t1_window_exit_limit?: string;
  t1_real_in?: string;
  t1_real_out?: string;
  t1_effective_hours?: number; // Horas efectivas computadas según regla del turno
  t1_tardiness_minutes: number;
  // Turn 2 (Dual Turn Shift)
  t2_scheduled_in?: string;
  t2_scheduled_out?: string;
  t2_window_entry_start?: string;
  t2_window_exit_limit?: string;
  t2_real_in?: string;
  t2_real_out?: string;
  t2_effective_hours?: number; // Horas efectivas computadas según regla del turno
  t2_tardiness_minutes: number;

  total_effective_hours?: number; // Total horas efectivas trabajadas computadas
  total_tardiness_minutes: number;
  tolerance_applied_minutes: number;
  net_tardiness_minutes: number;
  overtime_minutes: number;
  status: AsistenciaEstado;
  has_papeleta: boolean;
  papeleta_code?: string;
  is_vacation_day: boolean;
  observations?: string;
}

export interface RbacPermission {
  module: string;
  action: string;
  description: string;
  employee: boolean;
  supervisor: boolean;
  hr_admin: boolean;
  security_guard: boolean;
}

export type AppOrigin = 'WEB' | 'DESKTOP' | 'ZK_AGENT';

export interface AuditLog {
  id: string;
  timestamp: string;
  user_id: string;
  user_name: string;
  role: RoleType;
  module: string;
  action: string;
  affected_record_id: string;
  details: string;
  ip_address?: string;
  employee_dni?: string;
  employee_name?: string;
  app_origin?: AppOrigin;
  result?: 'SUCCESS' | 'ERROR' | 'WARNING';
}

export interface CollectorInfo {
  id: string;
  nombre: string;
  sede_dependencia_id?: string | null;
  token_prefix: string;
  activo: boolean;
  revoked_at?: string | null;
  last_seen_at?: string | null;
  last_ip?: string | null;
  app_version?: string | null;
  created_by?: string | null;
  created_at?: string;
}

export interface SyncStatusResponse {
  success: boolean;
  dev_mode_no_db: boolean;
  warning?: string;
  last_punch_at: string | null;
  online_devices_count: number;
  total_devices_count: number;
  devices: DispositivoZkTeco[];
  collectors_active: CollectorInfo[];
}

export interface CollectorConfigPublic {
  apiBaseUrl: string;
  pollIntervalSec: number;
  overlapMinutes: number;
  disconnectAlertMinutes: number;
  autoStartWindows: boolean;
  hasCollectorToken: boolean;
  tokenPersisted: boolean;
  safeStorageAvailable: boolean;
  updatedAt?: string | null;
}

export interface CollectorDeviceStatus {
  id: string;
  serial_number: string;
  name: string;
  ip_address: string;
  port: number;
  status: 'ONLINE' | 'OFFLINE' | 'IDLE' | 'INACTIVO';
  consecutive_failures: number;
  disconnected_since?: string | null;
  last_poll_at?: string | null;
  last_success_at?: string | null;
  last_punches_read: number;
  last_error?: string | null;
  last_timestamp_utc?: string | null;
  last_timestamp_lima?: string | null;
  device_time_lima?: string | null;
  drift_seconds?: number | null;
  drift_exceeded: boolean;
  source_used?: string | null;
}

export interface CollectorStatusSnapshot {
  running: boolean;
  tokenRevoked: boolean;
  lastError?: string | null;
  lastErrorCode?: string | null;
  recoveryMessage?: string | null;
  lastSuccessUploadAt?: string | null;
  lastHeartbeatAt?: string | null;
  config: CollectorConfigPublic;
  outbox: {
    sizeBytes: number;
    maxBytes: number;
    sizeWarning: boolean;
    sizeCritical: boolean;
    pendingCount: number;
    sentCount: number;
    quarantinedCount: number;
    quarantinedBatchesCount: number;
  };
  devices: CollectorDeviceStatus[];
}

export type DeviceUserLinkStatus =
  | 'VINCULADO'
  | 'REGISTRADO'
  | 'PENDIENTE_VINCULACION'
  | 'POSIBLE_COINCIDENCIA'
  | 'REVISAR'
  | 'INACTIVO';

export type DeviceUserSourceMethod =
  | 'TCP_NODE_ZKLIB'
  | 'TCP_RAW_ZK'
  | 'BIOTIME_HTTP_API'
  | 'BIOTIME_PG_SQL'
  | 'ADMS_PUSH'
  | 'MANUAL';

export type DeviceUserSourceScope =
  | 'DIRECT_CLOCK'
  | 'BIOTIME_DEVICE_SCOPED'
  | 'BIOTIME_GLOBAL';

export interface BiometricDeviceUser {
  id: string; // Determinístico: `${device_sn}__${pin}`
  device_id: string;
  device_sn: string;
  device_name: string;
  device_ip?: string;
  // A. DATOS ORIGINALES DEL RELOJ (Inmutables frente a la vinculación)
  pin: string;
  uid?: number | null;
  clock_name?: string | null;
  clock_employee_code?: string | null;
  card_number?: string | null;
  privilege_code?: number | null;
  privilege_label?: string | null;
  clock_status?: string | null; // Solo cuando el dispositivo/origen lo provee realmente
  has_password?: boolean | null;
  clock_updated_at?: string | null;
  source_method: DeviceUserSourceMethod;
  source_scope: DeviceUserSourceScope;
  available_fields: string[];
  raw_attributes?: Record<string, any>;
  present_on_device: boolean;
  first_seen_at: string;
  last_queried_at: string;
  last_clock_updated_at?: string | null;
  missing_since_at?: string | null;
  // B. DATOS DE VINCULACIÓN INSTITUCIONAL
  link_status: DeviceUserLinkStatus;
  link_type?: 'VINCULADO' | 'REGISTRADO' | null;
  employee_id?: string | null;
  employee_codigo_drac?: string | null;
  employee_dni?: string | null;
  employee_full_name?: string | null;
  employee_dependencia_name?: string | null;
  employee_area_name?: string | null;
  employee_cargo_name?: string | null;
  candidate_employee_id?: string | null;
  candidate_employee_name?: string | null;
  candidate_employee_dni?: string | null;
  candidate_employee_code?: string | null;
  candidate_reason?: string | null;
  conflict_reason?: string | null;
  observations?: string | null;
  linked_by?: string | null;
  linked_at?: string | null;
  unlinked_at?: string | null;
  vigente_desde?: string | null;
  vigente_hasta?: string | null;
  migrado_desde_sn?: string | null;
  migrado_en?: string | null;
  updated_at: string;
}

export type DeviceUserChangeEventType =
  | 'DISCOVERED'
  | 'CLOCK_DATA_UPDATED'
  | 'MARKED_MISSING'
  | 'REAPPEARED'
  | 'LINKED'
  | 'CREATED_AND_LINKED'
  | 'RELINKED'
  | 'UNLINKED'
  | 'PIN_ASSIGNED_TO_WORKER'
  | 'OBSERVATION_UPDATED'
  | 'RETROACTIVE_PUNCHES_APPLIED'
  | 'CLOCK_NAME_UPDATED';

export interface DeviceUserChangeLog {
  id: string;
  device_user_id: string;
  device_sn: string;
  pin: string;
  event_type: DeviceUserChangeEventType;
  previous_employee_id?: string | null;
  new_employee_id?: string | null;
  previous_values?: Record<string, any> | null;
  new_values?: Record<string, any> | null;
  observation?: string | null;
  operator_name: string;
  operator_role: string;
  created_at: string;
}

export interface DeviceUserSyncRun {
  id: string;
  device_id: string;
  device_sn: string;
  device_name: string;
  method: DeviceUserSourceMethod | 'AUTO';
  source_scope: DeviceUserSourceScope | 'MIXED';
  success: boolean;
  message: string;
  error?: string | null;
  total_fetched: number;
  new_users: number;
  new_user_ids?: string[];
  updated_users: number;
  unchanged_users: number;
  missing_users: number;
  reappeared_users: number;
  linked_count: number;
  pending_count: number;
  possible_match_count: number;
  review_count: number;
  detected_capabilities?: string[];
  executed_by: string;
  created_at: string;
}

export interface PasswordPolicy {
  min_length: number; // Mínimo de caracteres (ej: 8)
  require_uppercase: boolean; // Requiere al menos una mayúscula (A-Z)
  require_lowercase: boolean; // Requiere al menos una minúscula (a-z)
  require_number: boolean; // Requiere al menos un número (0-9)
  require_special_char: boolean; // Requiere caracter especial (!@#$%^&*...)
  prevent_previous_password: boolean; // Impide reutilizar la contraseña inicial/anterior
  force_change_first_login?: boolean; // Forzar cambio de contraseña en primer ingreso
}

export interface SecurityConfig {
  institution_name: string;
  default_tolerance: number;
  require_garita_return: boolean;
  password_policy: PasswordPolicy;
}

// =========================================================================
// BIOTIME PRO CONNECTION & DIAGNOSTICS TYPES
// =========================================================================

export type BioTimeProtocol = 'http' | 'https';
export type BioTimeAuthMethod = 'AUTO' | 'JWT' | 'DRF_TOKEN' | 'DJANGO_SESSION';
export type BioTimeConnectionStatus =
  | 'CONECTADO'
  | 'NO_CONECTADO'
  | 'PUERTO_INACCESIBLE'
  | 'ERROR_AUTENTICACION'
  | 'API_NO_DISPONIBLE'
  | 'TIMEOUT'
  | 'CONFIGURACION_INCOMPLETA';

export interface BioTimeServerConfig {
  host: string;
  httpPort: number;
  protocol: BioTimeProtocol;
  authMethod: BioTimeAuthMethod;
  authUser: string;
  authPassword?: string;
  pgPort: number;
  pgDbName: string;
  pgUser: string;
  pgPassword?: string;
  timeoutMs: number;
  updated_at?: string;
}

export interface BioTimePublicConfig {
  host: string;
  httpPort: number;
  protocol: BioTimeProtocol;
  authMethod: BioTimeAuthMethod;
  authUser: string;
  has_auth_password: boolean;
  auth_password_masked: string;
  pgPort: number;
  pgDbName: string;
  pgUser: string;
  has_pg_password: boolean;
  pg_password_masked: string;
  timeoutMs: number;
  updated_at?: string;
  storage_mode?: string;
  lastStatus?: BioTimeConnectionStatus | null;
  lastTestedAt?: string | null;
  lastMessage?: string | null;
}

export interface BioTimePortProbeResult {
  port: number;
  tcp_open: boolean;
  http_responded?: boolean;
  http_responds?: boolean;
  status_code?: number | null;
  http_status?: number | null;
  biotime_detected?: boolean;
  is_biotime?: boolean;
  latency_ms: number | null;
  server_header?: string | null;
  detail: string;
}

export interface BioTimeStageResult {
  stage: number;
  key: string;
  name: string;
  status: 'PASSED' | 'FAILED' | 'WARNING' | 'SKIPPED';
  message: string;
  latency_ms?: number;
}

export interface BioTimeTestReport {
  success: boolean;
  status: BioTimeConnectionStatus;
  host: string;
  httpPort: number;
  protocol: BioTimeProtocol;
  pgPort: number;
  authMethodUsed?: string | null;
  connectivity_status: 'OK' | 'FAILED' | 'TIMEOUT';
  auth_status: 'OK' | 'FAILED' | 'MISSING' | 'SKIPPED';
  api_status: 'OK' | 'FAILED' | 'SKIPPED';
  pg_tcp_open?: boolean;
  total_transactions?: number;
  total_terminals?: number;
  total_employees?: number;
  latency_ms: number;
  stages: BioTimeStageResult[];
  message: string;
  error_detail?: string | null;
  timestamp: string;
}

export interface BioTimeDeviceSummary {
  id: string | number;
  sn: string;
  alias: string;
  ip_address: string;
  area_name?: string | null;
  state?: number | string | null;
  last_activity?: string | null;
  user_count?: number | null;
  transaction_count?: number | null;
  fw_ver?: string | null;
}

export interface BioTimeDownloadResult {
  success: boolean;
  status?: BioTimeConnectionStatus;
  source?: string;
  endpoint?: string;
  needsWebCredentials?: boolean;
  read_count: number;
  new_count: number;
  duplicates_skipped?: number;
  duplicate_count?: number;
  unidentified_count?: number;
  pending_count?: number;
  punches_count?: number;
  total_stored?: number;
  db_saved?: boolean;
  db_error?: string | null;
  pages_fetched?: number;
  message: string;
  punches?: MarcacionRaw[];
  timestamp?: string;
}

// Aliases para esquema PostgreSQL centralizado
export type Papeleta = PapeletaSalida;
export type RawPunch = MarcacionRaw;

declare global {
  interface Window {
    electronAPI?: {
      isDesktop: boolean;
      platform: string;
      diagnoseZkDevice: (
        ip: string,
        port?: number,
        timeoutMs?: number,
        model?: string,
        serialNumber?: string,
        commKey?: number | string
      ) => Promise<{
        success: boolean;
        status: 'ONLINE' | 'OFFLINE' | 'ONLINE_ATT_ERROR' | 'BUSY' | 'ERROR';
        message: string;
        cause?: string;
        ip: string;
        port: number;
        model: string;
        serial_number: string;
        user_count: number;
        clock_punches_count: number | string;
        saved_punches_count?: number;
        new_punches_count?: number;
        error_count: number;
        formatted_output: string;
        step_details?: Array<{
          stage: number;
          name: string;
          status: 'PENDING' | 'PASSED' | 'WARNING' | 'FAILED' | 'SKIPPED';
          message: string;
          latencyMs?: number;
        }>;
        timestamp: string;
      }>;
      readZkDevicePunches: (
        ip: string,
        port?: number,
        timeoutMs?: number,
        commKey?: number | string,
        model?: string,
        serial?: string
      ) => Promise<{
        success: boolean;
        status?: string;
        status_code?: string;
        message?: string;
        serial_number?: string;
        serial?: string;
        model?: string;
        ip?: string;
        port?: number;
        latency_ms?: number;
        users_in_clock?: number;
        source?: string;
        cause?: string;
        total_clock_punches?: number;
        punches?: Array<{
          punch_id: string;
          original_punch_id?: string;
          device_sn: string;
          device_ip: string;
          employee_dni: string;
          employee_code?: string;
          timestamp: string;
          verify_mode: 'FINGERPRINT' | 'FACE' | 'PASSWORD' | 'CARD';
          punch_type: string;
          punch_state?: number;
          raw_record?: string;
        }>;
        timestamp?: string;
      }>;
      inspectBioTimeDatabase?: (config?: any) => Promise<any>;
      syncBioTimePunches?: (config?: any) => Promise<any>;
      getBioTimeConfig?: () => Promise<{ success?: boolean; config?: BioTimePublicConfig } | BioTimePublicConfig>;
      saveBioTimeConfig?: (config: Partial<BioTimeServerConfig> & { clear_auth_password?: boolean; clear_pg_password?: boolean }) => Promise<{ success: boolean; config?: BioTimePublicConfig; message?: string }>;
      detectBioTimePorts?: (params: { host: string; protocol?: BioTimeProtocol; configuredPort?: number; httpPort?: number; ports?: number[]; candidatePorts?: number[]; timeoutMs?: number }) => Promise<{ success: boolean; host: string; protocol: BioTimeProtocol; results?: BioTimePortProbeResult[]; ports?: BioTimePortProbeResult[]; recommendedPort?: number | null; recommended_port?: number | null; message: string; timestamp: string }>;
      testBioTimeConnection?: (config?: Partial<BioTimeServerConfig>) => Promise<BioTimeTestReport>;
      queryBioTimeDevices?: (config?: Partial<BioTimeServerConfig>) => Promise<{ success: boolean; status?: BioTimeConnectionStatus; devices: BioTimeDeviceSummary[]; message: string; error?: string }>;
      downloadBioTimePunches?: (params?: Partial<BioTimeServerConfig> & { startDate?: string; endDate?: string; serial?: string }) => Promise<BioTimeDownloadResult>;
      queryZkDeviceUsers?: (config: {
        deviceId?: string;
        deviceName?: string;
        ip: string;
        port?: number;
        timeoutMs?: number;
        commKey?: number | string;
        model?: string;
        serial?: string;
        mode?: 'AUTO' | 'TCP_DIRECT' | 'BIOTIME';
        biotime?: {
          host?: string;
          webPort?: number;
          dbPort?: number;
          dbName?: string;
          dbUser?: string;
          password?: string;
          webUser?: string;
          webPassword?: string;
        };
      }) => Promise<any>;
      getDeviceUsersStore?: () => Promise<{
        users: BiometricDeviceUser[];
        history: DeviceUserChangeLog[];
        syncLogs: DeviceUserSyncRun[];
      }>;
      saveDeviceUsersStore?: (payload: {
        users: BiometricDeviceUser[];
        history: DeviceUserChangeLog[];
        syncLogs: DeviceUserSyncRun[];
      }) => Promise<{ success: boolean; error?: string }>;
      setZkDeviceUserName?: (config: {
        ip: string;
        port?: number;
        timeoutMs?: number;
        commKey?: number | string;
        uid?: number;
        pin: string;
        name: string;
      }) => Promise<{ success: boolean; message: string; method?: string }>;
      getRawPunches?: () => Promise<any[]>;
      saveRawPunches?: (punches?: any[]) => Promise<{ success: boolean; count: number; error?: string }>;
      pingZkDevice: (ip: string, port?: number, timeoutMs?: number) => Promise<{
        success: boolean;
        reachable: boolean;
        ip: string;
        port: number;
        latencyMs?: number;
        message: string;
        error?: string;
        timestamp: string;
      }>;
      checkFirewallStatus: () => Promise<{
        isWindows: boolean;
        configured: boolean;
        status: 'OK' | 'REQUIERE CONFIGURACIÓN';
        statusText: string;
        isAdmin: boolean;
        rules: string[];
        missingRules: string[];
        inboundPort4370: boolean;
        outboundPort4370: boolean;
        appInbound: boolean;
        appOutbound: boolean;
        details: string;
        error?: string;
        timestamp: string;
      }>;
      repairNetworkConfig: () => Promise<{
        success: boolean;
        message: string;
        error?: string;
        creationResult?: any;
        firewallStatus?: any;
        timestamp: string;
      }>;
      runIndependentDiagnostics: (
        ip: string,
        port?: number,
        timeoutMs?: number,
        model?: string,
        serial?: string,
        commKey?: number | string
      ) => Promise<{
        success: boolean;
        status: 'Correcto' | 'Fallido' | 'Pendiente';
        ip: string;
        port: number;
        model: string;
        serial_number: string;
        tests: Array<{
          id: string;
          name: string;
          status: 'Correcto' | 'Fallido' | 'Pendiente';
          message: string;
          error?: string | null;
          latencyMs?: number;
        }>;
        timestamp: string;
      }>;
      getSystemInfo: () => Promise<{
        platform: string;
        arch: string;
        hostname: string;
        osRelease: string;
        type: string;
        appVersion: string;
        nodeVersion: string;
        electronVersion: string;
        networkAddresses: { interface: string; ip: string }[];
        localTime: string;
      }>;
      minimize: () => void;
      maximize: () => void;
      close: () => void;
      isMaximized?: () => Promise<boolean>;
      getDevices?: () => Promise<DispositivoZkTeco[]>;
      updateDevice?: (
        id: string,
        payload: any
      ) => Promise<{ success: boolean; message: string; data?: DispositivoZkTeco }>;
      createDevice?: (
        payload: any
      ) => Promise<{ success: boolean; message: string; data?: DispositivoZkTeco }>;
      onDeviceConfigChanged?: (callback: (device: DispositivoZkTeco) => void) => () => void;
      getTurnos?: () => Promise<Turno[]>;
      saveTurno?: (turno: Turno) => Promise<{ success: boolean; data?: Turno; message?: string }>;
      deleteTurno?: (id: string) => Promise<{ success: boolean; message?: string }>;
      getHorarios?: () => Promise<Horario[]>;
      saveHorario?: (horario: Horario) => Promise<{ success: boolean; data?: Horario; message?: string }>;
      deleteHorario?: (id: string) => Promise<{ success: boolean; message?: string }>;
      getAsignaciones?: () => Promise<AsignacionHorario[]>;
      saveAsignacion?: (asignacion: AsignacionHorario) => Promise<{ success: boolean; data?: AsignacionHorario; message?: string }>;
      deleteAsignacion?: (id: string) => Promise<{ success: boolean; message?: string }>;
      getCollectorConfig?: () => Promise<{ success: boolean; config?: CollectorConfigPublic; message?: string }>;
      saveCollectorConfig?: (config: Partial<CollectorConfigPublic> & { collectorToken?: string; clearToken?: boolean }) => Promise<{ success: boolean; config?: CollectorConfigPublic; warning?: string | null; message?: string }>;
      getCollectorStatus?: () => Promise<{ success: boolean; status?: CollectorStatusSnapshot; message?: string }>;
      flushCollectorOutbox?: () => Promise<{ success: boolean; result?: any; status?: CollectorStatusSnapshot; message?: string }>;
      syncDeviceClock?: (deviceIdOrSn: string) => Promise<{ success: boolean; synced_time_lima?: string; message?: string }>;
      retryCollectorQuarantine?: () => Promise<{ success: boolean; restored?: number; status?: CollectorStatusSnapshot; message?: string }>;
      onCollectorNewPunches?: (callback: (punches: MarcacionRaw[]) => void) => () => void;
      onCollectorStatus?: (callback: (status: CollectorStatusSnapshot) => void) => () => void;
    };
    __DRAC_DESKTOP_CLIENT__?: boolean;
  }
}

// Compatibilidad de alias para módulos DRAC
export type UserRole = RoleType;
export type AttendanceRecord = AsistenciaProcesada;

export interface ConsolidatedEmployeeProfile {
  personal: {
    id: string;
    dni: string;
    codigo_drac: string;
    first_name: string;
    last_name: string;
    full_name: string;
    email: string;
    phone?: string;
    active: boolean;
    hire_date?: string | null;
  };
  institucional: {
    sede_dependencia: string;
    dependencia_tipo: string;
    agencia_agraria?: string | null;
    direccion_organo: string;
    area_oficina: string;
    subarea?: string | null;
    cargo: string;
    regimen_laboral: string;
    condicion_laboral: string;
    supervisor_name?: string | null;
    horario_asignado: {
      id: string;
      code?: string;
      name: string;
      turno1?: string | null;
      turno2?: string | null;
      working_days?: string[];
      tipo_asignacion?: string;
    };
  };
  biometrico: {
    pin_principal: string;
    estado_vinculacion: string;
    fecha_vinculacion?: string | null;
    dispositivos_vinculados: Array<{
      id: string;
      device_id: string;
      device_sn: string;
      device_name: string;
      pin: string;
      clock_name_origin?: string | null;
      link_status: string;
      link_type?: string | null;
      linked_at?: string | null;
      linked_by?: string | null;
      present_on_device?: boolean;
    }>;
  };
  asistencia: {
    resumen: {
      total_marcaciones: number;
      entradas: number;
      salidas: number;
      dias_asistencia: number;
      tardanzas_dias: number;
      tardanzas_minutos_netos: number;
      inasistencias: number;
      horas_trabajadas: number;
      papeletas_total: number;
      vacaciones_total: number;
    };
    marcaciones_recientes: MarcacionRaw[];
    asistencia_reciente: AsistenciaProcesada[];
    papeletas: PapeletaSalida[];
    vacaciones: Vacacion[];
  };
}

export interface SystemStorageStatus {
  appVersion: string;
  previousAppVersion: string | null;
  buildDate: string;
  schemaVersion: string;
  migrationStatus: 'UP_TO_DATE' | 'MIGRATED_OK' | 'HALTED_BACKUP_ERROR' | 'HALTED_MIGRATION_ERROR';
  migrationError: string | null;
  baseDir: string;
  paths: {
    database: string;
    data: string;
    backups: string;
    sync: string;
    config: string;
    logs: string;
  };
  lastBackup: {
    id: string;
    filename: string;
    created_at: string;
    reason: string;
    checksum_sha256: string;
    size_bytes: number;
    verified: boolean;
  } | null;
  backupsCount: number;
  migrationsCount: number;
  appliedMigrations: Array<{
    id: string;
    version: string;
    description: string;
    applied_at: string;
    status: string;
  }>;
  recordCounts: Record<string, number>;
  lastStartupAt: string;
}

