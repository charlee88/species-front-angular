import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import {
  CovariableSource,
  EpsScrPayload,
  MapQuery,
  OccRow,
  RelationQuery,
  SplistItem,
  TaxonSelectionPayload,
  TerceroSelection,
  TargetFilters,
  DEFAULT_TARGET_FILTERS,
  SOURCE_LABELS,
  CellScoreDetail,
  ValidationResult,
} from './nicho-analysis.models';
import { I18nService } from 'taxon-shared';
import { environment } from '../../../../environments/environment';
import type { TaxonSelectorSnapshot } from 'taxon-selector';
import type { TaxonNavigatorSnapshot } from 'taxon-navigator';
import type { AnalysisHistoryMeta } from '../../../core/analysis-history/analysis-history.models';
import type { IssueAnalysisContext } from '../../../core/issues/issue-context.service';
import { buildQFromSplist, buildRelationQuery, buildSplistFrom, regionDisplayName, sourcesToRelationQueries } from './relation-query.utils';

/**
 * Estado compartido del asistente de 3 pasos (Target / Covariables / Resultados).
 * Se provee a nivel de NichoShellComponent (no en 'root') para que se resetee
 * limpiamente cada vez que el usuario entra al flujo de Nicho Ecológico.
 *
 * Contiene también los métodos puros que antes vivían como privados en
 * AppComponent (buildSplistFrom/collectValidation/buildQFromSplist) porque
 * los usan tanto el paso Target como el paso Resultados.
 */
@Injectable()
export class NicheAnalysisStateService {
  static readonly WORLDCLIM_SOURCE_ID = 2;
  static readonly DEM_SOURCE_ID = 4;
  static readonly USV_SOURCE_ID = 5;

  readonly i18n = inject(I18nService);

  constructor(private http: HttpClient) {}

  /** Nombre de una fuente de datos ("Mis datos" traducido; "Fuente #n" si no se conoce). */
  sourceLabel(id: number | string | null | undefined): string {
    if (id === 'terceros') return this.i18n.t('ni.myData');
    return (id != null && SOURCE_LABELS[id]) || this.i18n.t('ni.source', { id: id ?? '?' });
  }

  // ===== Target =====
  targetSourceId: number | null = null;
  covarsEnabledSourceIds: number[] | null = [1, 2, 4, 5];
  regionId: number | null = null;
  /** Nombre legible de la región (ej. "Mexico") — se resuelve aparte porque
   *  region-selector solo emite el id numérico, no el nombre. */
  regionName: string | null = null;
  resolution: string | null = null;
  gridId: number | null = null;
  taxonSel: TaxonSelectionPayload = { levels: [] };
  /** Si está presente, el target es una colección propia en vez de un taxón
   *  catalogado — mutuamente excluyente con taxonSel en la UI de Target. */
  targetTercero: TerceroSelection | null = null;

  /** Filtros de ocurrencias del target (fecha, sin fecha, fósiles). Al
   *  cambiarlos hay que regenerar el mapa de Target (ver onTargetFiltersChange). */
  targetFilters: TargetFilters = { ...DEFAULT_TARGET_FILTERS };

  /** Filtros a mandar al backend; undefined con una colección propia como
   *  target (sus datos no traen fecha/fósil). */
  get activeTargetFilters(): TargetFilters | undefined {
    return this.targetTercero ? undefined : { ...this.targetFilters };
  }

  /** Errores de captura de los filtros del target (vacío = válidos). */
  targetFiltersErrors(): string[] {
    const errs: string[] = [];
    const { fecha_inicio: ini, fecha_fin: fin } = this.targetFilters;
    const maxYear = new Date().getFullYear();
    const bad = (y: number | null) => y !== null && (!Number.isInteger(y) || y < 1 || y > maxYear);
    if (bad(ini) || bad(fin)) errs.push(this.i18n.t('ni.v.year', { max: maxYear }));
    if (ini !== null && fin !== null && ini > fin) errs.push(this.i18n.t('ni.v.yearOrder'));
    return errs;
  }

  onTargetFiltersChange(): void {
    // input type=number vacío llega como null o '' según el navegador.
    for (const k of ['fecha_inicio', 'fecha_fin'] as const) {
      const v: any = this.targetFilters[k];
      this.targetFilters[k] = (v === '' || v === undefined || v === null) ? null : Number(v);
    }
    this.targetMapGenerated = false;
    this.clearValidation();
  }

  /** Estado visual de taxon-selector/taxon-navigator de cada paso. Esos
   *  componentes se destruyen al cambiar de paso; con esto se restauran tal
   *  como el usuario los dejó al regresar (selecciones, pestaña, búsqueda). */
  targetSelectorState: TaxonSelectorSnapshot | null = null;
  targetNavigatorState: TaxonNavigatorSnapshot | null = null;

  mapQuery?: MapQuery;
  runStamp = 0;
  occValues: OccRow[] = [];

  /** Borrado de celdas del target: con cellDeleteMode activo, un clic en una
   *  celda con presencia la excluye (o la devuelve) del análisis. */
  cellDeleteMode = false;
  excludedCells: number[] = [];

  toggleExcludedCell(cellId: number): void {
    const id = Number(cellId);
    if (!Number.isFinite(id)) return;
    if (!this.occValues.some((o) => Number(o.cell_id) === id)) return; // solo celdas del target
    this.excludedCells = this.excludedCells.includes(id)
      ? this.excludedCells.filter((c) => c !== id)
      : [...this.excludedCells, id];
    this.markTargetEdited();
  }

  clearExcludedCells(): void {
    if (this.excludedCells.length) this.markTargetEdited();
    this.excludedCells = [];
  }
  /** Resumen del último mapa de Target (null si no hay o es una colección propia
   *  sin conteo de registros). */
  occSummary: { species: number | null; occurrences: number | null; cells: number } | null = null;
  isAnalyzingOcc = false;

  /** Se pone en true cuando onVisualize() (Target) termina con éxito.
   *  Gatilla el guard de avance a Covariables/Resultados. */
  targetMapGenerated = false;

  /** Cuando viene de "Re-ejecutar" en el Historial de análisis (Mi cuenta):
   *  el payload exacto ya armado, sin pasar por Target/Covariables. Mientras
   *  el usuario no cambie Target o Covariables, buildEpsScrPayload() usa esa
   *  parte de aquí (ver preloadedTargetEdited/preloadedCovarsEdited). */
  preloadedPayload: EpsScrPayload | null = null;

  /** Info legible (fuente/región/resolución) que acompaña a preloadedPayload,
   *  para que el resumen de Resultados no quede vacío en un re-ejecutar. */
  preloadedMeta: AnalysisHistoryMeta | null = null;

  /** En un "Re-ejecutar", lo cargado es solo el punto de partida: si el usuario
   *  regenera el mapa de Target o cambia las covariables, esa parte se arma con
   *  lo nuevo y la otra se sigue tomando de preloadedPayload. */
  preloadedTargetEdited = false;
  preloadedCovarsEdited = false;

  /** true mientras el target/covariables vigentes sean los del análisis cargado. */
  get usingPreloadedTarget(): boolean { return !!this.preloadedPayload && !this.preloadedTargetEdited; }
  get usingPreloadedCovars(): boolean { return !!this.preloadedPayload && !this.preloadedCovarsEdited; }

  markTargetEdited(): void { if (this.preloadedPayload) this.preloadedTargetEdited = true; }
  markCovarsEdited(): void { if (this.preloadedPayload) this.preloadedCovarsEdited = true; }

  // ===== Covariables =====
  taxonSel2Sources: CovariableSource[] = [];
  /** Colecciones propias agregadas como covariable, adicionales a taxonSel2Sources. */
  covarTerceros: TerceroSelection[] = [];
  covarSelectorState: TaxonSelectorSnapshot | null = null;
  covarNavigatorState: TaxonNavigatorSnapshot | null = null;
  isAnalyzingNiche = false;

  /** Opciones del análisis, en la sección Covariables. El mínimo de nj viene
   *  activado en 5, como el min_occ de la versión estable. */
  minNjEnabled = true;
  minNj = 5;
  apriori = false;
  mapaProb = false;
  validationEnabled = false;
  validationIterations = 5;

  /** Coloración del mapa de resultados (selector sobre el mapa), como la versión
   *  estable: desviación estándar (por defecto), rango igual o cortes naturales. */
  scoreColorMode: 'deviation' | 'range' | 'jenks' = 'deviation';

  /** Resultado de la validación del último análisis (null si no se pidió). */
  validationResult: ValidationResult | null = null;
  validationLoading = false;
  validationError: string | null = null;

  /** Payload con las opciones vigentes del análisis (también en un
   *  "Re-ejecutar": el guard las carga del análisis guardado y el usuario
   *  puede cambiarlas sin rehacer target/covariables). */
  private withAnalysisOptions(payload: EpsScrPayload): EpsScrPayload {
    const minNj = Math.max(0, Math.floor(Number(this.minNj) || 0));
    return {
      ...payload,
      min_nj: this.minNjEnabled ? minNj : 0,
      apriori: this.apriori,
      mapa_prob: this.mapaProb,
      validation_iterations: this.validationEnabled
        ? Math.min(10, Math.max(2, Math.floor(Number(this.validationIterations) || 5)))
        : 0,
    };
  }

  /** Carga las opciones de un payload guardado (Re-ejecutar). */
  loadAnalysisOptions(payload: EpsScrPayload): void {
    this.excludedCells = Array.isArray(payload.excluded_cells) ? payload.excluded_cells.map(Number) : [];
    this.cellDeleteMode = false;
    this.targetFilters = { ...DEFAULT_TARGET_FILTERS, ...(payload.target_filters ?? {}) };
    this.minNjEnabled = (payload.min_nj ?? 0) > 0;
    this.minNj = this.minNjEnabled ? payload.min_nj! : 5;
    this.apriori = payload.apriori === true;
    this.mapaProb = payload.mapa_prob === true;
    this.validationEnabled = (payload.validation_iterations ?? 0) >= 2;
    this.validationIterations = this.validationEnabled ? payload.validation_iterations! : 5;
  }

  // ===== Resultados =====
  tableRows: any[] = [];
  scoreDeciles: { decil: number; avg_score_cell: number; cell_count: number }[] = [];
  decileHistogramData: { label: string; value: number }[] = [];
  uuidNiche: string | null = null;
  selectedDecile = 10;
  /** Último payload ejecutado en Resultados (se adjunta a los reportes de error). */
  lastRunPayload: EpsScrPayload | null = null;

  // ===== Validación (compartida) =====
  showValidation = false;
  validationMessages: string[] = [];

  /** Resuelve el nombre de la región elegida usando el mismo endpoint que ya
   *  usa region-selector internamente (getCatArea) — sin depender de esa
   *  librería, que solo emite el id numérico. */
  resolveRegionName(sourceId: number | null, regionId: number): void {
    this.regionName = null;
    const body: any = sourceId != null ? { source_id: sourceId } : {};
    this.http
      .post<{ regions: { id: number; name: string }[] }>(`${environment.apiBaseUrl}/mdf/getCatArea`, body)
      .subscribe({
        next: (res) => {
          const match = (res?.regions ?? []).find(r => Number(r.id) === Number(regionId));
          this.regionName = match ? regionDisplayName(Number(regionId), match.name, this.i18n) : null;
        },
        error: () => { this.regionName = null; }
      });
  }

  getValidation(uuid: string) {
    return this.http.post<ValidationResult>(`${environment.apiBaseUrl}/mdf/getEpsScrValidation`, { uuid });
  }

  /** Detalle de una celda del mapa de Resultados (lee el análisis en Redis). */
  getCellScoreDetail(uuid: string, cellId: number) {
    return this.http.post<CellScoreDetail>(`${environment.apiBaseUrl}/mdf/getEpsScrCellDetail`, { uuid, cell_id: cellId });
  }

  showValidationMessages(msgs: string[]): void {
    this.validationMessages = msgs;
    this.showValidation = msgs.length > 0;
  }

  clearValidation(): void {
    this.showValidation = false;
    this.validationMessages = [];
  }

  isTaxonSelectionPayload(obj: any): obj is TaxonSelectionPayload {
    return !!obj && Array.isArray(obj.levels);
  }

  buildSplistFrom(payload: TaxonSelectionPayload): SplistItem[] {
    return buildSplistFrom(payload);
  }

  collectValidation(gridId: number | null, splist: SplistItem[]): string[] {
    const msgs: string[] = [];
    if (!gridId || gridId <= 0) msgs.push(this.i18n.t('ni.v.grid'));
    if (splist.length === 0 && !this.targetTercero) {
      msgs.push(this.i18n.t('ni.v.taxon'));
    }
    return msgs;
  }

  buildQFromSplist(items: SplistItem[]): string {
    return buildQFromSplist(items);
  }

  /** Etiqueta legible de una covariable de capas (WorldClim/DEM/uso de suelo):
   *  el nodo de arranque, ej. "Fuente: <descripción> • bins:10", y, si se
   *  marcaron hijos sueltos (capas, rangos, clases), cuáles entran al análisis. */
  covarStartLabel(sourceId: number): string | null {
    const st: any = this.covarNavigatorState?.states?.[sourceId];
    const start = st?.parentTrail?.[0];
    const label = (start?.label ?? '').toString().trim();
    if (!label) return null;
    const head = start?.level ? `${this.i18n.level(start.level)}: ${label}` : label;

    const sel = st?.selectedByLevel ?? {};
    const children: string[] = [];
    Object.keys(sel)
      .filter(k => Number(k) >= 0)
      .sort((a, b) => Number(a) - Number(b))
      .forEach(k => Object.values(sel[k] ?? {}).forEach(v => children.push(String(v))));
    if (children.length === 0) return head;
    const shown = children.slice(0, 6).join(', ');
    const more = children.length > 6 ? ` (+${children.length - 6})` : '';
    return `${head} › ${shown}${more}`;
  }

  buildRelationQuery(q: string, id_source: number): RelationQuery {
    return buildRelationQuery(q, id_source);
  }

  private buildTargetQueries(): RelationQuery[] {
    if (this.targetTercero) return [this.buildTerceroRelationQuery(this.targetTercero)];
    const splist = this.buildSplistFrom(this.taxonSel);
    if (splist.length === 0) return [];
    return [this.buildRelationQuery(this.buildQFromSplist(splist), this.taxonSel.source_id ?? 1)];
  }

  private buildCovarsQueries(): RelationQuery[] {
    return [...sourcesToRelationQueries(this.taxonSel2Sources), ...this.covarTerceros.map(c => this.buildTerceroRelationQuery(c))];
  }

  /** Arma target+covars a partir del estado actual. En un "Re-ejecutar", cada
   *  parte sale de preloadedPayload mientras el usuario no la haya cambiado.
   *  Devuelve null y deja validationMessages listos si falta algo. */
  buildEpsScrPayload(): EpsScrPayload | null {
    const pre = this.preloadedPayload;
    // Colecciones propias agregadas después de un Re-ejecutar (Mis datos → "Usar
    // mi selección"): se suman a las covariables cargadas, que se ven en pantalla
    // junto con ellas. Antes se ignoraban y el análisis corría sin ellas.
    const extraTerceros = this.covarTerceros
      .filter(c => !(pre?.covars ?? []).some(q => q.id_source === 'terceros' && Number(q.id_data) === c.id_data))
      .map(c => this.buildTerceroRelationQuery(c));
    if (pre && !this.preloadedTargetEdited && !this.preloadedCovarsEdited && extraTerceros.length === 0) {
      this.clearValidation();
      return this.withAnalysisOptions(pre);
    }

    const usePreTarget = this.usingPreloadedTarget;
    const gridId = usePreTarget ? pre!.grid_id : this.gridId;
    if (!gridId) {
      this.showValidationMessages([this.i18n.t('ni.v.gridTarget')]);
      return null;
    }

    const target = usePreTarget ? pre!.target : this.buildTargetQueries();
    const covars = this.usingPreloadedCovars ? [...pre!.covars, ...extraTerceros] : this.buildCovarsQueries();

    const errs: string[] = [];
    if (target.length === 0) errs.push(this.i18n.t('ni.v.target'));
    if (covars.length === 0) errs.push(this.i18n.t('ni.v.covars'));
    if (errs.length) {
      this.showValidationMessages(errs);
      return null;
    }

    this.clearValidation();
    const target_filters = usePreTarget ? pre!.target_filters : this.activeTargetFilters;
    return this.withAnalysisOptions({
      grid_id: gridId, min_occ: pre?.min_occ ?? 5, target, covars, target_filters,
      excluded_cells: [...this.excludedCells],
    });
  }

  private buildTerceroRelationQuery(tercero: TerceroSelection): RelationQuery {
    return { id_source: 'terceros', id_data: tercero.id_data, q: `Mi colección: ${tercero.nombre_datos}`, offset: 0, limit: 0 };
  }

  /** Configuración actual para un reporte de incidencia. A diferencia de
   *  buildEpsScrPayload no valida ni toca validationMessages: devuelve lo que
   *  haya aunque falte target, covariables o malla (configuración parcial). */
  issueSnapshot(paso: string): IssueAnalysisContext {
    const pre = this.preloadedPayload;
    const target = this.usingPreloadedTarget ? pre!.target : this.buildTargetQueries();
    const covars = this.usingPreloadedCovars ? pre!.covars : this.buildCovarsQueries();
    const borrador = this.withAnalysisOptions({
      grid_id: (this.usingPreloadedTarget ? pre!.grid_id : this.gridId) as number,
      min_occ: pre?.min_occ ?? 5,
      target,
      covars,
      target_filters: this.usingPreloadedTarget ? pre!.target_filters : this.activeTargetFilters,
      excluded_cells: [...this.excludedCells],
    });
    const covarFuentes = [
      ...this.taxonSel2Sources.map(s => this.sourceLabel(s.source_id)),
      ...this.covarTerceros.map(c => `${this.sourceLabel('terceros')}: ${c.nombre_datos}`),
    ];
    const f = this.targetFilters;
    return {
      paso,
      resumen: {
        fuente_target: this.targetTercero
          ? `${this.sourceLabel('terceros')}: ${this.targetTercero.nombre_datos}`
          : this.targetSourceId != null ? this.sourceLabel(this.targetSourceId) : null,
        region: this.regionName ?? this.regionId,
        resolucion: this.resolution,
        grid_id: borrador.grid_id ?? null,
        target: target.map(t => t.q).join(' | ') || null,
        filtros_target: this.targetTercero ? null
          : `años ${f.fecha_inicio ?? '…'}-${f.fecha_fin ?? '…'}, sin fecha ${f.sin_fecha ? 'sí' : 'no'}, fósiles ${f.fosil ? 'sí' : 'no'}`,
        celdas_excluidas: this.excludedCells.length,
        mapa_target_generado: this.targetMapGenerated,
        fuentes_covariables: covarFuentes.join(', ') || null,
        n_covariables: covars.length,
        min_nj: borrador.min_nj ?? null,
        apriori: this.apriori,
        mapa_prob: this.mapaProb,
        validacion: borrador.validation_iterations ?? 0,
        reejecucion_historial: !!pre,
        uuid_analisis: this.uuidNiche,
      },
      payload: { configuracion_actual: borrador, ultimo_ejecutado: this.lastRunPayload },
    };
  }

  /** true si target+covariables ya tienen lo mínimo para poder ejecutar el análisis
   *  (usado por Resultados para habilitar/deshabilitar el botón sin mutar validationMessages). */
  canRunAnalysis(): boolean {
    const hasGrid = this.usingPreloadedTarget ? !!this.preloadedPayload!.grid_id : !!this.gridId;
    const hasTarget = this.usingPreloadedTarget || this.buildTargetQueries().length > 0;
    const hasCovars = this.usingPreloadedCovars || this.buildCovarsQueries().length > 0;
    return hasGrid && hasTarget && hasCovars;
  }

}
