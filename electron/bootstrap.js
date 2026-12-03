/**
 * Punto de entrada del proceso principal de la app de escritorio DRAC (Electron, ESM).
 *
 * Desactiva las notificaciones emergentes de Windows (por ejemplo "1 nueva(s) marcación(es)
 * en ZKTeco ...") que genera el módulo de escritorio. Las marcaciones se siguen recibiendo
 * y registrando con normalidad; solo deja de mostrarse el aviso.
 *
 * Para volver a activarlas, defina la variable DRAC_NOTIFICACIONES_ESCRITORIO=1.
 * Después carga el proceso principal original (main.cjs) sin modificarlo.
 */
import { Notification } from 'electron';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const notificacionesActivas = ['1', 'true', 'si', 'sí'].includes(
  String(process.env.DRAC_NOTIFICACIONES_ESCRITORIO || '').trim().toLowerCase()
);

if (!notificacionesActivas && Notification) {
  try {
    // Ningún aviso emergente: isSupported() responde false y show() no hace nada.
    Notification.isSupported = () => false;
    if (Notification.prototype) {
      Notification.prototype.show = function () {};
    }
  } catch (err) {
    console.error('[DRAC-DESKTOP] No se pudieron desactivar las notificaciones:', err?.message || err);
  }
}

require('./main.cjs');
