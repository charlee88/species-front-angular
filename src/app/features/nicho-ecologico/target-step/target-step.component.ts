import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';

import { MapaMaplibreComponent } from 'mapa-maplibre';
import { RegionSelectorComponent } from 'region-selector';
import { TaxonSelectorComponent } from 'taxon-selector';
import { TaxonNavigatorComponent } from 'taxon-navigator';
import { TaxonScopeComponent } from 'taxon-scope';
import { I18nService, TranslatePipe } from 'taxon-shared';

import { CellOccRecord, OccService, OccSummary } from '../../../services/occ.service';
import { MisDatosService } from '../../../core/mis-datos/mis-datos.service';
import { PendingTerceroSelectionService } from '../../../core/nicho-rerun/pending-tercero-selection.service';
import { NicheAnalysisStateService } from '../state/nicho-analysis-state.service';
import { TaxonSelectionPayload } from '../state/nicho-analysis.models';

@Component({
  selector: 'app-target-step',
  standalone: true,
  imports: [
    CommonModule, FormsModule, MapaMaplibreComponent, RegionSelectorComponent,
    TaxonSelectorComponent, TaxonNavigatorComponent, TaxonScopeComponent, TranslatePipe
  ],
  templateUrl: './target-step.component.html',
  styleUrls: ['./target-step.component.scss']
})
export class TargetStepComponent implements OnInit {
  private readonly i18n = inject(I18nService);

  constructor(
    public state: NicheAnalysisStateService,
    private occService: OccService,
    private misDatos: MisDatosService,
    private pendingTercero: PendingTerceroSelectionService,
    private router: Router
  ) {}

  /** Recoge la selección combinada hecha en "Mi cuenta > Mis datos" (botón
   *  "Usar mi selección"), que viaja por PendingTerceroSelectionService porque
   *  NicheAnalysisStateService se recrea cada vez que se entra a esta ruta. */
  ngOnInit(): void {
    const pending = this.pendingTercero.consume();
    if (!pending) return;

    if (pending.target) {
      this.state.targetTercero = pending.target;
      this.state.targetMapGenerated = false;
    }

    if (pending.covariables.length > 0) {
      const existingIds = new Set(this.state.covarTerceros.map(c => c.id_data));
      const toAdd = pending.covariables.filter(c => !existingIds.has(c.id_data));
      this.state.covarTerceros = [...this.state.covarTerceros, ...toAdd];
    }
  }

  /** Quita la colección propia usada como target y regresa al selector taxonómico. */
  useTaxonSelector(): void {
    this.state.targetTercero = null;
    this.state.targetMapGenerated = false;
    this.state.clearValidation();
  }

  /** region-selector remonta (y vuelve a emitir su selección) cada vez que se
   *  re-entra a este paso — por eso [initialSourceId/RegionId/GridId] le pasan
   *  de vuelta lo ya guardado en el state, y estos manejadores no invalidan el
   *  mapa si el valor entrante es igual al que ya había (evita que un simple
   *  "ir y volver" borre un mapa ya generado). */
  onTargetSourceSelected(sourceId: number): void {
    const next = Number(sourceId);
    if (this.state.targetSourceId === next) return;

    this.state.targetSourceId = next;
    this.state.covarsEnabledSourceIds = [
      this.state.targetSourceId,
      NicheAnalysisStateService.WORLDCLIM_SOURCE_ID,
      NicheAnalysisStateService.DEM_SOURCE_ID,
      NicheAnalysisStateService.USV_SOURCE_ID
    ];
    this.state.targetMapGenerated = false;
    this.state.clearValidation();
  }

  onRegionSelected(rawId: number | string): void {
    // region-selector emite el value del <select> (string) al cambiar de región.
    const regionId = Number(rawId);
    if (this.state.regionId === regionId) return;

    this.state.regionId = regionId;
    this.state.targetMapGenerated = false;
    this.state.clearValidation();
    this.state.resolveRegionName(this.state.targetSourceId, regionId);
  }

  onResolutionSelected(resolution: string): void {
    if (this.state.resolution === resolution) return;

    this.state.resolution = resolution;
    this.state.targetMapGenerated = false;
    this.state.clearValidation();
  }

  onGridIdSelected(gridId: number): void {
    if (this.state.gridId === gridId) return;

    this.state.gridId = gridId;
    this.state.targetMapGenerated = false; // cambiar la malla invalida el mapa ya generado
    this.state.clearValidation();
  }

  onSpeciesSelected(species: any): void {
    console.log('Especie seleccionada (Target):', species);
  }

  onNavigatorSelectionChange(sel: TaxonSelectionPayload | Event): void {
    const payload = sel as TaxonSelectionPayload;

    if (Array.isArray(payload?.sources) && payload.sources.length > 0) {
      const first = payload.sources[0];
      this.state.taxonSel = {
        levels: Array.isArray(first?.levels) ? first.levels : [],
        source_id: Number(first?.source_id ?? 1)
      };
      this.state.targetMapGenerated = false;
      this.state.clearValidation();
      return;
    }

    let normalized: TaxonSelectionPayload | null = null;
    if (this.state.isTaxonSelectionPayload(sel)) {
      normalized = sel;
    } else if (sel && typeof sel === 'object' && 'levels' in (sel as any)) {
      normalized = (sel as any) as TaxonSelectionPayload;
    }
    if (!normalized) return;

    const cloned = JSON.parse(JSON.stringify(normalized)) as TaxonSelectionPayload;
    cloned.levels = Array.isArray(cloned.levels) ? cloned.levels : [];
    this.state.taxonSel = cloned;
    this.state.targetMapGenerated = false;

    this.state.clearValidation();
  }

  onVisualize(): void {
    const array_splist = this.state.buildSplistFrom(this.state.taxonSel);
    const missing = [
      ...this.state.collectValidation(this.state.gridId, array_splist),
      ...(this.state.targetTercero ? [] : this.state.targetFiltersErrors()),
    ];
    if (missing.length > 0) {
      this.state.showValidationMessages(missing);
      return;
    }

    this.state.clearValidation();
    if (!this.state.gridId) return;

    this.state.isAnalyzingOcc = true;

    this.state.mapQuery = {
      regionId: this.state.regionId ?? -1,
      resolution: this.state.resolution ?? '',
      taxonomy: this.state.taxonSel.levels ?? []
    };

    const onSuccess = (data: { cell_id: number; occ: number; in_region?: boolean }[], summary?: OccSummary | null) => {
      this.state.occValues = data ?? [];
      // Mapa nuevo: las celdas borradas del anterior ya no aplican.
      this.state.excludedCells = [];
      this.cellPanel = null;
      this.state.cellDeleteMode = false;
      this.state.occSummary = summary
        ? { ...summary }
        // Colección propia: sin resumen del servidor; cuentan solo las celdas de la
        // región (in_region), igual que en el análisis.
        : { species: null, occurrences: null, cells: (data ?? []).filter(d => d.in_region !== false).length };
      this.state.runStamp++;
      this.state.isAnalyzingOcc = false;
      this.state.targetMapGenerated = true;
      // En un "Re-ejecutar", un mapa de Target regenerado reemplaza el target cargado.
      this.state.markTargetEdited();
    };
    const onError = (err: unknown) => {
      console.error('Error al generar mapa de Target:', err);
      this.state.occValues = [];
      this.state.occSummary = null;
      this.state.runStamp++;
      this.state.showValidationMessages([this.i18n.t('ni.t.occError')]);
      this.state.isAnalyzingOcc = false;
    };

    if (this.state.targetTercero) {
      this.misDatos.getCells(this.state.targetTercero.id_data, this.state.gridId).subscribe({
        next: onSuccess,
        error: onError,
      });
      return;
    }

    const payload = {
      grid_id: this.state.gridId,
      array_splist,
      source_id: this.state.taxonSel.source_id ?? 1,
      filters: this.state.activeTargetFilters,
    };
    this.occService.getOccOnMap(payload).subscribe({
      next: ({ data, summary }) => onSuccess(data, summary),
      error: onError,
    });
  }

  /** Panel con los registros de la celda seleccionada (como el popup de la v1). */
  cellPanel: {
    cellId: number;
    loading: boolean;
    error: string | null;
    truncated: boolean;
    records: CellOccRecord[];
  } | null = null;

  /** Con "Borrar celdas" activo el clic borra/devuelve; si no, muestra sus registros. */
  onCellClick(ev: { cell_id: number | string }): void {
    const cellId = Number(ev.cell_id);
    if (this.state.cellDeleteMode) {
      this.state.toggleExcludedCell(cellId);
      return;
    }
    this.openCellPanel(cellId);
  }

  private openCellPanel(cellId: number): void {
    if (!this.state.gridId) return;
    if (this.state.targetTercero) {
      this.cellPanel = { cellId, loading: false, truncated: false, records: [],
        error: this.i18n.t('ni.t.terceroNoDetail') };
      return;
    }
    this.cellPanel = { cellId, loading: true, error: null, truncated: false, records: [] };
    this.occService.getCellOccurrences({
      grid_id: this.state.gridId,
      cell_id: cellId,
      array_splist: this.state.buildSplistFrom(this.state.taxonSel),
      source_id: this.state.taxonSel.source_id ?? 1,
      filters: this.state.activeTargetFilters,
    }).subscribe({
      next: (res) => {
        if (this.cellPanel?.cellId !== cellId) return; // ya se eligió otra celda
        this.cellPanel = { cellId, loading: false, error: null, truncated: res.truncated, records: res.data };
      },
      error: () => {
        if (this.cellPanel?.cellId !== cellId) return;
        this.cellPanel = { cellId, loading: false, truncated: false, records: [],
          error: this.i18n.t('ni.t.cellError') };
      },
    });
  }

  /** Fuente legible de un registro. En SNIB "fuente" a veces es un UUID de
   *  dataset o una clave de proyecto ("A003"); entonces se muestra la colección,
   *  si la hay, y la clave queda en el tooltip. */
  fuenteRegistro(r: { fuente?: string | null; coleccion?: string | null }): string {
    const fuente = (r?.fuente ?? '').trim();
    const coleccion = (r?.coleccion ?? '').trim();
    const usable = !!coleccion && coleccion.toUpperCase() !== 'NO DISPONIBLE';
    const opaca = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fuente) || /^[A-Z]{1,4}\d{1,5}$/.test(fuente);
    if ((!fuente || opaca) && usable) return coleccion;
    return fuente || coleccion || '—';
  }

  fuenteTooltip(r: { fuente?: string | null; coleccion?: string | null }): string {
    return [r?.fuente, r?.coleccion].map(v => (v ?? '').trim()).filter(Boolean).join(' · ');
  }

  /** Tipo de registro legible (SNIB: HumanObservation; GBIF: HUMAN_OBSERVATION). */
  tipoRegistro(tipo: string | null): string {
    if (!tipo) return '—';
    const key = tipo.replace(/_/g, '').toLowerCase();
    return this.i18n.tOr(`ni.rec.${key}`, tipo);
  }

  closeCellPanel(): void {
    this.cellPanel = null;
  }

  /** Celdas con presencia que siguen en el análisis tras el borrado. Solo se
   *  descuentan las borradas dentro de la región (las de fuera no cuentan en ni). */
  get remainingCells(): number | null {
    const s = this.state.occSummary;
    if (!s) return null;
    const excluded = new Set(this.state.excludedCells);
    const removed = this.state.occValues.filter((o) => excluded.has(Number(o.cell_id)) && o.in_region !== false).length;
    return Math.max(0, s.cells - removed);
  }

  readonly maxYear = new Date().getFullYear();

  get canAdvance(): boolean {
    if (this.state.targetTercero) return this.state.targetMapGenerated;
    const splist = this.state.buildSplistFrom(this.state.taxonSel);
    return this.state.collectValidation(this.state.gridId, splist).length === 0 && this.state.targetMapGenerated;
  }

  goNext(): void {
    if (!this.canAdvance) return;
    this.router.navigate(['/nicho-ecologico/covariables']);
  }
}
