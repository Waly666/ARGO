import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map, of } from 'rxjs';

import { environment } from '../../../environments/environment';
import { formatNumDoc, parseNumDocForApi } from '../utils/num-doc.helpers';
import type { DocumentosRequeridosRes, ValidacionDocumentosRes } from './config-requisitos-documentos.service';
import type { AlertaPagoAlumnoItem } from './alerta-pago-alumno.service';

/** Esquema datosAlumnos — _id es idAlumno en Mongo */
export interface AlumnoDto {
  _id?: string;
  fechaReg?: string | Date;
  /** Regular | Jornada Capacitacion | Virtual */
  tipoAlumno?: string;
  /** Canal de inscripción: SISTEMA (ARGO) | WEB (portal / página). No confundir con origenJornadaCap. */
  origen?: string;
  /**
   * Origen del participante en jornadas Cap.: colegio | estamento | empresa | operativo.
   * Independiente de `origen` (canal de inscripción).
   */
  origenJornadaCap?: string | null;
  /** primaria | secundaria | tecnica | tecnologica | universidad */
  tipoInstitucionEducativa?: string | null;
  /** estudiante | profesor */
  perfilInstitucionEducativa?: string | null;
  colegioCodigo?: string | null;
  colegioNombre?: string | null;
  gradoColegio?: number | null;
  semestreInstitucion?: number | null;
  titulacionCodigo?: string | null;
  /** Área que imparte (profesor). */
  areaImparteColegio?: string | null;
  programaInstitucion?: string | null;
  estamentoId?: string | null;
  estamentoNombre?: string | null;
  cargoEstamento?: string | null;
  dependenciaEstamento?: string | null;
  /** Respuesta al guardar como Virtual: credenciales del portal (si se crearon). */
  portalAcceso?: {
    creado: boolean;
    yaExiste?: boolean;
    pendienteCorreo?: boolean;
    conflicto?: boolean;
    email?: string;
    password?: string;
    numDoc?: number | string;
    correoEnviado?: boolean;
    correoError?: string | null;
    message?: string;
  };
  tipoDoc?: string;
  /** En BD/API es número; en formulario de edición suele mostrarse como string */
  numDoc: number | string;
  expedida?: string;
  apellido1: string;
  apellido2?: string;
  nombre1: string;
  nombre2?: string;
  fechaNac?: string | null;
  /** Edad en años (calculada desde fechaNac). */
  edad?: number | null;
  /** Grupo de edad Colombia (calculado desde la edad). */
  grupoEdad?: string | null;
  observaciones?: string;
  genero?: string;
  identidadGenero?: string;
  orientacionSexual?: string;
  tipoSangre?: string;
  jornada?: string;
  estadoCivil?: string;
  estrato?: string;
  regimenSalud?: string;
  nivelFormacion?: string;
  ocupacion?: string;
  actorVial?: string;
  discapacidad?: string;
  munOrigen?: string;
  /** Código divipola; debe coincidir con munOrigen */
  codMunicipio?: string;
  /** Departamento de origen (DIVIPOLA), campo separado del municipio. */
  codDepartamento?: string;
  nombreDepartamento?: string;
  nombreMunicipio?: string;
  correo?: string;
  direccion?: string;
  celular?: string;
  multiCulturalidad?: string;
  urlFoto?: string;
  urlCedula?: string;
  urlLicencia?: string;
  docsAlumno?: Record<string, string>;
  fechaAudi?: string;
  userAddReg?: string;
  userChangeRecord?: string;
  fechaMod?: string;
  /** Horas por sesión de práctica CEA al auto-generar (1–4). null = automático. */
  duracionSesionPracticaCea?: number | null;
  /** ID del cliente (empresa de transporte) al que pertenece el alumno. */
  empresaId?: string | null;
  /** Recordatorio de cobro recurrente (técnicos / cuotas). */
  alertaPago?: string | null;
  alertaPagoFrecuencia?: 'quincenal' | 'mensual' | '' | null;
  empresaNombre?: string | null;
  /** Manejo gestor (tramitador) que trae al alumno (tarifas especiales al matricular). */
  manejoGestorEmpresa?: boolean;
  tipoReferidorComercial?: 'gestor' | 'empresa' | '' | null;
  gestorId?: string | null;
  gestorNombre?: string | null;
  referidorEmpresaId?: string | null;
  referidorEmpresaNombre?: string | null;
}

export interface MovimientoAlarmaHoy {
  id: string;
  numRecibo?: string | null;
  valor: number;
  detalle?: string | null;
  formaPago?: string | null;
  tipoPago?: string | null;
  numComprobante?: string | null;
  fecha?: string | null;
}

export interface FacturaAlarmaHoy {
  id: string;
  numeroFactura?: string | null;
  valor: number;
  estado?: string | null;
  fecha?: string | null;
}

export interface AlumnoListItem {
  _id: string;
  /** En BD/API es número; en formulario de edición suele mostrarse como string */
  numDoc: number | string;
  tipoDoc?: string;
  tipoAlumno?: string;
  /** SISTEMA | WEB */
  origen?: string;
  /** colegio | estamento | empresa | operativo (jornadas de capacitación) */
  origenJornadaCap?: string | null;
  colegioNombre?: string | null;
  gradoColegio?: number | null;
  perfilInstitucionEducativa?: string | null;
  areaImparteColegio?: string | null;
  estamentoNombre?: string | null;
  expedida?: string;
  nombre1?: string;
  nombre2?: string;
  apellido1?: string;
  apellido2?: string;
  nombres?: string;
  apellidos?: string;
  nombreCompleto?: string;
  fechaNac?: string | Date | null;
  /** Edad en años (servidor). */
  edad?: number | null;
  grupoEdad?: string | null;
  genero?: string;
  identidadGenero?: string;
  orientacionSexual?: string;
  tipoSangre?: string;
  jornada?: string;
  jornadaLabel?: string;
  actorVial?: string;
  actorVialLabel?: string;
  estadoCivil?: string;
  estadoCivilLabel?: string;
  estrato?: string;
  celular?: string;
  correo?: string;
  direccion?: string;
  munOrigen?: string;
  codMunicipio?: string;
  munOrigenLabel?: string;
  nombreMunicipio?: string;
  nombreDepto?: string;
  codDepartamento?: string;
  nombreDepartamento?: string;
  urlFoto?: string;
  urlCedula?: string;
  urlLicencia?: string;
  docsAlumno?: Record<string, string>;
  fechaReg?: string | Date | null;
  fechaMod?: string;
  empresaId?: string | null;
  empresaNombre?: string | null;
  indicadores?: {
    docsPendientes: number;
    saldosPendientes: number;
    saldoTotal: number;
    itemsSaldo?: { id: string; descripcion: string; saldo: number }[];
    clasesCeaCreado?: number;
    programasCeaCreado?: { programaLabel: string; cantidad: number }[];
    comprobanteIngresoHoy?: MovimientoAlarmaHoy | null;
    comprobanteEgresoHoy?: MovimientoAlarmaHoy | null;
    facturaHoy?: FacturaAlarmaHoy | null;
  };
  /** Presente cuando la lista se filtra por jornada de capacitación. */
  certificadoJornada?: {
    generado: boolean;
    codigoCert?: string;
    fechaEmision?: string;
    idJornada?: string;
  };
}

export interface AlumnoListResponse {
  items: AlumnoListItem[];
  total: number;
  skip: number;
  limit: number;
  jornadaFiltro?: {
    activo?: boolean;
    jornadaIds?: string[];
    mensaje?: string;
  };
}

export interface DocDuplicadoRes {
  existe: boolean;
  _id?: string;
  numDoc?: number | string;
  nombres?: string;
  apellidos?: string;
  nombreCompleto?: string;
  message?: string;
  existingId?: string;
}

export interface CedulaOcrSugerido {
  tipoDoc?: string;
  numDoc?: number | string;
  expedida?: string;
  apellido1?: string;
  apellido2?: string;
  nombre1?: string;
  nombre2?: string;
  fechaNac?: string;
  genero?: string;
  tipoSangre?: string;
}

export interface AlumnoArchivosUpload {
  foto?: File;
  cedula?: File;
  licencia?: File;
}

export interface CedulaOcrResponse {
  sugerido: CedulaOcrSugerido;
  meta: {
    tieneRespaldo?: boolean;
    origen?: string;
    advertencias: string[];
  };
}

export interface AlumnoListaQuery {
  q?: string;
  limit?: number;
  skip?: number;
  tipoAlumno?: string;
  sort?: string;
  dir?: 'asc' | 'desc';
  idJornada?: string;
  fechaJornada?: string;
  certJornada?: '' | 'con' | 'sin';
  empresaId?: string;
  origen?: string;
  jornada?: string;
  actorVial?: string;
  /** YYYY-MM-DD, inclusive */
  fechaRegDesde?: string;
  /** YYYY-MM-DD, inclusive */
  fechaRegHasta?: string;
}

@Injectable({ providedIn: 'root' })
export class AlumnoService {
  private http = inject(HttpClient);
  private base = `${environment.apiUrl}/alumnos`;

  listar(opts: AlumnoListaQuery = {}): Observable<AlumnoListResponse> {
    return this.http.get<AlumnoListResponse>(this.base, { params: this.paramsLista(opts) });
  }

  /** Excel o PDF de todos los alumnos que coinciden con el filtro (no solo la página visible). */
  exportarLista(formato: 'xlsx' | 'pdf', opts: AlumnoListaQuery = {}): Observable<Blob> {
    const params = this.paramsLista(opts).set('formato', formato);
    return this.http.get(`${this.base}/exportar`, { params, responseType: 'blob' });
  }

  private paramsLista(opts: AlumnoListaQuery): HttpParams {
    let params = new HttpParams();
    if (opts.q != null) params = params.set('q', opts.q);
    if (opts.limit != null) params = params.set('limit', opts.limit);
    if (opts.skip != null) params = params.set('skip', opts.skip);
    if (opts.tipoAlumno != null && opts.tipoAlumno !== '') {
      params = params.set('tipoAlumno', opts.tipoAlumno);
    }
    if (opts.sort) params = params.set('sort', opts.sort);
    if (opts.dir) params = params.set('dir', opts.dir);
    if (opts.idJornada) params = params.set('idJornada', opts.idJornada);
    if (opts.fechaJornada) params = params.set('fechaJornada', opts.fechaJornada);
    if (opts.certJornada) params = params.set('certJornada', opts.certJornada);
    if (opts.empresaId) params = params.set('empresaId', opts.empresaId);
    if (opts.origen) params = params.set('origen', opts.origen);
    if (opts.jornada) params = params.set('jornada', opts.jornada);
    if (opts.actorVial) params = params.set('actorVial', opts.actorVial);
    if (opts.fechaRegDesde) params = params.set('fechaRegDesde', opts.fechaRegDesde);
    if (opts.fechaRegHasta) params = params.set('fechaRegHasta', opts.fechaRegHasta);
    return params;
  }

  /** Atajo para autocompletados (nombre o cédula). */
  buscar(q: string, limit = 12): Observable<AlumnoListItem[]> {
    return this.listar({ q, limit }).pipe(map((r) => r.items || []));
  }

  porDocumento(numDoc: number | string): Observable<AlumnoDto> {
    const nd = formatNumDoc(numDoc);
    return this.http.get<AlumnoDto>(`${this.base}/doc/${encodeURIComponent(nd)}`);
  }

  porId(id: string): Observable<AlumnoDto> {
    return this.http.get<AlumnoDto>(`${this.base}/${id}`);
  }

  comprobantesRecientes(desde: string): Observable<
    Array<{
      tipo: 'ingreso' | 'egreso' | 'factura';
      id: string;
      numRecibo?: string | null;
      numeroFactura?: string | null;
      valor: number;
      detalle?: string | null;
      numDoc?: number | string;
      nombreCompleto?: string;
      alumnoId?: string | null;
      fecha?: string;
    }>
  > {
    const params = new HttpParams().set('desde', desde);
    return this.http.get<
      Array<{
        tipo: 'ingreso' | 'egreso' | 'factura';
        id: string;
        numRecibo?: string | null;
        numeroFactura?: string | null;
        valor: number;
        detalle?: string | null;
        numDoc?: number | string;
        nombreCompleto?: string;
        alumnoId?: string | null;
        fecha?: string;
      }>
    >(`${this.base}/alertas-comprobantes-recientes`, { params });
  }

  alertasPagoHoy(): Observable<AlertaPagoAlumnoItem[]> {
    return this.http.get<AlertaPagoAlumnoItem[]>(`${this.base}/alertas-pago-hoy`);
  }

  indicadoresMovimientosHoy(id: string): Observable<{
    comprobanteIngresoHoy: MovimientoAlarmaHoy | null;
    comprobanteEgresoHoy: MovimientoAlarmaHoy | null;
    facturaHoy: FacturaAlarmaHoy | null;
  }> {
    return this.http.get<{
      comprobanteIngresoHoy: MovimientoAlarmaHoy | null;
      comprobanteEgresoHoy: MovimientoAlarmaHoy | null;
      facturaHoy: FacturaAlarmaHoy | null;
    }>(`${this.base}/${encodeURIComponent(id)}/indicadores-hoy`);
  }

  verificarDocumento(numDoc: number | string, excludeId?: string): Observable<DocDuplicadoRes> {
    const nd = parseNumDocForApi(numDoc);
    if (nd == null) return of({ existe: false });
    let params = new HttpParams();
    if (excludeId) params = params.set('excludeId', excludeId);
    return this.http.get<DocDuplicadoRes>(`${this.base}/verificar-doc/${encodeURIComponent(String(nd))}`, {
      params,
    });
  }

  escanearCedula(imagen: File): Observable<CedulaOcrResponse> {
    const form = new FormData();
    form.append('imagen', imagen);
    return this.http.post<CedulaOcrResponse>(`${this.base}/escanear-cedula`, form);
  }

  escanearCedulaMrz(imagen: File): Observable<CedulaOcrResponse> {
    const form = new FormData();
    form.append('imagen', imagen);
    return this.http.post<CedulaOcrResponse>(`${this.base}/escanear-cedula-mrz`, form);
  }

  crear(data: AlumnoDto, files?: AlumnoArchivosUpload): Observable<AlumnoDto> {
    return this.http.post<AlumnoDto>(this.base, this.toForm(data, files));
  }

  actualizar(id: string, data: AlumnoDto, files?: AlumnoArchivosUpload): Observable<AlumnoDto> {
    return this.http.put<AlumnoDto>(`${this.base}/${id}`, this.toForm(data, files));
  }

  evaluarEliminacion(id: string): Observable<{
    puedeEliminar: boolean;
    message?: string;
    code?: string;
  }> {
    return this.http.get<{
      puedeEliminar: boolean;
      message?: string;
      code?: string;
    }>(`${this.base}/${id}/puede-eliminar`);
  }

  eliminar(id: string): Observable<{ ok: boolean }> {
    return this.http.delete<{ ok: boolean }>(`${this.base}/${id}`);
  }

  /** Crea/actualiza acceso al portal y envía correo con usuario y contraseña. */
  enviarAccesoPortal(
    id: string,
    body?: { email?: string; password?: string },
  ): Observable<{
    ok: boolean;
    creado?: boolean;
    actualizado?: boolean;
    email: string;
    password: string;
    correoEnviado: boolean;
    message: string;
  }> {
    return this.http.post<{
      ok: boolean;
      creado?: boolean;
      actualizado?: boolean;
      email: string;
      password: string;
      correoEnviado: boolean;
      message: string;
    }>(`${this.base}/${encodeURIComponent(id)}/portal/enviar-acceso`, body || {});
  }

  /** ¿El alumno ya tiene UsuarioPortal (aula virtual)? */
  estadoPortal(id: string): Observable<{
    tieneAcceso: boolean;
    email: string | null;
    numDoc: number | null;
    activo: boolean;
    ultimoAcceso: string | null;
  }> {
    return this.http.get<{
      tieneAcceso: boolean;
      email: string | null;
      numDoc: number | null;
      activo: boolean;
      ultimoAcceso: string | null;
    }>(`${this.base}/${encodeURIComponent(id)}/portal`);
  }

  /** Restablece contraseña del portal (no modifica el correo). */
  resetearPasswordPortal(
    id: string,
    body?: { password?: string; generarPassword?: boolean; enviarCorreo?: boolean },
  ): Observable<{
    ok: boolean;
    email: string;
    password: string;
    correoEnviado: boolean;
    correoError?: string | null;
    message: string;
  }> {
    return this.http.put<{
      ok: boolean;
      email: string;
      password: string;
      correoEnviado: boolean;
      correoError?: string | null;
      message: string;
    }>(`${this.base}/${encodeURIComponent(id)}/portal/password`, body || {});
  }

  documentosRequeridos(id: string): Observable<DocumentosRequeridosRes> {
    return this.http.get<DocumentosRequeridosRes>(`${this.base}/${id}/documentos-requeridos`);
  }

  validarDocumentos(id: string, idPrograma?: string): Observable<ValidacionDocumentosRes> {
    let params = new HttpParams();
    if (idPrograma) params = params.set('idPrograma', idPrograma);
    return this.http.get<ValidacionDocumentosRes>(`${this.base}/${id}/documentos-validacion`, { params });
  }

  subirDocumentoRequerido(
    id: string,
    idDoc: string,
    archivo: File,
  ): Observable<DocumentosRequeridosRes & { alumno: AlumnoDto }> {
    const form = new FormData();
    form.append('archivo', archivo);
    return this.http.put<DocumentosRequeridosRes & { alumno: AlumnoDto }>(
      `${this.base}/${id}/documentos/${encodeURIComponent(idDoc)}`,
      form,
    );
  }

  private toForm(data: AlumnoDto, files?: AlumnoArchivosUpload): FormData {
    const form = new FormData();
    Object.entries(data || {}).forEach(([k, v]) => {
      if (v === undefined || v === null || k === '_id') return;
      if (k === 'alertaPago' || k === 'alertaPagoFrecuencia') {
        form.append(k, String(v ?? ''));
        return;
      }
      if (k === 'manejoGestorEmpresa') {
        form.append(k, v === true ? 'true' : 'false');
        return;
      }
      if (k === 'numDoc') {
        const n = parseNumDocForApi(v);
        if (n != null) form.append(k, String(n));
        return;
      }
      form.append(k, String(v));
    });
    if (files?.foto) form.append('foto', files.foto);
    if (files?.cedula) form.append('cedula', files.cedula);
    if (files?.licencia) form.append('licencia', files.licencia);
    return form;
  }
}
