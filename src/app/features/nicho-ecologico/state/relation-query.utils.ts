import { CovariableSource, RelationQuery, SplistItem, TaxonSelectionPayload } from './nicho-analysis.models';

/**
 * Conversión de las selecciones del taxon-navigator a consultas (RelationQuery)
 * de middleware_datasources. Funciones puras: las usan Nicho Ecológico
 * (NicheAnalysisStateService) y Redes de inferencia.
 */

/** Pares nivel/valor de una selección del navegador ("genero" → "Aedes"). */
export function buildSplistFrom(payload: TaxonSelectionPayload): SplistItem[] {
  const out: SplistItem[] = [];
  const levels = Array.isArray(payload?.levels) ? payload.levels : [];
  for (const lvl of levels) {
    const nivelRaw = (lvl?.level ?? '').toString().trim();
    const nivel = nivelRaw ? nivelRaw.toLowerCase() : '';
    if (!nivel) continue;

    const rawList =
      (Array.isArray((lvl as any).values) && (lvl as any).values) ||
      (Array.isArray((lvl as any).selected) && (lvl as any).selected) ||
      (Array.isArray((lvl as any).items) && (lvl as any).items) ||
      (typeof (lvl as any).value !== 'undefined' ? [(lvl as any).value] : []);

    for (const it of rawList) {
      let valor = '';
      if (typeof it === 'string' || typeof it === 'number') {
        valor = String(it).trim();
      } else if (it && typeof it === 'object') {
        valor = String((it as any).value ?? (it as any).name ?? (it as any).label ?? '').trim();
      }
      if (valor) out.push({ nivel, valor });
    }
  }
  return out;
}

/** "nivel = v1, v2; otro = w1" a partir de los pares nivel/valor. */
export function buildQFromSplist(items: SplistItem[]): string {
  const byNivel = new Map<string, string[]>();
  for (const it of items || []) {
    const nivel = String(it?.nivel ?? '').trim();
    const valor = String(it?.valor ?? '').trim();
    if (!nivel || !valor) continue;
    const arr = byNivel.get(nivel) ?? [];
    arr.push(valor);
    byNivel.set(nivel, arr);
  }
  const parts: string[] = [];
  byNivel.forEach((vals, nivel) => {
    const uniq = Array.from(new Set(vals));
    parts.push(`${nivel} = ${uniq.join(', ')}`);
  });
  return parts.join('; ');
}

export function buildRelationQuery(q: string, id_source: number): RelationQuery {
  return { id_source, q, offset: 0, limit: 100000 };
}

/**
 * Niveles hijos de las fuentes de capas y el filtro del middleware que los
 * acota: WorldClim (capa → `layer`, rango → `rango`), DEM (`categoria`) y uso
 * de suelo (`clase_usv`) por id interno (`levels_id`). El nivel del nodo de
 * arranque (fuente/capa/elevation_q10/usv_serie_vii) no está aquí: marcarlo
 * equivale a toda la fuente (o capa) del contexto.
 */
const LAYER_CHILD_FILTERS: Record<string, string> = {
  layer: 'layer',
  rango: 'rango',
  categoria: 'levels_id',
  clase_usv: 'levels_id'
};

/**
 * Consultas de una fuente del navegador. Las taxonómicas van en una sola
 * consulta con los niveles elegidos. Las de capas (WorldClim, DEM, uso de
 * suelo) llevan el contexto del nodo de arranque (idfuente/layer) y, si se
 * marcaron hijos sueltos, una consulta por nivel acotada a esos hijos: el
 * navegador nunca deja marcado un hijo junto con su ancestro, así que las
 * consultas no se traslapan.
 */
export function sourcesToRelationQueries(sources: CovariableSource[]): RelationQuery[] {
  const out: RelationQuery[] = [];
  for (const src of sources) {
    const base: string[] = [];
    if (src.context?.idfuente != null) base.push(`idfuente = ${src.context.idfuente}`);
    if (src.context?.layer) base.push(`layer = ${src.context.layer}`);

    if (base.length === 0) {
      const splist = buildSplistFrom({ levels: src.levels });
      const qBase = buildQFromSplist(splist);
      if (qBase) out.push(buildRelationQuery(qBase, src.source_id));
      continue;
    }

    let wholeStart = false;
    for (const lvl of src.levels ?? []) {
      const values = (lvl?.values ?? []).map(v => String(v).trim()).filter(Boolean);
      if (values.length === 0) continue;
      const filter = LAYER_CHILD_FILTERS[String(lvl.level ?? '').trim().toLowerCase()];
      if (!filter) {
        wholeStart = true;
        continue;
      }
      out.push(buildRelationQuery([...base, `${filter} = ${Array.from(new Set(values)).join(', ')}`].join('; '), src.source_id));
    }
    if (wholeStart) out.push(buildRelationQuery(base.join('; '), src.source_id));
  }
  return out;
}
