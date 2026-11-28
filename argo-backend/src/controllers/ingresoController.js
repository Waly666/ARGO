const mongoose = require('mongoose');
const Ingreso = require('../models/Ingreso');
const Liquidacion = require('../models/Liquidacion');
const DatosAlumno = require('../models/DatosAlumno');
const { models: cat } = require('../models/catalogos');
const { siguienteNumComprobanteIngreso } = require('../services/configRecibo');
const { parseNumDoc, numDocFromParams, numDocEquals, numDocQuery, numDocQueryNativo } = require('../utils/numDoc');
const { buscarNumDocsAlumno } = require('../utils/busquedaAlumnoNombre');
const { refrescarPagoMatricula, recalcularAbonoLiquidacion, idsLiquidacionDeIngreso } = require('../services/liquidacionMatricula');
const { exigirSesionAbierta } = require('../services/cajaSesion');
const {
  autorizarAnulacionComprobante,
  metadatosAnulacion,
  sufijoAutoriza,
} = require('../services/anulacionComprobante');
const { assertAlumnoPorNumDocGestor } = require('../services/alcanceGestorUsuario');
const { assertCreditoDiarioGestorMovil } = require('../services/gestorCreditoDiario');
const { assertPagoGestorSoloTransferencia } = require('../services/gestorPagoTransferencia');
const { esComprobanteAnulado } = require('../utils/comprobanteEstado');
const { validarPagoIntangibleIngreso, esFormaPagoEfectivo } = require('../utils/referenciaPago');
const upload = require('../middleware/upload');
const {
  validarTipoIngresoCaja,
  esIngresoContrato,
  esAprovisionamientoCaja,
} = require('../services/tipoIngresoCaja');
const {
  resolverTipoIngresoDesdeLiquidacion,
  resolverTipoIngresoPredominante,
  aplicarTipoPredominante,
  resolverTipoIngresoIngreso,
  formaPagoDesdeCatalogo,
} = require('../services/tipoIngresoResolver');
const { registrarCreacion, registrarEliminacion } = require('../services/auditoria');
const { esIngresoCaja } = require('../utils/ingresoClasificacion');
const { esIdTipoPagoEnLinea, esIngresoPagoEnLinea } = require('../constants/pasarela');
const { resolverServiciosAdicionalesPago } = require('../services/serviciosAdicionalesResolver');
const { crearLiquidacionesServiciosAdicionales } = require('../services/serviciosAdicionalesLiquidacion');
const { num: numProg } = require('../services/programaServicio');
const {
  esLiquidacionMatriculaVirtual,
  validarPagoTotalMatriculaVirtual,
} = require('../services/pagoVirtual');

/** Usuarios sintéticos (p. ej. soporte-maestro) no tienen ObjectId en Mongo. */
function idUsuarioObjectIdDesdeReq(req) {
  const s = String(req.user?.sub || '').trim();
  if (/^[a-fA-F0-9]{24}$/.test(s)) return new mongoose.Types.ObjectId(s);
  return null;
}

/** Resuelve contacto (correo/dirección/teléfono) desde empleado RRHH o tercero catálogo. */
async function resolverContactoPagadorCaja(body = {}) {
  const Empleado = require('../models/Empleado');
  const Tercero = require('../models/Tercero');
  const { normalizarEmpleadoLegacy, nombreCompletoEmpleado } = require('../utils/empleadoDoc');

  let idEmpleado = body.idEmpleado != null && body.idEmpleado !== '' ? Number(body.idEmpleado) : null;
  if (!Number.isFinite(idEmpleado)) idEmpleado = null;
  let idTercero = body.idTercero ? String(body.idTercero).trim() : null;
  if (idTercero && !mongoose.Types.ObjectId.isValid(idTercero)) idTercero = null;

  let recibidoDe = String(body.recibiDe || body.recibidoDe || '').trim();
  let documentoTercero = String(body.documentoTercero || '').trim();
  let tipoPersona = String(body.tipoPersona || '').trim().toLowerCase();
  let correoPagador = String(body.correoPagador || '').trim().toLowerCase() || null;
  let direccionPagador = String(body.direccionPagador || '').trim() || null;
  let telefonoPagador = String(body.telefonoPagador || '').trim() || null;

  if (idEmpleado) {
    const empRaw = await Empleado.findOne({ idEmpleado }).lean();
    if (!empRaw) {
      const err = new Error('Empleado no encontrado');
      err.status = 404;
      throw err;
    }
    const emp = normalizarEmpleadoLegacy(empRaw);
    recibidoDe = nombreCompletoEmpleado(emp) || recibidoDe;
    documentoTercero = String(emp.numeroDocumento || documentoTercero || '').trim();
    tipoPersona = 'natural';
    correoPagador = String(emp.correoCorporativo || emp.correoPersonal || '').trim().toLowerCase() || null;
    direccionPagador = String(emp.direccion || '').trim() || null;
    telefonoPagador = String(emp.celular || emp.telefono || '').trim() || null;
    idTercero = null;
  } else if (idTercero) {
    const ter = await Tercero.findById(idTercero).lean();
    if (!ter || ter.activo === false) {
      const err = new Error('Tercero no encontrado');
      err.status = 404;
      throw err;
    }
    recibidoDe = String(ter.razonSocial || ter.nombres || ter.nombreComercial || recibidoDe).trim();
    documentoTercero = String(ter.identificacion || documentoTercero).trim();
    tipoPersona = String(ter.legalOrganizationCode) === '1' ? 'juridica' : 'natural';
    correoPagador = String(ter.correo || '').trim().toLowerCase() || null;
    direccionPagador = String(ter.direccion || '').trim() || null;
    telefonoPagador = String(ter.telefono || '').trim() || null;
    idEmpleado = null;
  }

  return {
    idEmpleado,
    idTercero,
    recibidoDe,
    documentoTercero,
    tipoPersona,
    correoPagador,
    direccionPagador,
    telefonoPagador,
  };
}

function parseBodyIngreso(raw) {
  const body = { ...(raw || {}) };
  if (typeof body.items === 'string' && body.items.trim()) {
    try {
      body.items = JSON.parse(body.items);
    } catch {
      body.items = [];
    }
  }
  if (body.valor != null && body.valor !== '') body.valor = Number(body.valor);
  return body;
}

function urlSoporteDesdeReq(req) {
  if (req.file?.filename) return upload.publicUrl('ingresos', req.file.filename);
  return null;
}

function num(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'object' && v.$numberDecimal != null) return Number(v.$numberDecimal) || 0;
  return Number(v) || 0;
}
function toDec(n) {
  return mongoose.Types.Decimal128.fromString(String(Number(n) || 0));
}

function estadoLiq(valor, abonado) {
  const s = valor - abonado;
  if (s <= 0.0001) return 'pagado';
  if (abonado > 0) return 'parcial';
  return 'pendiente';
}

function calcularTipoAbono(valorPago, saldoAntes) {
  return valorPago >= saldoAntes - 0.0001 ? 'total' : 'abono';
}

function idsLiquidacionIngreso(row) {
  const ids = new Set();
  if (row?.idLiquidacion) ids.add(String(row.idLiquidacion));
  if (Array.isArray(row?.detalle)) {
    for (const d of row.detalle) {
      if (d?.idLiquidacion) ids.add(String(d.idLiquidacion));
    }
  }
  return [...ids].filter((id) => mongoose.Types.ObjectId.isValid(id));
}

function idsLiquidacionFilas(rows) {
  const ids = new Set();
  for (const r of rows || []) {
    for (const id of idsLiquidacionIngreso(r)) ids.add(id);
  }
  return [...ids];
}

function conceptoIngresoAlumno(row, enriquecido, descrMap) {
  if (enriquecido.esIngresoCaja) return enriquecido.concepto || null;
  if (Array.isArray(enriquecido.detalle) && enriquecido.detalle.length) {
    const descrs = enriquecido.detalle.map((d) => d.descripcion).filter(Boolean);
    if (descrs.length) return descrs.join(', ');
  }
  return descrMap[String(row.idLiquidacion)] || enriquecido.concepto || null;
}

async function filtroIngresosAlumno(numDoc) {
  const clauses = [];
  const porDoc = numDocQueryNativo(numDoc);
  if (porDoc?.$or) clauses.push(...porDoc.$or);
  else if (porDoc) clauses.push(porDoc);

  const liqIds = await Liquidacion.find(numDocQuery(numDoc) || { numDoc: -1 })
    .select('_id')
    .lean()
    .then((rows) => rows.map((l) => l._id).filter(Boolean));

  if (liqIds.length) {
    clauses.push({ idLiquidacion: { $in: liqIds } });
    clauses.push({ 'detalle.idLiquidacion': { $in: liqIds } });
  }

  if (!clauses.length) return { numDoc: -1 };
  return clauses.length === 1 ? clauses[0] : { $or: clauses };
}


function tipoAbonoDescr(tipo) {
  if (tipo === 'total') return 'Total';
  if (tipo === 'abono') return 'Abono';
  return null;
}

function esTipoPagoEfectivo(tipoDoc, idTipoPago) {
  const fp = formaPagoDesdeCatalogo(tipoDoc, idTipoPago);
  return fp === 'Efectivo';
}

function descrCuentaBancaria(c) {
  if (!c) return null;
  const parts = [(c.banco || '').trim(), (c.tipo || '').trim(), c.numCuenta ?? ''].filter(Boolean);
  return parts.join(' — ');
}

function nombreAlumno(a) {
  if (!a) return '';
  return [a.nombre1, a.nombre2, a.apellido1, a.apellido2].filter(Boolean).join(' ').trim();
}

async function resolverCuentaBancaria(idCuentaBancaria) {
  if (!idCuentaBancaria) return null;
  const n = Number(idCuentaBancaria);
  return cat.cuentasBancarias
    .findOne({
      $or: [
        { idCuentaBancaria },
        ...(Number.isFinite(n) ? [{ idCuentaBancaria: n }, { idCuenta: n }] : []),
        { idCuenta: idCuentaBancaria },
        { numCuenta: idCuentaBancaria },
        ...(Number.isFinite(n) ? [{ numCuenta: n }] : []),
      ],
    })
    .lean();
}

async function resolverBanco(idBanco) {
  if (!idBanco) return null;
  return cat.bancos
    .findOne({
      $or: [
        { idBanco },
        { idbanco: idBanco },
        { idbanco: Number(idBanco) },
        { codigo: idBanco },
      ],
    })
    .lean();
}

async function armarCamposPago(body, tipoDoc, idTipoPago) {
  const esEfectivo = esTipoPagoEfectivo(tipoDoc, idTipoPago);
  const idCuentaBancaria = body.idCuentaBancaria || null;
  const cuenta = esEfectivo ? null : await resolverCuentaBancaria(idCuentaBancaria);
  const banco = body.idBanco ? await resolverBanco(body.idBanco) : null;
  const numTransferencia = String(body.numTransferencia || body.numComprobante || '').trim() || null;
  const formaPago = body.formaPago || formaPagoDesdeCatalogo(tipoDoc, idTipoPago);
  const bancoEmisor =
    body.bancoEmisor ||
    banco?.descripcion ||
    banco?.nombre ||
    banco?.banco ||
    (cuenta?.banco ? String(cuenta.banco).trim() : null);

  return {
    esEfectivo,
    formaPago,
    numTransferencia,
    numComprobante: numTransferencia,
    fechaTransferencia: body.fechaTransferencia ? String(body.fechaTransferencia).trim() : null,
    bancoEmisor: esEfectivo ? null : bancoEmisor,
    idBanco: body.idBanco || null,
    idCuentaBancaria: esEfectivo ? null : idCuentaBancaria,
    cuentaRecibe: esEfectivo ? null : idCuentaBancaria || descrCuentaBancaria(cuenta),
    cuentaBancariaDescr: descrCuentaBancaria(cuenta),
  };
}

function camposTipoIngreso(tipoDoc) {
  if (!tipoDoc) return { idTipoIngreso: null, tipoIngreso: null };
  return {
    idTipoIngreso: tipoDoc.idTipoIngreso != null ? String(tipoDoc.idTipoIngreso) : null,
    tipoIngreso: tipoDoc.tipo || null,
  };
}

async function enriquecer(p) {
  const tipo = await cat.catTipoPago
    .findOne({ $or: [{ idTipoPago: p.idTipoPago }, { codigo: p.idTipoPago }] })
    .lean();
  const tipoIngDoc = await resolverTipoIngresoIngreso(p);
  const banco = p.idBanco || p.bancoEmisor ? await resolverBanco(p.idBanco || p.bancoEmisor) : null;
  const cuenta = await resolverCuentaBancaria(p.idCuentaBancaria || p.cuentaRecibe);
  const formaPago = p.formaPago || formaPagoDesdeCatalogo(tipo, p.idTipoPago);
  const recibiDe = p.recibiDe || p.recibidoDe || null;

  const detalle = Array.isArray(p.detalle)
    ? p.detalle.map((d) => ({
        idLiquidacion: d.idLiquidacion ? String(d.idLiquidacion) : null,
        descripcion: d.descripcion || '',
        valor: num(d.valor),
        tipoAbono: d.tipoAbono || null,
        tipoAbonoDescr: tipoAbonoDescr(d.tipoAbono),
      }))
    : undefined;

  return {
    ...p,
    valor: num(p.valor),
    detalle,
    tipoPagoDescr: tipo?.descripcion || tipo?.nombre || p.idTipoPago,
    formaPago,
    bancoDescr: p.bancoEmisor || banco?.descripcion || banco?.nombre || banco?.banco || null,
    bancoEmisor: p.bancoEmisor || banco?.descripcion || banco?.nombre || banco?.banco || null,
    cuentaBancariaDescr: descrCuentaBancaria(cuenta) || p.cuentaRecibe || null,
    cuentaRecibe: p.cuentaRecibe || p.idCuentaBancaria || descrCuentaBancaria(cuenta),
    numTransferencia: p.numTransferencia || p.numComprobante || null,
    urlSoporte: p.urlSoporte || null,
    tipoAbonoDescr: tipoAbonoDescr(p.tipoAbono),
    idTipoIngreso: p.idTipoIngreso || (tipoIngDoc?.idTipoIngreso != null ? String(tipoIngDoc.idTipoIngreso) : null),
    tipoIngreso: p.tipoIngreso || tipoIngDoc?.tipo || null,
    tipoIngresoDescr: p.tipoIngreso || tipoIngDoc?.tipo || null,
    recibiDe,
    recibidoDe: recibiDe,
    cuadreDescuadre: !!p.cuadreDescuadre,
    idSesion: p.idSesion ?? null,
    esIngresoCaja: esIngresoCaja(p),
    esMigracion:
      p.origenMigracion === true ||
      String(p.tipoIngreso || '').toUpperCase() === 'MIGRACION' ||
      String(p.idTipoPago || '').toUpperCase() === 'MIGRACION',
    estado: p.estado || (p.anulado ? 'ANULADO' : 'ACTIVO'),
    anulado: esComprobanteAnulado(p),
    anuladoEn: p.anuladoEn || null,
    anuladoPor: p.anuladoPor || null,
    valorAnulado: p.valorAnulado != null ? num(p.valorAnulado) : null,
    motivoAnulacion: p.motivoAnulacion || null,
  };
}

exports.crear = async (req, res, next) => {
  try {
    req.body = parseBodyIngreso(req.body);
    const body = req.body || {};
    const items = Array.isArray(body.items) ? body.items : [];
    const esCobroAlumno =
      !!body.idLiquidacion ||
      (items.length > 0 && items.some((it) => it?.idLiquidacion));
    if (esCobroAlumno) return exports.crearAlumno(req, res, next);
    if (body.idTipoIngreso) return exports.crearCaja(req, res, next);
    return res.status(400).json({
      message: 'Indique idLiquidacion o items (cobro de alumno) o idTipoIngreso (ingreso de caja)',
    });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message, code: e.code });
    next(e);
  }
};

exports.crearAlumno = async (req, res, next) => {
  try {
    const body = req.body || {};
    const { numDoc: numDocRaw, idTipoPago, observaciones, fecha } = body;
    const numDoc = parseNumDoc(numDocRaw);
    if (numDoc == null || !idTipoPago) {
      return res.status(400).json({ message: 'numDoc e idTipoPago son obligatorios' });
    }
    await assertAlumnoPorNumDocGestor(req, numDoc);

    const tipoPagoPrev = await cat.catTipoPago
      .findOne({ $or: [{ idTipoPago }, { codigo: idTipoPago }] })
      .lean();
    if (esIdTipoPagoEnLinea(idTipoPago, tipoPagoPrev)) {
      return res.status(400).json({
        message:
          'El pago en línea solo lo registra la pasarela del aula virtual. En caja use transferencia, tarjeta u otro medio gestionado por el cajero.',
        code: 'PAGO_EN_LINEA_SOLO_PASARELA',
      });
    }

    // Soporta pago de varios ítems (`items:[{idLiquidacion,valor}]`) o el clásico de un solo ítem.
    const itemsRaw =
      Array.isArray(body.items) && body.items.length
        ? body.items
        : [{ idLiquidacion: body.idLiquidacion, valor: body.valor }];

    const pedidos = [];
    const vistos = new Set();
    for (const it of itemsRaw) {
      const idLiq = it?.idLiquidacion ? String(it.idLiquidacion) : '';
      const vit = Number(it?.valor);
      if (!idLiq || !(vit > 0)) {
        return res.status(400).json({ message: 'Cada ítem requiere idLiquidacion y un valor mayor a 0' });
      }
      if (vistos.has(idLiq)) {
        return res.status(400).json({ message: 'Hay ítems repetidos en el pago' });
      }
      vistos.add(idLiq);
      pedidos.push({ idLiquidacion: idLiq, valor: vit });
    }

    const liqRefs = [];
    for (const p of pedidos) {
      const liq = await Liquidacion.findById(p.idLiquidacion).lean();
      if (liq) liqRefs.push(liq);
    }

    const extrasPago = await resolverServiciosAdicionalesPago({
      numDoc,
      idTipoPago,
      liquidaciones: liqRefs,
    });

    const serviciosAdicionalesCreados = [];
    if (extrasPago.length && liqRefs.length) {
      const ref = liqRefs[0];
      const alumnoRef = await DatosAlumno.findOne(numDocQuery(numDoc)).lean();
      const extrasLiq = await crearLiquidacionesServiciosAdicionales({
        items: extrasPago,
        numDoc,
        idSede: req.idSede,
        idMatricula: ref.idMat || ref.idMatricula,
        idProg: ref.idProg,
        idAlumno: ref.idAlumno || alumnoRef?._id,
      });
      for (const liq of extrasLiq) {
        const v = numProg(liq.valor);
        pedidos.push({ idLiquidacion: String(liq._id), valor: v });
        serviciosAdicionalesCreados.push({
          idLiquidacion: String(liq._id),
          descripcion: liq.descripcion,
          valor: v,
        });
      }
    }

    const tipoDoc = await cat.catTipoPago
      .findOne({ $or: [{ idTipoPago }, { codigo: idTipoPago }] })
      .lean();
    const pago = await armarCamposPago(body, tipoDoc, idTipoPago);
    if (!pago.esEfectivo && !pago.idCuentaBancaria) {
      return res.status(400).json({
        message: 'Indique la cuenta bancaria de la empresa donde ingresa el pago (transferencia, cheque, Nequi, etc.)',
      });
    }
    const urlSoporte = urlSoporteDesdeReq(req);
    await assertPagoGestorSoloTransferencia(req, tipoDoc, idTipoPago, pago, urlSoporte);
    const intangibleVal = validarPagoIntangibleIngreso(pago, urlSoporte);
    if (!intangibleVal.ok) return res.status(intangibleVal.status).json({ message: intangibleVal.message });

    // Cargar y validar todas las liquidaciones antes de tocar nada.
    const liqDocs = [];
    for (const p of pedidos) {
      const liq = await Liquidacion.findById(p.idLiquidacion);
      if (!liq) return res.status(404).json({ message: 'Item de liquidación no encontrado' });
      if (!numDocEquals(liq.numDoc, numDoc)) {
        return res.status(400).json({ message: 'Liquidación no corresponde al alumno' });
      }
      const saldoActual = num(liq.saldo);
      if (p.valor > saldoActual + 0.0001) {
        return res.status(400).json({
          message: `El pago de «${liq.descripcion || 'ítem'}» excede el saldo (${saldoActual})`,
        });
      }
      if (await esLiquidacionMatriculaVirtual(liq)) {
        const valVirtual = validarPagoTotalMatriculaVirtual(liq, p.valor);
        if (!valVirtual.ok) {
          return res.status(400).json({ message: valVirtual.message });
        }
      }
      liqDocs.push({ liq, valor: p.valor, saldoActual });
    }

    const esMulti = liqDocs.length > 1;
    const total = liqDocs.reduce((a, x) => a + x.valor, 0);

    await assertCreditoDiarioGestorMovil(req, total);

    const alumno = await DatosAlumno.findOne(numDocQuery(numDoc)).lean();
    const recibiDe = body.recibiDe || body.recibidoDe || nombreAlumno(alumno) || String(numDoc);

    const tipoIngDoc = await resolverTipoIngresoPredominante(
      liqDocs.map((x) => ({
        idLiquidacion: x.liq._id,
        idServ: x.liq.idServ,
        idProg: x.liq.idProg,
        valor: x.valor,
      })),
    );
    const tipoIng = camposTipoIngreso(tipoIngDoc);

    // Aplicar el abono a cada liquidación (con rollback si falla la creación).
    const aplicadas = [];
    const detalle = [];
    for (const x of liqDocs) {
      const { liq, valor: vit, saldoActual } = x;
      const nuevoAbonado = num(liq.abonado) + vit;
      liq.abonado = toDec(nuevoAbonado);
      liq.saldo = toDec(num(liq.valor) - nuevoAbonado);
      liq.estado = estadoLiq(num(liq.valor), nuevoAbonado);
      await liq.save();
      aplicadas.push({ liq, valor: vit });
      detalle.push({
        idLiquidacion: liq._id,
        descripcion: liq.descripcion || '',
        valor: toDec(vit),
        tipoAbono: calcularTipoAbono(vit, saldoActual),
      });
    }

    const numRecibo = await siguienteNumComprobanteIngreso(req.idSede);
    const sesion = await exigirSesionAbierta(req.user?.sub, req.idSede);
    const username = req.user?.username || req.user?.sub || null;
    const tipoAbonoGeneral = detalle.every((d) => d.tipoAbono === 'total') ? 'total' : 'abono';
    const concepto = esMulti
      ? `Varios servicios (${detalle.length})`
      : liqDocs[0].liq.descripcion || null;

    let ing;
    try {
      ing = await Ingreso.create({
        numDoc,
        idLiquidacion: esMulti ? null : liqDocs[0].liq._id,
        detalle: esMulti ? detalle : undefined,
        numRecibo,
        valor: toDec(total),
        tipoAbono: tipoAbonoGeneral,
        concepto,
        ...tipoIng,
        ingresoCaja: false,
        recibiDe,
        recibidoDe: recibiDe,
        idTipoPago,
        formaPago: pago.formaPago,
        numTransferencia: pago.numTransferencia,
        numComprobante: pago.numComprobante,
        fechaTransferencia: pago.fechaTransferencia,
        bancoEmisor: pago.bancoEmisor,
        idBanco: pago.idBanco,
        idCuentaBancaria: pago.idCuentaBancaria,
        cuentaRecibe: pago.cuentaRecibe,
        urlSoporte,
        observaciones,
        fecha: fecha ? new Date(fecha) : new Date(),
        idSesion: sesion.idSesion,
        idSede: req.idSede,
        idUsuario: idUsuarioObjectIdDesdeReq(req),
        userAddReg: username,
      });
    } catch (errIngreso) {
      for (const a of aplicadas) {
        const { liq } = a;
        const ab = Math.max(0, num(liq.abonado) - a.valor);
        liq.abonado = toDec(ab);
        liq.saldo = toDec(num(liq.valor) - ab);
        liq.estado = estadoLiq(num(liq.valor), ab);
        await liq.save();
      }
      throw errIngreso;
    }

    for (const a of aplicadas) {
      if (a.liq.idMat) await refrescarPagoMatricula(a.liq.idMat);
    }

    try {
      const { limpiarAlertaPagoPorNumDoc } = require('../services/alertaPagoAlumno');
      await limpiarAlertaPagoPorNumDoc(numDoc);
    } catch (errAlertaPago) {
      console.error('[alertaPago] limpiar tras abono:', errAlertaPago?.message || errAlertaPago);
    }

    for (const a of aplicadas) {
      try {
        const { onPrimerAbonoIngreso } = require('../services/programacionCeaAuto');
        const r = await onPrimerAbonoIngreso({ numDoc, liq: a.liq, req });
        if (r && !r.skipped && r.clases) {
          console.info(`[programacionCeaAuto] ${r.clases} clase(s) CREADO para numDoc ${numDoc}`);
        }
      } catch (errAuto) {
        console.error('[programacionCeaAuto] primer abono:', errAuto?.stack || errAuto?.message || errAuto);
      }
    }

    // Certificado automático por cada ítem que quedó en saldo 0 (se evalúa por ítem, no por saldo general).
    const certificadosAuto = [];
    for (const a of aplicadas) {
      const saldoItem = num(a.liq.saldo);
      if (saldoItem > 0.0001) continue;
      try {
        const { intentarCertificadoPagoAuto } = require('../services/certificadoPagoAuto');
        let rc = await intentarCertificadoPagoAuto({
          numDoc,
          liq: a.liq,
          saldo: saldoItem,
          userAddReg: username,
          idUsuario: idUsuarioObjectIdDesdeReq(req),
        });
        if (!rc?.creado && rc?.motivo === 'virtual_certificado_al_aprobar') {
          const { intentarCertificadoVirtualAprobar } = require('../services/certificadoVirtualAuto');
          rc = await intentarCertificadoVirtualAprobar({
            numDoc,
            idPrograma: a.liq.idProg,
            userAddReg: username,
            idUsuario: idUsuarioObjectIdDesdeReq(req),
          });
        }
        if (rc?.creado) {
          certificadosAuto.push(rc.certificado);
          console.info(`[certificadoAuto] Certificado ${rc.certificado?.codigoCert} emitido para numDoc ${numDoc}`);
        }
      } catch (errCert) {
        console.error('[certificadoPagoAuto]', errCert?.stack || errCert?.message || errCert);
      }
    }

    const { programarEnvioReciboPorCorreo } = require('../services/reciboEmail');
    programarEnvioReciboPorCorreo(ing._id, { req });

    const enriquecido = await enriquecer(ing.toObject());
    registrarCreacion(req, 'ingreso', ing, {
      resumen: `Ingreso ${tipoIng.tipoIngreso || 'alumno'} recibo #${numRecibo} por ${total}${
        esMulti ? ` (${detalle.length} servicios)` : ''
      }`,
    });
    res.status(201).json({
      ...enriquecido,
      numRecibo,
      certificadoAuto: certificadosAuto[0] || null,
      certificadosAuto,
      serviciosAdicionales: serviciosAdicionalesCreados,
    });
  } catch (e) {
    if (e.status) {
      const body = { message: e.message, code: e.code };
      if (e.code === 'GESTOR_CREDITO_DIARIO_EXCEDIDO') {
        body.creditoDiario = e.creditoDiario;
        body.consumidoHoy = e.consumidoHoy;
        body.disponibleHoy = e.disponibleHoy;
      }
      return res.status(e.status).json(body);
    }
    next(e);
  }
};

exports.crearCaja = async (req, res, next) => {
  try {
    const body = req.body || {};
    const {
      idTipoIngreso,
      valor,
      idTipoPago,
      observaciones,
      fecha,
      concepto,
    } = body;

    if (!idTipoIngreso || valor == null || !idTipoPago) {
      return res.status(400).json({ message: 'idTipoIngreso, valor e idTipoPago son obligatorios' });
    }

    const tipoPagoCajaPrev = await cat.catTipoPago
      .findOne({ $or: [{ idTipoPago }, { codigo: idTipoPago }] })
      .lean();
    if (esIdTipoPagoEnLinea(idTipoPago, tipoPagoCajaPrev)) {
      return res.status(400).json({
        message:
          'El pago en línea solo lo registra la pasarela del aula virtual. En caja use transferencia, tarjeta u otro medio gestionado por el cajero.',
        code: 'PAGO_EN_LINEA_SOLO_PASARELA',
      });
    }

    const valTipo = await validarTipoIngresoCaja(idTipoIngreso);
    if (!valTipo.ok) return res.status(valTipo.status).json({ message: valTipo.message });

    const v = Number(valor);
    if (!(v > 0)) return res.status(400).json({ message: 'Valor inválido' });

    const conceptoTxt = String(concepto || '').trim();
    if (!conceptoTxt) return res.status(400).json({ message: 'El concepto es obligatorio' });

    const contacto = await resolverContactoPagadorCaja(body);
    const recibidoTxt = contacto.recibidoDe;
    const docTercero = contacto.documentoTercero;
    const tipoPers = contacto.tipoPersona;

    if (esIngresoContrato(valTipo.tipo)) {
      if (!recibidoTxt) return res.status(400).json({ message: 'Indique el nombre del contratante (recibido de)' });
      if (!docTercero) return res.status(400).json({ message: 'Indique NIT o documento del contratante' });
      if (!['natural', 'juridica'].includes(tipoPers)) {
        return res.status(400).json({ message: 'Indique si el contratante es persona natural o jurídica' });
      }
    } else if (esAprovisionamientoCaja(valTipo.tipo)) {
      if (!recibidoTxt) return res.status(400).json({ message: 'Indique quién aporta el dinero a la caja' });
    } else if (!recibidoTxt) {
      return res.status(400).json({ message: 'Indique de quién se recibe el ingreso' });
    }

    const tipoDoc = await cat.catTipoPago
      .findOne({ $or: [{ idTipoPago }, { codigo: idTipoPago }] })
      .lean();
    const pago = await armarCamposPago(body, tipoDoc, idTipoPago);
    if (!pago.esEfectivo && !pago.idCuentaBancaria) {
      return res.status(400).json({
        message: 'Indique la cuenta bancaria de la empresa donde ingresa el pago (transferencia, cheque, Nequi, etc.)',
      });
    }
    const urlSoporte = urlSoporteDesdeReq(req);
    const intangibleVal = validarPagoIntangibleIngreso(pago, urlSoporte);
    if (!intangibleVal.ok) return res.status(intangibleVal.status).json({ message: intangibleVal.message });

    const tipoIng = camposTipoIngreso(valTipo.tipo);
    const numRecibo = await siguienteNumComprobanteIngreso(req.idSede);
    const sesion = await exigirSesionAbierta(req.user?.sub, req.idSede);
    const username = req.user?.username || req.user?.sub || null;

    const ing = await Ingreso.create({
      numDoc: docTercero ? parseNumDoc(docTercero) : null,
      idLiquidacion: null,
      numRecibo,
      valor: toDec(v),
      ...tipoIng,
      ingresoCaja: true,
      concepto: conceptoTxt,
      recibiDe: recibidoTxt || 'Aportante caja',
      recibidoDe: recibidoTxt || 'Aportante caja',
      documentoTercero: docTercero || null,
      tipoPersona: ['natural', 'juridica'].includes(tipoPers) ? tipoPers : null,
      idEmpleado: contacto.idEmpleado,
      idTercero: contacto.idTercero,
      correoPagador: contacto.correoPagador,
      direccionPagador: contacto.direccionPagador,
      telefonoPagador: contacto.telefonoPagador,
      idTipoPago,
      formaPago: pago.formaPago,
      numTransferencia: pago.numTransferencia,
      numComprobante: pago.numComprobante,
      fechaTransferencia: pago.fechaTransferencia,
      bancoEmisor: pago.bancoEmisor,
      idBanco: pago.idBanco,
      idCuentaBancaria: pago.idCuentaBancaria,
      cuentaRecibe: pago.cuentaRecibe,
      urlSoporte,
      observaciones,
      fecha: fecha ? new Date(fecha) : new Date(),
      idSesion: sesion.idSesion,
      idSede: req.idSede,
      idUsuario: idUsuarioObjectIdDesdeReq(req),
      userAddReg: username,
    });

    const enriquecido = await enriquecer(ing.toObject());
    registrarCreacion(req, 'ingreso', ing, {
      resumen: `Ingreso caja ${tipoIng.tipoIngreso || idTipoIngreso} recibo #${numRecibo} por ${v}`,
    });
    res.status(201).json({ ...enriquecido, numRecibo });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message, code: e.code });
    next(e);
  }
};

exports.listarPorAlumno = async (req, res, next) => {
  try {
    const numDoc = numDocFromParams(req.params.numDoc);
    if (numDoc == null) return res.status(400).json({ message: 'numDoc inválido' });
    await assertAlumnoPorNumDocGestor(req, numDoc);
    const filtro = await filtroIngresosAlumno(numDoc);
    const rows = await Ingreso.find(filtro).sort({ fecha: -1, createdAt: -1 }).lean();
    res.json(await listarIngresosEnriquecidos(rows));
  } catch (e) {
    next(e);
  }
};

async function listarIngresosEnriquecidos(rows) {
  const liqIds = idsLiquidacionFilas(rows);
  const liqs = liqIds.length
    ? await Liquidacion.find({ _id: { $in: liqIds } }).select('descripcion').lean()
    : [];
  const descrMap = Object.fromEntries(liqs.map((l) => [String(l._id), l.descripcion || '']));
  const numDocs = [...new Set(rows.map((r) => r.numDoc).filter((n) => n != null))];
  const alumnos = numDocs.length
    ? await DatosAlumno.find({ numDoc: { $in: numDocs } }).lean()
    : [];
  const alumnoMap = Object.fromEntries(alumnos.map((a) => [String(a.numDoc), a]));
  const out = [];
  for (const r of rows) {
    const e = await enriquecer(r);
    const esCaja = e.esIngresoCaja;
    const alumno = alumnoMap[String(r.numDoc)];
    const alumnoNombre = nombreAlumno(alumno) || null;
    const concepto = conceptoIngresoAlumno(r, e, descrMap);
    out.push({
      ...e,
      alumnoNombre,
      liquidacionDescr: concepto,
      pagadorDescr: esCaja ? e.recibiDe || e.recibidoDe : alumnoNombre || e.recibiDe || null,
      conceptoLabel: concepto,
    });
  }
  return aplicarTipoPredominante(out);
}

function rangoFechaQuery(desde, hasta, campo = 'fecha') {
  const f = {};
  if (desde) {
    const d = new Date(String(desde).trim());
    if (!Number.isNaN(d.getTime())) f.$gte = d;
  }
  if (hasta) {
    const h = new Date(String(hasta).trim());
    if (!Number.isNaN(h.getTime())) {
      h.setHours(23, 59, 59, 999);
      f.$lte = h;
    }
  }
  return Object.keys(f).length ? { [campo]: f } : null;
}

async function filtroListadoAdmin(req) {
  const q = String(req.query.q || '').trim();
  const docRaw = String(req.query.numDoc || req.query.doc || '').trim();
  const idSesionQ = req.query.idSesion;
  const and = [];

  const rango = rangoFechaQuery(req.query.desde, req.query.hasta, 'fecha');
  if (rango) and.push(rango);

  if (req.idSede) and.push({ idSede: req.idSede });

  if (idSesionQ != null && idSesionQ !== '') {
    const sid = Number(idSesionQ);
    if (Number.isFinite(sid)) and.push({ idSesion: sid });
  }

  const ndDoc = docRaw ? parseNumDoc(docRaw) : null;
  if (ndDoc != null) {
    and.push(numDocQuery(ndDoc));
  } else if (q) {
    const ndQ = parseNumDoc(q);
    if (ndQ != null && /^\d+$/.test(q.replace(/\D/g, ''))) {
      and.push(numDocQuery(ndQ));
    } else if (q.length >= 2) {
      const numDocs = await buscarNumDocsAlumno(DatosAlumno, q);
      const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(esc, 'i');
      const liqs = await Liquidacion.find({ descripcion: re }).select('_id').limit(300).lean();
      const liqIds = liqs.map((l) => l._id);
      const or = [
        { numRecibo: re },
        { concepto: re },
        { recibiDe: re },
        { recibidoDe: re },
        { observaciones: re },
        { tipoIngreso: re },
        { documentoTercero: re },
        { numTransferencia: re },
        { numComprobante: re },
      ];
      if (numDocs.length) or.push({ numDoc: { $in: numDocs } });
      if (liqIds.length) or.push({ idLiquidacion: { $in: liqIds } });
      and.push({ $or: or });
    }
  }

  return and.length ? { $and: and } : {};
}

exports.listarTodos = async (req, res, next) => {
  try {
    const skip = Math.max(0, Number(req.query.skip) || 0);
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 500));
    const filter = await filtroListadoAdmin(req);
    const [total, rows] = await Promise.all([
      Ingreso.countDocuments(filter),
      Ingreso.find(filter).sort({ fecha: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
    ]);
    const items = await listarIngresosEnriquecidos(rows);
    const totalValor = items.reduce((a, i) => a + num(i.valor), 0);
    res.json({ items, total, skip, limit, totalValor });
  } catch (e) {
    next(e);
  }
};

function cuentaInformeIngreso(i, formaPago) {
  const descr = String(i?.cuentaBancariaDescr || '').trim();
  if (descr) return descr;
  if (esFormaPagoEfectivo(formaPago)) return 'Caja';
  const recibe = String(i?.cuentaRecibe || '').trim();
  const id = String(i?.idCuentaBancaria || '').trim();
  if (recibe && recibe !== id) return recibe;
  return 'Sin cuenta registrada';
}

function serviciosInformeIngreso(i) {
  const detalle = Array.isArray(i?.detalle) ? i.detalle : [];
  const lineas = detalle
    .map((d) => ({ nombre: String(d?.descripcion || '').trim(), valor: num(d?.valor) }))
    .filter((d) => d.nombre || d.valor);
  if (lineas.length) return lineas;
  return [{ nombre: i.conceptoLabel || i.liquidacionDescr || i.concepto || '—', valor: num(i.valor) }];
}

function etiquetaTerceroIngreso(i) {
  if (i.esIngresoCaja) return i.pagadorDescr || i.recibidoDe || 'Tercero';
  return i.alumnoNombre || i.pagadorDescr || (i.numDoc != null ? String(i.numDoc) : '');
}

exports.exportarExcel = async (req, res, next) => {
  try {
    const { MAX_FILAS, filtrarEtiquetas, fmtFecha, libro, enviar, ingresoFaltaSoporte } = require('../services/informeMovimientosCajaExcel');
    const filter = await filtroListadoAdmin(req);
    const total = await Ingreso.countDocuments(filter);
    if (total > MAX_FILAS) {
      return res.status(400).json({
        message: `Hay ${total} ingresos con el filtro actual. Acote el rango de fechas (máximo ${MAX_FILAS} filas).`,
      });
    }
    const rows = await Ingreso.find(filter).sort({ fecha: -1, createdAt: -1 }).limit(MAX_FILAS).lean();
    const enriquecidos = await listarIngresosEnriquecidos(rows);
    const items = filtrarEtiquetas(enriquecidos, req.query, {
      tercero: (i) => {
        const d = i.numDoc ?? i.documentoTercero;
        return d != null ? String(d).trim() : '';
      },
      tipo: (i) => i.tipoIngresoDescr || i.tipoIngreso || '',
      concepto: (i) => i.conceptoLabel || i.liquidacionDescr || i.concepto || '',
    });
    const vigentes = items.filter((i) => !i.anulado);
    const buffer = libro({
      titulo: 'Informe de ingresos',
      filtros: req.query,
      headers: ['Fecha', 'Recibo', 'Sesión', 'Tercero', 'Documento', 'Tipo', 'Concepto', 'Pago', 'Valor', 'Estado', 'Soporte'],
      filas: items.map((i) => [
        fmtFecha(i.fecha || i.createdAt),
        i.numRecibo || '',
        i.idSesion != null ? i.idSesion : '',
        etiquetaTerceroIngreso(i),
        i.numDoc != null ? String(i.numDoc) : i.documentoTercero || '',
        i.tipoIngresoDescr || i.tipoIngreso || '',
        i.conceptoLabel || i.liquidacionDescr || i.concepto || '',
        i.tipoPagoDescr || i.formaPago || '',
        num(i.valor),
        i.anulado ? 'Anulado' : 'Vigente',
        ingresoFaltaSoporte(i) ? 'Falta soporte' : '',
      ]),
      totalVigente: vigentes.reduce((a, i) => a + num(i.valor), 0),
    });
    const fecha = new Date().toISOString().slice(0, 10);
    enviar(res, buffer, `informe-ingresos-${fecha}.xlsx`);
  } catch (e) {
    next(e);
  }
};

exports.exportarZip = async (req, res, next) => {
  try {
    const { MAX_FILAS, filtrarEtiquetas, fmtFecha, ingresoFaltaSoporte } = require('../services/informeMovimientosCajaExcel');
    const { enviarPaquete } = require('../services/informeMovimientosCajaZip');
    const filter = await filtroListadoAdmin(req);
    const total = await Ingreso.countDocuments(filter);
    if (total > MAX_FILAS) {
      return res.status(400).json({
        message: `Hay ${total} ingresos con el filtro actual. Acote el rango de fechas (máximo ${MAX_FILAS} filas).`,
      });
    }
    const rows = await Ingreso.find(filter).sort({ fecha: -1, createdAt: -1 }).limit(MAX_FILAS).lean();
    const enriquecidos = await listarIngresosEnriquecidos(rows);
    const items = filtrarEtiquetas(enriquecidos, req.query, {
      tercero: (i) => {
        const d = i.numDoc ?? i.documentoTercero;
        return d != null ? String(d).trim() : '';
      },
      tipo: (i) => i.tipoIngresoDescr || i.tipoIngreso || '',
      concepto: (i) => i.conceptoLabel || i.liquidacionDescr || i.concepto || '',
    });
    const vigentes = items.filter((i) => !i.anulado);
    const fecha = new Date().toISOString().slice(0, 10);
    await enviarPaquete(res, {
      nombreBase: `informe-ingresos-${fecha}`,
      titulo: 'Informe de ingresos',
      filtros: req.query,
      atPageKey: 'informe_ingresos_caja',
      idSede: req.idSede,
      columnaSoporte: true,
      analisisIngresos: true,
      headers: ['Fecha', 'Recibo', 'Sesión', 'Tercero', 'Documento', 'Tipo', 'Concepto', 'Pago', 'Valor', 'Estado', 'Soporte'],
      filasExcel: items.map((i) => [
        fmtFecha(i.fecha || i.createdAt),
        i.numRecibo || '',
        i.idSesion != null ? i.idSesion : '',
        etiquetaTerceroIngreso(i),
        i.numDoc != null ? String(i.numDoc) : i.documentoTercero || '',
        i.tipoIngresoDescr || i.tipoIngreso || '',
        i.conceptoLabel || i.liquidacionDescr || i.concepto || '',
        i.tipoPagoDescr || i.formaPago || '',
        num(i.valor),
        i.anulado ? 'Anulado' : 'Vigente',
        ingresoFaltaSoporte(i) ? 'Falta soporte' : '',
      ]),
      filasPdf: items.map((i) => {
        const formaPago = i.tipoPagoDescr || i.formaPago || '—';
        return {
          fecha: fmtFecha(i.fecha || i.createdAt),
          recibo: i.numRecibo || '—',
          elaboro: String(i.userAddReg || '—').trim() || '—',
          sesion: i.idSesion != null ? `#${i.idSesion}` : '—',
          tercero: etiquetaTerceroIngreso(i),
          documento: i.numDoc != null ? String(i.numDoc) : i.documentoTercero || '—',
          tipo: i.tipoIngresoDescr || i.tipoIngreso || '—',
          concepto: i.conceptoLabel || i.liquidacionDescr || i.concepto || '—',
          formaPago,
          cuenta: cuentaInformeIngreso(i, formaPago),
          servicios: serviciosInformeIngreso(i),
          valor: num(i.valor),
          anulado: !!i.anulado,
          sinSoporte: ingresoFaltaSoporte(i),
          conSoporte: !!String(i.urlSoporte || '').trim(),
        };
      }),
      soportes: items
        .filter((i) => i.urlSoporte)
        .map((i) => ({ numRecibo: i.numRecibo || String(i._id || '').slice(-8), url: i.urlSoporte })),
      totalVigente: vigentes.reduce((a, i) => a + num(i.valor), 0),
    });
  } catch (e) {
    if (res.headersSent) return;
    next(e);
  }
};

exports.listarPorSesion = async (req, res, next) => {
  try {
    const idSesion = Number(req.params.idSesion);
    if (!Number.isFinite(idSesion)) return res.status(400).json({ message: 'idSesion inválido' });
    const rowsRaw = await Ingreso.find({ idSesion }).sort({ fecha: -1, createdAt: -1 }).lean();
    const rows = (rowsRaw || []).filter((i) => !esIngresoPagoEnLinea(i));
    res.json(await listarIngresosEnriquecidos(rows));
  } catch (e) {
    next(e);
  }
};

exports.listarPorLiquidacion = async (req, res, next) => {
  try {
    const idLiq = req.params.idLiquidacion;
    const rows = await Ingreso.find({ idLiquidacion: idLiq }).sort({ fecha: -1 }).lean();
    res.json(await listarIngresosEnriquecidos(rows));
  } catch (e) {
    next(e);
  }
};

exports.eliminar = async (req, res, next) => {
  try {
    const { anularIngreso } = require('../services/eliminacionEntidades');
    const resultado = await anularIngreso(req, req.params.id, null);
    if (!resultado.ok) {
      return res.status(resultado.status || 400).json({ message: resultado.message, code: resultado.code });
    }
    res.json(resultado);
  } catch (e) {
    next(e);
  }
};
