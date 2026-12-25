import { estimateDetail } from '../core/geometry/chip';
import type { ChipMesh } from '../core/geometry/mesh';
import { PARAM_DEF_MAP, sanitizeParams, type ChipParams, type ParamKey, type QualitySettings } from '../core/params';
import { DEFAULT_RANDOM, drawParams, withSalt, type ParamRange, type ParamRanges, type RandomSettings, type VariationMode } from '../core/random';
import { hashSeed } from '../core/rng';
import type { LengthUnit, UvMode } from '../core/export/obj';
import { IDENTITY, safeFileName, type RigidTransform } from '../core/export/transform';
import {
  composePreset,
  DEFAULT_PILE,
  DEFAULT_SELECTION,
  findForm,
  findMaterial,
  findProcess,
  type PileSettings,
  type PresetSelection,
} from '../core/presets/presets';
import { previewWorker, exportWorker, ghostWorker } from '../worker/client';
import type { ChipSpec, ExportFormat, Placement } from '../worker/protocol';
import { Viewer } from '../viewer/viewer';
import { chipRadius, pilePyramid, scatterPile, simulatePile } from '../physics/pile';
import type { PyramidGeometry } from '../core/pyramid';
import { binGeometry, type BinGeometry } from '../core/bin';
import { glbExportQuality, meshExportQuality, previewQuality, stepExportQuality, type MeshDetail, type PreviewTier, type StepDetail } from './quality';
import { parsePreset, serializePreset } from './presetFile';
import { downloadBytes, formatBytes, formatCount } from '../ui/dom';
import { toast } from '../ui/toast';

export type Mode = 'unique' | 'tas';

export interface ViewSettings {
  matcap: string;
  wireframe: boolean;
  uvChecker: boolean;
  grid: boolean;
  axes: boolean;
  tier: PreviewTier;
}

/** Millimètres couverts par une unité UV (et par les textures jointes). */
export const DEFAULT_UV_SCALE = 5;

export interface ExportSettings {
  unit: LengthUnit;
  uvMode: UvMode;
  uvScaleMM: number;
  /** OBJ et GLB : textures de relief et de rugosité jointes. */
  textures: boolean;
  meshDetail: MeshDetail;
  stepDetail: StepDetail;
  baseName: string;
}

export interface AppState {
  selection: PresetSelection;
  /** Paramètres du preset courant (référence pour « modifié »). */
  base: ChipParams;
  params: ChipParams;
  seed: number;
  mode: Mode;
  pile: PileSettings;
  /** Aléatoire des paramètres : mode, variabilité globale, plages ciblées. */
  random: RandomSettings;
  /**
   * Copeau unique : vrai = copeau tiré (R) selon les réglages d'aléatoire, faux = valeurs du
   * preset telles qu'affichées. Le tas, lui, est toujours tiré.
   */
  drawn: boolean;
  /**
   * Copeau unique non tiré : paramètres en plage tirés individuellement (« Tirer » sur la
   * ligne) ; tous les autres restent aux valeurs réglées.
   */
  solo: ParamKey[];
  view: ViewSettings;
  exp: ExportSettings;
}

/** Prévision d'un export avec les réglages courants. */
export interface ExportPlan {
  quality: QualitySettings;
  chips: number;
  models: number;
  /** Sommets écrits dans le fichier. */
  vertices: number;
  /** Part des micro-reliefs que le maillage exporté ne pourra pas porter (0–1). */
  loss: number;
}

export interface Status {
  phase: 'pret' | 'generation' | 'simulation' | 'export' | 'erreur';
  progress: number;
  message: string;
  lastMs: number;
}

type Listener = (what: Set<string>) => void;

const randomSeed = () => {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % 1_000_000;
};

export class App {
  readonly state: AppState;
  readonly viewer: Viewer;
  /** Maillage de chaque copeau affiché ; les copies d'un même modèle partagent le même objet. */
  meshes: ChipMesh[] = [];
  /** Paramètres effectifs des modèles affichés (après tirage). */
  drawnParams: ChipParams[] = [];
  /** Aperçu de plage : paramètre dont les extrêmes sont montrés en transparence (copeau unique). */
  rangePreview: ParamKey | null = null;
  /** Extrême montré par l'aperçu : un seul fantôme à la fois, plus lisible. */
  previewSide: 'min' | 'max' = 'max';
  private ghostTimer: ReturnType<typeof setTimeout> | undefined;
  private ghostToken = 0;
  transforms: RigidTransform[] = [];
  /** Bac à copeaux du tas affiché (dimensions effectives), ou null. */
  bin: BinGeometry | null = null;
  /** Pyramide du tas affiché (dimensions estimées avant tassement), ou null. */
  pyramid: PyramidGeometry | null = null;
  /**
   * Mode tas : les réglages ont changé depuis la dernière génération. Le tas n'est recalculé qu'à
   * la demande (generatePile), car un grand lot prend du temps.
   */
  stale = false;
  status: Status = { phase: 'pret', progress: 0, message: '', lastMs: 0 };
  exporting = false;

  private listeners = new Set<Listener>();
  private pending = new Set<string>();
  private notifyQueued = false;
  private regenTimer: ReturnType<typeof setTimeout> | undefined;
  private genToken = 0;
  private sim: { cancelled: boolean } | null = null;
  private refit = true;
  /** Affinage automatique de l'aperçu (micro-reliefs) après une pause dans les réglages. */
  private refineTimer: ReturnType<typeof setTimeout> | undefined;
  private refining = false;

  constructor(viewport: HTMLElement) {
    const base = composePreset(DEFAULT_SELECTION);
    this.state = {
      selection: { ...DEFAULT_SELECTION },
      base,
      params: { ...base },
      seed: 1,
      mode: 'unique',
      pile: { ...DEFAULT_PILE },
      random: { ...DEFAULT_RANDOM, ranges: {} },
      drawn: false,
      solo: [],
      view: { matcap: 'argile', wireframe: false, uvChecker: false, grid: true, axes: true, tier: 'rapide' },
      exp: { unit: 'mm', uvMode: 'reel', uvScaleMM: DEFAULT_UV_SCALE, textures: true, meshDetail: 'fin', stepDetail: 'standard', baseName: '' },
    };
    this.viewer = new Viewer(viewport);
    this.viewer.setUvPreview({ mode: this.state.exp.uvMode, scaleMM: this.state.exp.uvScaleMM });
    this.regenerate();
  }

  // ------------------------------------------------------------ abonnements

  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(...what: string[]): void {
    for (const w of what) this.pending.add(w);
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      const set = new Set(this.pending);
      this.pending.clear();
      for (const l of this.listeners) l(set);
    });
  }

  // ------------------------------------------------------------ presets

  applySelection(sel: Partial<PresetSelection>): void {
    const s = this.state;
    const next: PresetSelection = { ...s.selection, ...sel };
    if (sel.form && !('shortcut' in sel)) next.shortcut = undefined;
    s.selection = next;
    s.base = composePreset(next);
    s.params = { ...s.base };
    // Nouveau preset : on montre d'abord le copeau du preset ; R tire ensuite des variantes.
    s.drawn = false;
    s.solo = [];
    this.refit = true;
    this.emit('preset', 'params', 'random');
    this.requestRegen(0);
  }

  /** Remet les paramètres (tous, ou seulement `keys`) aux valeurs du preset. */
  resetParams(keys?: (keyof ChipParams)[]): void {
    const s = this.state;
    if (keys) {
      const next = { ...s.params } as Record<keyof ChipParams, unknown>;
      for (const k of keys) next[k] = s.base[k];
      s.params = next as ChipParams;
    } else s.params = { ...s.base };
    this.emit('params');
    this.requestRegen(0);
  }

  setParam<K extends keyof ChipParams>(key: K, value: ChipParams[K]): void {
    if (this.state.params[key] === value) return;
    this.state.params = { ...this.state.params, [key]: value };
    this.emit('params');
    this.requestRegen();
  }

  isModified(key: keyof ChipParams): boolean {
    const a = this.state.params[key];
    const b = this.state.base[key];
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(b));
    return a !== b;
  }

  describeSelection(): { title: string; subtitle: string; quality: 'bon' | 'acceptable' | 'mauvais'; description: string } {
    const sel = this.state.selection;
    const f = findForm(sel.form);
    return {
      title: `ISO ${f.id} — ${f.familyName} ${f.variant}`,
      subtitle: `${findMaterial(sel.material).name} · ${findProcess(sel.process).name}`,
      quality: f.quality,
      description: f.description,
    };
  }

  // ------------------------------------------------------------ seed, mode, tas, affichage

  setSeed(seed: number): void {
    const v = Math.floor(Math.abs(Number.isFinite(seed) ? seed : 1)) % 4294967296;
    if (v === this.state.seed) return;
    this.state.seed = v;
    this.emit('seed');
    this.requestRegen(0);
  }

  /**
   * Nouvelle seed ; en copeau unique, tire aussi un nouveau copeau selon les réglages
   * d'aléatoire ; en mode tas, relance aussitôt la génération (action explicite).
   */
  rerollSeed(): void {
    if (!this.state.drawn) {
      this.state.drawn = true;
      this.emit('random');
    }
    this.setSeed(randomSeed());
    if (this.state.mode === 'tas') this.generatePile();
  }

  // ------------------------------------------------------------ aléatoire

  /** Le copeau affiché (ou le tas) résulte d'un tirage, au moins partiel. */
  get isDrawn(): boolean {
    return this.state.mode === 'tas' || this.state.drawn || this.state.solo.length > 0;
  }

  /** Paramètre tiré pour le copeau unique affiché (tirage complet ou « Tirer » sur sa ligne). */
  isKeyDrawn(key: ParamKey): boolean {
    return this.state.mode === 'unique' && (this.state.drawn || this.state.solo.includes(key)) && !!this.state.random.ranges[key];
  }

  setRandom(r: Partial<{ mode: VariationMode; variability: number }>): void {
    const prev = this.state.random;
    const next = { ...prev, ...r };
    if (next.mode === prev.mode && next.variability === prev.variability) return;
    this.state.random = next;
    this.emit('random');
    if (this.isDrawn) this.requestRegen();
  }

  /** Plage d'un paramètre (undefined = valeur fixe). Modifier les bornes garde le sel du tirage. */
  setRange(key: ParamKey, range: ParamRange | undefined): void {
    const s = this.state;
    const ranges = { ...s.random.ranges };
    const wasDrawn = this.isDrawn;
    if (range) ranges[key] = withSalt(range, range.salt ?? ranges[key]?.salt);
    else {
      delete ranges[key];
      s.solo = s.solo.filter((k) => k !== key);
      if (this.rangePreview === key) this.rangePreview = null;
    }
    s.random = { ...s.random, ranges };
    this.emit('random');
    if (wasDrawn) this.requestRegen();
    this.scheduleGhosts();
  }

  clearRanges(): void {
    const wasDrawn = this.isDrawn;
    this.state.random = { ...this.state.random, ranges: {} };
    this.state.solo = [];
    this.rangePreview = null;
    this.emit('random');
    if (wasDrawn) this.requestRegen();
    this.scheduleGhosts();
  }

  /**
   * Nouveau tirage d'un seul paramètre en plage (nouveau sel) : les autres paramètres ne
   * bougent pas. En copeau unique non tiré, seul ce paramètre est tiré ; en mode tas, le tas
   * est aussitôt régénéré (action explicite, comme R).
   */
  rerollParam(key: ParamKey): void {
    const s = this.state;
    const r = s.random.ranges[key];
    if (!r) return;
    const a = new Uint32Array(1);
    crypto.getRandomValues(a);
    s.random = { ...s.random, ranges: { ...s.random.ranges, [key]: { ...r, salt: a[0] || 1 } } as ParamRanges };
    if (s.mode === 'unique' && !s.drawn && !s.solo.includes(key)) s.solo = [...s.solo, key];
    this.emit('random');
    if (s.mode === 'tas') this.generatePile();
    else this.scheduleRegen(0);
  }

  /** Copeau unique : retour aux valeurs réglées (sans tirage). */
  clearDraw(): void {
    if (!this.state.drawn && !this.state.solo.length) return;
    this.state.drawn = false;
    this.state.solo = [];
    this.emit('random');
    if (this.state.mode === 'unique') this.scheduleRegen(0);
  }

  /**
   * Copeau unique : adopte le copeau tiré comme valeurs fixes (les plages sont conservées).
   * Le copeau affiché ne change pas.
   */
  adoptDraw(): void {
    const d = this.drawnParams[0];
    if (this.state.mode !== 'unique' || !(this.state.drawn || this.state.solo.length) || !d) return;
    this.state.params = { ...d };
    this.state.drawn = false;
    this.state.solo = [];
    this.emit('params', 'random');
  }

  /** Fige la valeur tirée d'un paramètre en plage : elle devient sa valeur fixe, la plage est retirée. */
  freezeParam(key: ParamKey): void {
    const d = this.drawnParams[0];
    if (this.state.mode !== 'unique' || !d) return;
    const ranges = { ...this.state.random.ranges };
    delete ranges[key];
    this.state.random = { ...this.state.random, ranges };
    this.state.solo = this.state.solo.filter((k) => k !== key);
    if (this.rangePreview === key) this.rangePreview = null;
    this.state.params = { ...this.state.params, [key]: d[key] };
    this.emit('params', 'random');
    this.requestRegen();
  }

  /** Valeur tirée d'un paramètre pour le copeau unique affiché, si elle diffère de la valeur réglée. */
  drawnValue(key: ParamKey): number | string | undefined {
    if (!this.isKeyDrawn(key)) return undefined;
    const d = this.drawnParams[0];
    if (!d) return undefined;
    const v = d[key];
    if (typeof v === 'boolean') return undefined;
    const set = this.state.params[key];
    if (typeof v === 'number' && typeof set === 'number' && Math.abs(v - set) <= 1e-9 * Math.max(1, Math.abs(set))) return undefined;
    return v === set ? undefined : v;
  }

  /** Mode tas : valeurs extrêmes obtenues pour un paramètre sur le lot affiché. */
  drawnExtent(key: ParamKey): { min: number; max: number } | { values: string[] } | undefined {
    if (!this.drawnParams.length) return undefined;
    const def = PARAM_DEF_MAP[key];
    const vals = this.drawnParams.map((p) => p[key]);
    if (def.kind === 'number') {
      const nums = vals as number[];
      return { min: Math.min(...nums), max: Math.max(...nums) };
    }
    return { values: [...new Set(vals.map(String))] };
  }

  setMode(mode: Mode): void {
    if (mode === this.state.mode) return;
    this.state.mode = mode;
    this.refit = true;
    this.stale = false;
    this.emit('mode', 'stale');
    this.scheduleRegen(0);
    this.scheduleGhosts();
  }

  // ------------------------------------------------------------ aperçu de plage

  /** Extrême de la plage montré en transparence ; suit la dernière poignée touchée. */
  setPreviewSide(side: 'min' | 'max'): void {
    if (side === this.previewSide) return;
    this.previewSide = side;
    this.viewer.showGhost(side === 'min' ? 0 : 1);
    this.emit('random');
  }

  /** Montre (ou masque avec null) un extrême de la plage d'un paramètre en transparence. */
  setRangePreview(key: ParamKey | null): void {
    if (key && PARAM_DEF_MAP[key]?.kind !== 'number') key = null;
    if (key === this.rangePreview) return;
    this.rangePreview = key;
    this.emit('random');
    this.scheduleGhosts(0);
  }

  /**
   * Fantômes de l'aperçu de plage : le copeau affiché, avec le paramètre au minimum et au
   * maximum de sa plage. Les deux sont calculés (par un worker dédié, sans interrompre
   * l'aperçu principal) ; un seul est affiché, et passer de l'un à l'autre est immédiat.
   */
  private scheduleGhosts(delay = 60): void {
    clearTimeout(this.ghostTimer);
    this.ghostTimer = setTimeout(() => void this.updateGhosts(), delay);
  }

  private async updateGhosts(): Promise<void> {
    const token = ++this.ghostToken;
    const key = this.rangePreview;
    const r = key ? this.state.random.ranges[key] : undefined;
    const shown = this.drawnParams[0];
    if (!key || r?.kind !== 'number' || this.state.mode !== 'unique' || !shown) {
      this.viewer.setGhosts([], null);
      return;
    }
    const specs: ChipSpec[] = [r.min, r.max].map((v, i) => ({ name: `apercu_${i}`, params: { ...shown, [key]: v }, seed: this.state.seed }));
    let res: Awaited<ReturnType<ReturnType<typeof ghostWorker>['generate']>>;
    try {
      res = await ghostWorker().generate(specs, previewQuality('rapide', 2));
    } catch {
      return;
    }
    if (!res || token !== this.ghostToken) return;
    this.viewer.setGhosts(res.meshes, this.transforms[0] ?? null, this.previewSide === 'min' ? 0 : 1);
  }

  setPile(p: Partial<PileSettings>): void {
    this.state.pile = { ...this.state.pile, ...p };
    this.emit('pile');
    // Exporter ou non le bac ne change pas la scène.
    const keys = Object.keys(p).filter((k) => k !== 'exportBin');
    if (this.state.mode === 'tas' && keys.length) {
      if (keys.some((k) => k !== 'physics' && k !== 'precision')) this.refit = true;
      this.requestRegen();
    }
  }

  setView(v: Partial<ViewSettings>): void {
    const prev = this.state.view;
    this.state.view = { ...prev, ...v };
    const view = this.state.view;
    if (v.matcap) this.viewer.setMatcap(view.matcap);
    if (v.wireframe !== undefined) this.viewer.setWireframe(view.wireframe);
    if (v.uvChecker !== undefined) this.viewer.setUvChecker(view.uvChecker);
    if (v.grid !== undefined) this.viewer.setGridVisible(view.grid);
    if (v.axes !== undefined) this.viewer.setAxesVisible(view.axes);
    if (v.tier && v.tier !== prev.tier) this.requestRegen(0);
    this.emit('view');
  }

  setExport(e: Partial<ExportSettings>): void {
    this.state.exp = { ...this.state.exp, ...e };
    if (e.uvMode !== undefined || e.uvScaleMM !== undefined) {
      this.viewer.setUvPreview({ mode: this.state.exp.uvMode, scaleMM: this.state.exp.uvScaleMM });
    }
    this.emit('export');
  }

  // ------------------------------------------------------------ génération

  /** Modèles de copeaux à générer : un seul, ou ceux du tas (voir chipCount). */
  chipSpecs(): ChipSpec[] {
    const s = this.state;
    if (s.mode === 'unique') {
      let params = s.params;
      if (s.drawn) params = drawParams(s.params, s.seed, 0, s.random);
      else if (s.solo.length) {
        // Tirage partiel : seulement les paramètres tirés sur leur ligne.
        const ranges: ParamRanges = {};
        for (const k of s.solo) if (s.random.ranges[k]) ranges[k] = s.random.ranges[k];
        params = drawParams(s.params, s.seed, 0, { mode: 'ciblee', variability: 0, ranges });
      }
      return [{ name: 'copeau_001', params, seed: s.seed }];
    }
    const out: ChipSpec[] = [];
    for (let i = 0; i < Math.min(s.pile.count, s.pile.models); i++) {
      out.push({
        name: `modele_${String(i + 1).padStart(3, '0')}`,
        params: drawParams(s.params, s.seed, i, s.random),
        seed: hashSeed(s.seed, i),
      });
    }
    return out;
  }

  /** Nombre de copeaux de la scène. */
  get chipCount(): number {
    return this.state.mode === 'tas' ? this.state.pile.count : 1;
  }

  /** Modèle du copeau `i` : les modèles reviennent à tour de rôle, donc bien mélangés dans le tas. */
  private modelOf(i: number, models: number): number {
    return i % models;
  }

  /**
   * Réglage modifié : copeau unique recalculé aussitôt ; en mode tas, le tas affiché est seulement
   * marqué périmé, jusqu'au prochain generatePile().
   */
  private requestRegen(delay = 45): void {
    if (this.state.mode !== 'tas') {
      this.scheduleRegen(delay);
      return;
    }
    if (!this.stale) {
      this.stale = true;
      this.emit('stale');
    }
  }

  /** Mode tas : génère le tas avec les réglages courants. */
  generatePile(): void {
    this.scheduleRegen(0);
  }

  scheduleRegen(delay = 45): void {
    clearTimeout(this.regenTimer);
    clearTimeout(this.refineTimer);
    this.regenTimer = setTimeout(() => this.regenerate(), delay);
  }

  private setStatus(st: Partial<Status>): void {
    this.status = { ...this.status, ...st };
    this.emit('status');
  }

  private async regenerate(refine = false): Promise<void> {
    const token = ++this.genToken;
    if (this.sim) this.sim.cancelled = true;
    this.sim = null;
    this.refining = refine;
    if (this.stale) {
      this.stale = false;
      this.emit('stale');
    }
    const specs = this.chipSpecs();
    const quality = previewQuality(refine ? 'detaille' : this.state.view.tier, this.chipCount);
    this.setStatus({
      phase: 'generation',
      progress: 0,
      message: refine ? 'Affinage des micro-reliefs…' : specs.length > 1 ? `Génération de ${specs.length} modèles…` : 'Génération…',
    });
    let res: Awaited<ReturnType<ReturnType<typeof previewWorker>['generate']>>;
    try {
      res = await previewWorker().generate(specs, quality, (done, total) => {
        if (token === this.genToken) this.setStatus({ progress: done / total });
      });
    } catch (e) {
      if (token === this.genToken) this.setStatus({ phase: 'erreur', message: `Erreur de génération : ${(e as Error).message}` });
      return;
    }
    if (!res || token !== this.genToken) return;
    const models = res.meshes;
    this.meshes = Array.from({ length: this.chipCount }, (_, i) => models[this.modelOf(i, models.length)]);
    this.drawnParams = specs.map((sp) => sp.params);
    const genMs = res.ms;
    this.refining = false;

    if (this.state.mode === 'unique') {
      const m = this.meshes[0];
      this.transforms = [{ q: [...IDENTITY.q], t: [0, -m.bounds[1], 0] }];
      this.bin = null;
      this.pyramid = null;
      this.viewer.setBin(null);
      this.viewer.setChips(this.meshes, this.transforms);
      this.finishRegen(genMs, refine);
      return;
    }

    // Tas : dispersion immédiate, puis chute physique éventuelle (sur la grille, dans le bac ou
    // moulée en pyramide).
    const pile = this.state.pile;
    this.bin =
      pile.container === 'bac'
        ? binGeometry({ length: pile.binLength, width: pile.binWidth, height: pile.binHeight }, this.meshes.map(chipRadius))
        : null;
    const slope = pile.container === 'pyramide' ? pile.pyramidSlope : null;
    this.pyramid = slope ? pilePyramid(this.meshes, slope) : null;
    this.viewer.setBin(this.bin);
    this.transforms = scatterPile(this.meshes, this.state.seed, pile.spread, this.bin, slope);
    this.viewer.setChips(this.meshes, this.transforms);
    if (!pile.physics) {
      this.finishRegen(genMs);
      return;
    }
    const signal = { cancelled: false };
    this.sim = signal;
    this.setStatus({ phase: 'simulation', progress: 0, message: 'Chute physique du tas…' });
    let first = true;
    try {
      const final = await simulatePile(this.meshes, {
        seed: this.state.seed,
        spread: pile.spread,
        bin: this.bin,
        pyramid: slope,
        precision: pile.precision,
        signal,
        onFrame: (tr, progress) => {
          if (signal.cancelled) return;
          this.transforms = tr;
          this.viewer.updateTransforms(tr);
          if (first && this.refit) {
            this.viewer.frame(true);
            first = false;
          }
          this.setStatus({ progress });
        },
      });
      if (signal.cancelled || token !== this.genToken) return;
      this.transforms = final;
      this.viewer.updateTransforms(final);
      this.sim = null;
      this.finishRegen(genMs);
    } catch (e) {
      if (token !== this.genToken) return;
      this.sim = null;
      toast(`Simulation physique indisponible (${(e as Error).message}) : dispersion simple utilisée.`, 'warn');
      this.finishRegen(genMs);
    }
  }

  private finishRegen(ms: number, wasRefine = false): void {
    if (this.refit) {
      this.viewer.frame(true);
      this.refit = false;
    }
    this.setStatus({ phase: 'pret', progress: 1, message: '', lastMs: ms });
    this.emit('meshes');
    if (!wasRefine) this.scheduleGhosts(0);
    // Copeau unique en aperçu rapide : affinage automatique si des micro-reliefs ont été lissés.
    const att = this.meshes[0]?.info.microAttenuation ?? 0;
    clearTimeout(this.refineTimer);
    if (!wasRefine && this.state.mode === 'unique' && this.state.view.tier === 'rapide' && att > 0.02) {
      this.refineTimer = setTimeout(() => void this.regenerate(true), 650);
    }
  }

  frame(): void {
    this.viewer.frame(true);
  }

  // ------------------------------------------------------------ export

  /** Vrai tant que la géométrie affichée ne correspond pas encore aux réglages (l'affinage ne compte pas). */
  get busy(): boolean {
    return this.status.phase === 'simulation' || (this.status.phase === 'generation' && !this.refining);
  }

  /** Résolution, taille et perte de détail prévues pour un export. */
  exportPlan(format: ExportFormat): ExportPlan {
    const { exp, seed } = this.state;
    const specs = this.chipSpecs();
    const chips = this.chipCount;
    const models = specs.length;
    const quality =
      format === 'obj' ? meshExportQuality(exp.meshDetail, chips) : format === 'glb' ? glbExportQuality(exp.meshDetail, models) : stepExportQuality(exp.stepDetail, models);
    // Quelques modèles suffisent pour une prévision.
    const sample = specs.slice(0, 8).map((sp) => estimateDetail(sanitizeParams(sp.params), (sp.seed ?? seed) >>> 0, quality));
    const mean = (f: (e: { vertices: number; loss: number }) => number) => sample.reduce((a, e) => a + f(e), 0) / Math.max(1, sample.length);
    return { quality, chips, models, vertices: mean((e) => e.vertices) * (format === 'obj' ? chips : models), loss: mean((e) => e.loss) };
  }

  async exportAs(format: ExportFormat): Promise<void> {
    if (this.exporting) return;
    if (this.busy) {
      toast('Patientez : la génération ou la simulation est en cours.', 'warn');
      return;
    }
    if (this.state.mode === 'tas' && this.stale) {
      toast('Les réglages ont changé depuis la génération du tas : cliquez sur « Générer le tas » avant d’exporter.', 'warn');
      return;
    }
    const specs = this.chipSpecs();
    if (this.chipCount !== this.transforms.length) {
      toast('Aperçu non synchronisé, nouvel essai dans un instant.', 'warn');
      return;
    }
    const s = this.state;
    const { quality } = this.exportPlan(format);
    const placements: Placement[] = this.transforms.map((t, i) => ({
      name: `copeau_${String(i + 1).padStart(3, '0')}`,
      model: this.modelOf(i, specs.length),
      transform: { q: [...t.q], t: [...t.t] },
    }));
    const baseName = safeFileName(s.exp.baseName || this.defaultBaseName());
    this.exporting = true;
    this.setStatus({ phase: 'export', progress: 0, message: `Export ${format.toUpperCase()}…` });
    try {
      const res = await exportWorker().export(
        format,
        specs,
        placements,
        quality,
        {
          unit: s.exp.unit,
          uvMode: s.exp.uvMode,
          uvScaleMM: s.exp.uvScaleMM,
          material: s.selection.material,
          textures: s.exp.textures,
          baseName,
          bin: s.mode === 'tas' && s.pile.exportBin && this.bin ? { ...this.bin } : null,
        },
        (done, total) => this.setStatus({ progress: done / total }),
      );
      downloadBytes(res.file.parts, res.file.name, res.file.mime);
      const { chips, models, quads, vertices } = res.stats;
      const lot = chips > models ? `${formatCount(chips)} copeaux, ${formatCount(models)} modèles` : `${formatCount(chips)} copeau${chips > 1 ? 'x' : ''}`;
      const what = format === 'step' ? `${lot} · solides NURBS` : `${lot} · ${formatCount(quads)} quads · ${formatCount(vertices)} sommets`;
      toast(`${res.file.name} exporté — ${what} · ${formatBytes(res.file.size)} · ${(res.ms / 1000).toFixed(1)} s`, 'ok');
    } catch (e) {
      toast(`Échec de l'export : ${(e as Error).message}`, 'error');
    } finally {
      this.exporting = false;
      this.setStatus({ phase: 'pret', progress: 1, message: '' });
    }
  }

  defaultBaseName(): string {
    const sel = this.state.selection;
    const mode = this.state.mode === 'tas' ? `tas${this.state.pile.count}` : 'copeau';
    return `chipforge_${sel.material}_iso${sel.form.replace('.', '-')}_${mode}_s${this.state.seed}`;
  }

  // ------------------------------------------------------------ presets personnels

  savePreset(name: string): void {
    const s = this.state;
    const text = serializePreset({ name, selection: s.selection, params: s.params, seed: s.seed, mode: s.mode, pile: s.pile, random: s.random, drawn: s.drawn, solo: s.solo });
    downloadBytes(text, `${safeFileName(name || 'preset', 'preset')}.chipforge.json`, 'application/json');
  }

  async loadPreset(file: File): Promise<void> {
    if (file.size > 256 * 1024) throw new Error('Fichier trop volumineux pour un preset (256 Ko max).');
    const text = await file.text();
    const p = parsePreset(text, this.state.base, this.state.selection);
    const s = this.state;
    s.selection = p.selection;
    s.base = composePreset(p.selection);
    s.params = p.params;
    s.seed = p.seed;
    s.mode = p.mode;
    s.pile = p.pile;
    s.random = p.random;
    s.drawn = p.drawn;
    s.solo = p.solo;
    this.rangePreview = null;
    this.scheduleGhosts(0);
    this.refit = true;
    this.emit('preset', 'params', 'seed', 'mode', 'pile', 'random');
    if (p.mode === 'tas') {
      // Tas : génération à la demande, comme pour tout changement de réglage.
      this.stale = true;
      this.emit('stale');
    } else this.scheduleRegen(0);
    toast(`Preset « ${p.name} » chargé.`, 'ok');
  }
}
