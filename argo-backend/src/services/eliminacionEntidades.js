const DatosAlumno = require('../models/DatosAlumno');
const Ingreso = require('../models/Ingreso');
const Egreso = require('../models/Egreso');
const Liquidacion = require('../models/Liquidacion');
const Certificado = require('../models/Certificado');
const Matricula = require('../models/Matricula');
const ProgresoVirtualCurso = require('../models/ProgresoVirtualCurso');
const AsisClasJorCap = require('../models/AsisClasJorCap');
const InscripcionClase = require('../models/InscripcionClase');
const Vehiculo = require('../models/Vehiculo');
const { TARIFA_VIRTUAL } = require('../constants/tarifa');
const { numDocQuery, numDocQueryNativo, parseNumDoc } = require('../utils/numDoc');
const { models: cat } = require('../models/catalogos');
const { num, toDec } = require('../utils/coerceTypes');
const { esComprobanteAnulado } = require('../utils/comprobanteEstado');
const { metadatosAnulacion, sufijoAutoriza } = require('./anulacionComprobante');
const { registrarEliminacion } = require('./auditoria');
const {
  idsLiquidacionDeIngreso,
  recalcularAbonoLiquidacion,
  refrescarPagoMatricula,
} = require('./liquidacionMatricula');
const { buscarPrograma, serviciosTienenLiquidaciones } = require('./programaServicio');
const { eliminarCombo } = require('./combosPrograma');
const { eliminarNovedadPorEgreso } = require('./nominaAnticipo');
const { TIPOS } = require('./clasificacionCertificado');
const mongoose = require('mongoose');

function ok(data = {}) {
  return { ok: true, ...data };
}

function fail(status, message, code) {
  return { ok: false, status: status || 400, message, code };
}

function esCertificadoJornadaCapacitacion(cert) {
  if (!cert) return false;
  if (cert.generadoAutoJornada) return true;
  if (cert.idJornada) return true;
  if (cert.tipoFormatoCert === TIPOS.JORNADA_CAPACITACION) return true;
  return false;
}

async function buscarAlumnoId(idEntidad) {
  if (!idEntidad) return null;
  if (mongoose.Types.ObjectId.isValid(String(idEntidad))) {
    const porId = await DatosAlumno.findById(idEntidad).lean();
    if (porId) return porId;
  }
  const n = Number(idEntidad);
  if (Number.isFinite(n)) {
    return DatosAlumno.findOne({ numDoc: n }).lean();
  }
  return null;
}

function filtroNumDocHistorial(numDoc) {
  return numDocQueryNativo(numDoc) || numDocQuery(numDoc);
}

function matriculaEstaActiva(estado) {
  return /^activo?a?$/i.test(String(estado || ''));
}

function matriculaConPago(mat) {
  const p = String(mat?.pagada || '').trim().toLowerCase();
  return !!p && !/^no\s*pago$/i.test(p);
}

async function contarIngresosVigentesAlumno(numDoc, idLiquidaciones = []) {
  const vigentes = new Set();
  const q = filtroNumDocHistorial(numDoc);
  if (q) {
    const porAlumno = await Ingreso.find(q).select('_id estado anulado').lean();
    for (const i of porAlumno) {
      if (!esComprobanteAnulado(i)) vigentes.add(String(i._id));
    }
  }
  if (idLiquidaciones.length) {
    const porLiq = await Ingreso.find({
      $or: [
        { idLiquidacion: { $in: idLiquidaciones } },
        { 'detalle.idLiquidacion': { $in: idLiquidaciones } },
      ],
    })
      .select('_id estado anulado')
      .lean();
    for (const i of porLiq) {
      if (!esComprobanteAnulado(i)) vigentes.add(String(i._id));
    }
  }
  return vigentes.size;
}

/**
 * Impide borrar la ficha si quedan datos enlazados por numDoc (integridad financiera / académica).
 */
async function evaluarBloqueoEliminacionAlumno(numDocRaw) {
  const numDoc = parseNumDoc(numDocRaw);
  if (numDoc == null) return fail(400, 'Documento del alumno inválido');

  const filtro = filtroNumDocHistorial(numDoc);
  if (!filtro) return fail(400, 'Documento del alumno inválido');

  const liqs = await Liquidacion.find(filtro).select('_id abonado').lean();
  const idLiquidaciones = liqs.map((l) => l._id);

  const [
    nCert,
    mats,
    nProgresoVirtual,
    nAsisJornada,
    nInscripcionClase,
    nIngresos,
  ] = await Promise.all([
    Certificado.countDocuments({ ...filtro, estado: { $ne: 'anulado' } }),
    Matricula.find(filtro).select('estado tarifa pagada').lean(),
    ProgresoVirtualCurso.countDocuments(filtro),
    AsisClasJorCap.countDocuments({ numDocAlumno: numDoc }),
    InscripcionClase.countDocuments(filtro),
    contarIngresosVigentesAlumno(numDoc, idLiquidaciones),
  ]);

  const bloqueos = [];

  if (liqs.length > 0) {
    const conAbono = liqs.filter((l) => num(l.abonado) > 0.0001).length;
    bloqueos.push(
      conAbono
        ? `${liqs.length} liquidación(es) (${conAbono} con abonos)`
        : `${liqs.length} liquidación(es) en servicios`,
    );
  }

  if (nIngresos > 0) {
    bloqueos.push(`${nIngresos} ingreso(s) / recibo(s) en caja`);
  }

  if (nCert > 0) {
    bloqueos.push(`${nCert} certificado(s) vigente(s)`);
  }

  if (mats.length > 0) {
    const activas = mats.filter((m) => matriculaEstaActiva(m.estado));
    const virtualesActivas = activas.filter((m) => Number(m.tarifa) === TARIFA_VIRTUAL);
    const conPago = mats.filter((m) => matriculaConPago(m));
    if (virtualesActivas.length) {
      bloqueos.push(`${virtualesActivas.length} matrícula(s) de aula virtual activa(s)`);
    } else if (activas.length) {
      bloqueos.push(`${activas.length} matrícula(s) activa(s)`);
    } else if (conPago.length) {
      bloqueos.push(`${conPago.length} matrícula(s) con pagos registrados`);
    } else {
      bloqueos.push(`${mats.length} matrícula(s) en historial`);
    }
  }

  if (nProgresoVirtual > 0) {
    bloqueos.push(`progreso en ${nProgresoVirtual} curso(s) virtual(es)`);
  }

  if (nAsisJornada > 0) {
    bloqueos.push(`${nAsisJornada} asistencia(s) en jornadas de capacitación`);
  }

  if (nInscripcionClase > 0) {
    bloqueos.push(`${nInscripcionClase} inscripción(es) a clases`);
  }

  if (!bloqueos.length) return null;

  return fail(
    409,
    `No se puede eliminar el alumno: ${bloqueos.join('; ')}. ` +
      'Si borra la ficha y vuelve a registrarlo con el mismo documento, los movimientos antiguos ' +
      'seguirían ligados al número de cédula. Use corrección en el mismo expediente o anulaciones en lugar de borrar.',
    'ALUMNO_CON_MOVIMIENTOS',
  );
}

async function eliminarAlumno(idEntidad) {
  const prev = await buscarAlumnoId(idEntidad);
  if (!prev) return fail(404, 'Alumno no encontrado');

  const bloqueo = await evaluarBloqueoEliminacionAlumno(prev.numDoc);
  if (bloqueo) return bloqueo;

  await DatosAlumno.findByIdAndDelete(prev._id);
  return ok({ message: 'Alumno eliminado' });
}

async function eliminarPrograma(idEntidad) {
  const prog = await buscarPrograma(idEntidad);
  if (!prog) return fail(404, 'Programa no encontrado');
  if (await serviciosTienenLiquidaciones(prog)) {
    return fail(
      409,
      'No se puede eliminar: algún servicio del programa tiene liquidaciones o matrículas. Desactive el programa en su lugar.',
    );
  }
  const idProg = prog.idPrograma ?? prog.idProg;
  const n = Number(idProg);
  await cat.servicios.deleteMany({
    $or: [{ idProg }, { idProg: String(idProg) }, ...(Number.isFinite(n) ? [{ idProg: n }] : [])],
  });
  await cat.programas.deleteOne({ idPrograma: prog.idPrograma });
  return ok({
    message: `Programa «${prog.nombreProg}» eliminado con sus servicios vinculados.`,
  });
}

async function eliminarServicio(idEntidad) {
  const id = String(idEntidad);
  const n = Number(id);
  const serv = await cat.servicios
    .findOne({
      $or: [{ idServ: id }, ...(Number.isFinite(n) ? [{ idServ: n }] : [])],
    })
    .lean();
  if (!serv) return fail(404, 'Servicio no encontrado');
  if (serv.idProg != null && serv.idProg !== '') {
    return fail(
      409,
      'No se puede eliminar: es servicio de matrícula de un programa. Use el menú Programas.',
    );
  }
  const usado = await Liquidacion.countDocuments({ idServ: String(serv.idServ) });
  if (usado > 0) {
    return fail(409, 'No se puede eliminar: el servicio tiene liquidaciones asociadas');
  }
  await cat.servicios.deleteOne({ idServ: serv.idServ });
  return ok({ message: `Servicio «${serv.descrServicio}» eliminado` });
}

async function eliminarLiquidacion(idEntidad) {
  const it = await Liquidacion.findById(idEntidad);
  if (!it) return fail(404, 'Item no encontrado');
  if (num(it.abonado) > 0) {
    return fail(400, 'No se puede eliminar un ítem con pagos registrados');
  }

  const { esLiquidacionMatriculaVirtual } = require('./pagoVirtual');
  const esVirtual = await esLiquidacionMatriculaVirtual(it);
  if (esVirtual) {
    const { limpiarParticipacionVirtualSinAbono } = require('./aulaVirtualAccesoPlazo');
    let idProg = it.idProg ? String(it.idProg).trim() : '';
    let mat = null;
    if (it.idMat) {
      mat = await Matricula.findById(it.idMat).lean();
      if (!idProg && mat?.idProg) idProg = String(mat.idProg).trim();
    }
    if (!idProg) {
      return fail(400, 'No se puede eliminar: liquidación virtual sin programa asociado.');
    }

    const r = await limpiarParticipacionVirtualSinAbono({
      numDoc: it.numDoc,
      idPrograma: idProg,
      matricula: mat,
      enviarCorreo: false,
      omitirCorreoPlazo: true,
      motivo: 'Liquidación aula virtual eliminada desde servicios del alumno',
    });
    if (!r.ok) {
      if (r.motivo === 'con_abono') {
        return fail(
          409,
          'No se puede eliminar: hay abonos registrados en la liquidación de este curso virtual.',
        );
      }
      if (r.motivo === 'certificado_vigente') {
        return fail(
          409,
          'No se puede eliminar: el alumno tiene un certificado vigente para este curso virtual.',
        );
      }
      return fail(409, 'No se pudo eliminar la inscripción de aula virtual.');
    }
    return ok({
      message:
        'Servicio de aula virtual eliminado: liquidación, matrícula, progreso del curso y avisos del portal.',
    });
  }

  await it.deleteOne();
  return ok({ message: 'Ítem de liquidación eliminado' });
}

async function anularCertificado(req, idEntidad, supervisor) {
  const c = await Certificado.findById(idEntidad);
  if (!c) return fail(404, 'Certificado no encontrado');
  if (esCertificadoJornadaCapacitacion(c)) {
    return fail(403, 'Los certificados de jornadas de capacitación se gestionan en el módulo Jornadas.');
  }
  if (esComprobanteAnulado(c)) {
    return fail(409, 'Este certificado ya está anulado.');
  }
  const antes = c.toObject();
  const motivo =
    String(req.body?.motivo || req.body?.motivoAnulacion || req.solicitudAutorizacion?.motivo || '').trim() ||
    null;
  c.set(metadatosAnulacion(req, supervisor, { motivo }));
  c.estado = 'anulado';
  await c.save();
  registrarEliminacion(req, 'certificado', antes, {
    resumen: `Anulación certificado ${antes.codigoCert || idEntidad}${sufijoAutoriza(supervisor)}`,
  });
  return ok({ message: 'Certificado anulado', estado: 'anulado' });
}

async function anularIngreso(req, idEntidad, supervisor) {
  const ing = await Ingreso.findById(idEntidad);
  if (!ing) return fail(404, 'Ingreso no encontrado');
  if (esComprobanteAnulado(ing)) {
    return fail(409, 'Este ingreso ya está anulado.');
  }
  const antesIngreso = ing.toObject();
  const v =
    num(antesIngreso.valor) ||
    num(antesIngreso.valorAnulado) ||
    (Array.isArray(antesIngreso.detalle) && antesIngreso.detalle.length
      ? antesIngreso.detalle.reduce((a, d) => a + num(d.valor), 0)
      : 0);
  const liqIds = idsLiquidacionDeIngreso(antesIngreso);
  const motivo =
    String(req.body?.motivo || req.body?.motivoAnulacion || req.solicitudAutorizacion?.motivo || '').trim() ||
    null;
  ing.set(metadatosAnulacion(req, supervisor, { valorOriginal: v, motivo }));
  ing.valor = toDec(0);
  if (Array.isArray(ing.detalle) && ing.detalle.length) {
    ing.detalle = ing.detalle.map((d) => {
      const plano = typeof d.toObject === 'function' ? d.toObject() : d;
      return { ...plano, valor: toDec(0) };
    });
  }
  ing.tipoAbono = undefined;
  ing.userChangeRecord = req.user?.username || 'sistema';
  ing.fechaMod = new Date();
  await ing.save();

  const mats = new Set();
  for (const idLiq of liqIds) {
    const liqSnap = await Liquidacion.findById(idLiq).lean();
    if (liqSnap?.origenContratoCap) {
      await Liquidacion.deleteOne({ _id: idLiq });
      continue;
    }
    const r = await recalcularAbonoLiquidacion(idLiq);
    if (r?.idMat) mats.add(String(r.idMat));
  }
  for (const idMat of mats) {
    await refrescarPagoMatricula(idMat);
  }

  if (antesIngreso.origenContratoCap) {
    const { revertirComprobanteIngresoContratoCap } = require('./contratoCobroCap');
    await revertirComprobanteIngresoContratoCap(ing).catch(() => null);
  }

  try {
    const { revertirCertificadosPorAnulacionIngreso } = require('./certificadoPagoAuto');
    await revertirCertificadosPorAnulacionIngreso({
      idsLiquidacion: liqIds,
      req,
      supervisor,
      numDoc: ing.numDoc,
    });
  } catch (errCert) {
    console.error('[certificadoPagoAuto] revertir por anulación ingreso:', errCert?.message || errCert);
  }

  if (ing.cuadreDescuadre && ing.idSesion) {
    const CajaSesion = require('../models/CajaSesion');
    const ses = await CajaSesion.findOne({ idSesion: Number(ing.idSesion) }).lean();
    if (ses?.efectivoContado != null) {
      const nuevoContado = Math.max(0, num(ses.efectivoContado) - v);
      await CajaSesion.updateOne(
        { idSesion: Number(ing.idSesion) },
        { $set: { efectivoContado: toDec(nuevoContado) } },
      );
    }
  }

  if (ing.idSesion) {
    const { sincronizarDescuadreSesion } = require('./descuadreCaja');
    await sincronizarDescuadreSesion(ing.idSesion).catch(() => null);
  }

  registrarEliminacion(req, 'ingreso', antesIngreso, {
    resumen: `Anulación ingreso ${antesIngreso.numRecibo || idEntidad}${sufijoAutoriza(supervisor)}`,
  });
  return ok({ message: 'Ingreso anulado' });
}

async function anularEgreso(req, idEntidad, supervisor) {
  const eg = await Egreso.findById(idEntidad);
  if (!eg) return fail(404, 'Egreso no encontrado');
  if (esComprobanteAnulado(eg)) {
    return fail(409, 'Este egreso ya está anulado.');
  }
  const antes = eg.toObject();
  const motivo =
    String(req.body?.motivo || req.body?.motivoAnulacion || req.solicitudAutorizacion?.motivo || '').trim() ||
    null;
  eg.set(metadatosAnulacion(req, supervisor, { valorOriginal: num(eg.valorEgreso), motivo }));
  eg.valorEgreso = toDec(0);
  eg.userChangeRecord = req.user?.username || 'sistema';
  eg.fechaMod = new Date();
  await eg.save();

  if (antes.idSesion) {
    const { sincronizarDescuadreSesion } = require('./descuadreCaja');
    await sincronizarDescuadreSesion(antes.idSesion).catch(() => null);
  }
  if (antes.anticipoNomina) {
    await eliminarNovedadPorEgreso(antes._id);
  }

  registrarEliminacion(req, 'egreso', antes, {
    resumen: `Anulación egreso ${antes.numRecibo || idEntidad}${sufijoAutoriza(supervisor)}`,
  });
  return ok({ estado: 'ANULADO', message: 'Egreso anulado' });
}

async function eliminarComboEntidad(idEntidad) {
  try {
    const out = await eliminarCombo(idEntidad);
    return ok(out || { message: 'Combo eliminado' });
  } catch (e) {
    return fail(e.status || 400, e.message || 'No se pudo eliminar el combo');
  }
}

async function eliminarVehiculo(idEntidad) {
  const v = await Vehiculo.findById(idEntidad);
  if (!v) return fail(404, 'Vehículo no encontrado');
  await v.deleteOne();
  return ok({ message: 'Vehículo eliminado' });
}

const EJECUTORES = {
  alumnos: (req, idEntidad, supervisor) => eliminarAlumno(idEntidad),
  programas: (req, idEntidad) => eliminarPrograma(idEntidad),
  servicios: (req, idEntidad) => eliminarServicio(idEntidad),
  liquidaciones: (req, idEntidad) => eliminarLiquidacion(idEntidad),
  certificados: (req, idEntidad, supervisor) => anularCertificado(req, idEntidad, supervisor),
  ingresos: (req, idEntidad, supervisor) => anularIngreso(req, idEntidad, supervisor),
  egresos: (req, idEntidad, supervisor) => anularEgreso(req, idEntidad, supervisor),
  combos: (req, idEntidad) => eliminarComboEntidad(idEntidad),
  vehiculos: (req, idEntidad) => eliminarVehiculo(idEntidad),
};

async function ejecutarEliminacionModulo(req, modulo, idEntidad, supervisor = null) {
  const fn = EJECUTORES[modulo];
  if (!fn) {
    return fail(400, `Módulo «${modulo}» no admite eliminación autorizada`, 'MODULO_NO_SOPORTADO');
  }
  return fn(req, String(idEntidad), supervisor);
}

module.exports = {
  ejecutarEliminacionModulo,
  evaluarBloqueoEliminacionAlumno,
  eliminarAlumno,
  eliminarPrograma,
  eliminarServicio,
  eliminarLiquidacion,
  anularCertificado,
  anularIngreso,
  anularEgreso,
};
