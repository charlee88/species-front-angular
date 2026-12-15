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

/** Lo mínimo de I18nService que usa prettyRelationQuery (evita acoplar el util al servicio). */
export interface QueryLabelI18n {
  t(key: string, params?: Record<string, unknown>): string;
  level(level: string): string;
}

/**
 * Consulta de middleware_datasources en texto legible:
 * "genero = Aedes" → "Género: Aedes"; "idfuente = 1; layer = bio001, bio012" →
 * "Capa: bio001, bio012"; "idfuente = 1" solo → "Todas las variables".
 * Las partes que no son "nivel = valor" se dejan tal cual (textos ya legibles).
 */
export function prettyRelationQuery(q: string, i18n: QueryLabelI18n): string {
  const raw = String(q ?? '').split(';').map(p => p.trim()).filter(Boolean);
  const parts = raw.map(p => {
    const m = /^([\wáéíóúñ]+)\s*=\s*(.+)$/i.exec(p);
    return m ? { level: m[1].toLowerCase(), value: m[2] } : { level: '', value: p };
  });
  const rest = parts.filter(p => p.level !== 'idfuente');
  if (parts.length > 0 && rest.length === 0) return i18n.t('red.s.allLayers');
  const cap = (s: string) => s.replace(/^./, ch => ch.toUpperCase());
  return rest.map(p => {
    if (p.level === 'layer') return i18n.t('red.s.layer', { v: p.value });
    if (!p.level) return p.value;
    return `${cap(i18n.level(p.level))}: ${p.value}`;
  }).join(' · ');
}

/** Nombre legible de una región de meshandregions_db. Las conocidas (1–4) se
 *  traducen; si no, el nombre de la base con ";" como " + ". */
export function regionDisplayName(regionId: number, apiName: string | null | undefined, i18n: { t: (k: string) => string }): string | null {
  const key = 'ni.regionName.' + regionId;
  const t = i18n.t(key);
  if (t && t !== key) return t;
  return apiName ? apiName.split(';').map(x => x.trim()).join(' + ') : null;
}
