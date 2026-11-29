const cron = require('node-cron');
const {
  procesarExpiracionesAcceso,
  procesarAvisosAccesoAlumno,
  procesarRepasoLimpiezaAccesoPlazo,
} = require('./aulaVirtualAccesoPlazo');

async function ejecutarCronAccesoPlazo() {
  try {
    const [exp, av, rep] = await Promise.all([
      procesarExpiracionesAcceso(),
      procesarAvisosAccesoAlumno(),
      procesarRepasoLimpiezaAccesoPlazo(),
    ]);
    if (exp.expirados > 0 || av.avisos > 0 || rep.limpiados > 0) {
      console.log(
        `[CRON aula-acceso-plazo] ${new Date().toISOString()} — expirados=${exp.expirados}, avisos=${av.avisos}, repaso=${rep.limpiados}`,
      );
    }
  } catch (err) {
    console.error('[CRON aula-acceso-plazo] Error:', err.message || err);
  }
}

function iniciarCronAulaVirtualAccesoPlazo() {
  ejecutarCronAccesoPlazo().catch(() => {});

  cron.schedule('30 1 * * *', () => {
    ejecutarCronAccesoPlazo().catch(() => {});
  });

  console.log('[CRON aula-acceso-plazo] Programado: todos los días a la 01:30 AM.');
}

module.exports = { iniciarCronAulaVirtualAccesoPlazo, ejecutarCronAccesoPlazo };
