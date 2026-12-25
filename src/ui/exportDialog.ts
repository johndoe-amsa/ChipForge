import { DEFAULT_UV_SCALE, type App } from '../app/app';
import type { NumberDef } from '../core/params';
import type { ExportFormat } from '../worker/protocol';
import { numberControl, segmented, toggleControl } from './controls';
import { formatBytes, formatCount, h, icon } from './dom';
import { button, dialog, field, type Dialog } from './widgets';

type Format = ExportFormat;

const FORMATS: readonly Format[] = ['step', 'obj', 'glb'];
const EXTENSION: Record<Format, string> = { step: '.stp', obj: '.zip', glb: '.glb' };

const FORMAT_KEY = 'chipforge.exportFormat';

function loadFormat(): Format {
  try {
    const v = localStorage.getItem(FORMAT_KEY);
    return FORMATS.find((f) => f === v) ?? 'step';
  } catch {
    return 'step';
  }
}

const NOTES: Record<Format, string[]> = {
  obj: [
    'Quads, UV, normales lisses, un objet par copeau, groupes face_coupe / face_libre / flancs / extremites + fichier MTL. Axe vertical Y.',
    'Matériaux de départ selon la matière (couleur du métal, brillance) et textures EXR de relief et de rugosité, branchées à l’import dans Blender. Une image couvre une unité UV.',
    'Couleurs de revenu : couleurs de sommets (blocs #MRGB, lus par Blender : attribut « Color ») et un matériau MTL par teinte.',
  ],
  glb: [
    'Triangles, UV, normales lisses, un matériau par groupe de faces. Chaque modèle n’est écrit qu’une fois : les copeaux d’un tas sont des copies placées, reconnues comme telles à l’import.',
    'Matériaux complets dans un seul fichier : couleur du métal, brillance et relief (images PNG).',
    'Couleurs de revenu : dégradé complet, porté par les sommets.',
  ],
  step: [
    'AP214 : solides B-Rep NURBS fermés (6 faces par copeau), assemblage nommé pour un tas (modèles répétés sous forme d’occurrences), couleur par groupe de faces. Millimètres, axe vertical Z.',
    'Couleurs de revenu : teinte moyenne de chaque face.',
  ],
};

/** Taille de fichier prévue, d'après le poids moyen d'un sommet (mesuré). */
function estimateBytes(format: Format, vertices: number, textures: boolean): number {
  return format === 'obj' ? vertices * 37 + (textures ? 20e6 : 0) : vertices * 56 + (textures ? 23e6 : 0);
}

/** Boîte de dialogue d'export : choix du format, options propres au format, nom du fichier. */
export function buildExportDialog(app: App): Dialog {
  let format: Format = loadFormat();

  const card = (f: Format, title: string, sub: string, desc: string) => {
    const b = h('button', { class: 'cf-format', attrs: { type: 'button', role: 'radio' } }, [
      h('span', { class: 'cf-format-icon' }, [icon(f === 'obj' ? 'wire' : f === 'glb' ? 'layers' : 'preset', 'w-5 h-5')]),
      h('span', { class: 'cf-format-text' }, [
        h('span', { class: 'cf-format-title' }, [h('span', { text: title }), h('span', { class: 'cf-format-ext', text: sub })]),
        h('span', { class: 'cf-format-desc', text: desc }),
      ]),
    ]);
    b.addEventListener('click', () => choose(f));
    return b;
  };
  const choose = (f: Format) => {
    format = f;
    try {
      localStorage.setItem(FORMAT_KEY, f);
    } catch {
      /* préférence non mémorisée */
    }
    refresh();
  };
  const objCard = card('obj', 'OBJ', '.zip', 'Maillage quad + MTL, pour retoucher la géométrie.');
  const glbCard = card('glb', 'GLB', '.glb', 'Rendu et grands tas (Blender, KeyShot).');
  const stepCard = card('step', 'STEP', '.stp', 'Surfaces NURBS, pour la CAO et KeyShot.');
  const formats = h('div', { class: 'cf-formats', attrs: { role: 'radiogroup', 'aria-label': 'Format' } }, [glbCard, objCard, stepCard]);

  // --- Options OBJ
  const unit = segmented(
    [
      { value: 'mm', label: 'mm', title: '1 unité = 1 mm (CAO, KeyShot)' },
      { value: 'm', label: 'm', title: '1 unité = 1 m (Blender : taille réelle à l’import)' },
    ],
    () => app.state.exp.unit,
    (v) => app.setExport({ unit: v }),
    'cf-seg-block',
  );
  const uvMode = segmented(
    [
      { value: 'reel', label: 'Échelle réelle', title: 'Densité de texels constante sur tous les copeaux' },
      { value: 'normalise', label: '0–1 par copeau', title: 'Chaque copeau occupe tout l’espace UV' },
    ],
    () => app.state.exp.uvMode,
    (v) => app.setExport({ uvMode: v }),
    'cf-seg-block',
  );
  const defUv: NumberDef = { kind: 'number', key: 'length', label: '1 unité UV =', section: 'macro', hint: 'Nombre de millimètres couverts par une répétition de texture.', unit: 'mm', min: 0.5, max: 100, step: 0.1, hardMin: 0.01, hardMax: 10000, log: true };
  const uvScale = numberControl(defUv, () => app.state.exp.uvScaleMM, (v) => app.setExport({ uvScaleMM: Math.min(10000, Math.max(0.01, v)) }), () => app.state.exp.uvScaleMM !== DEFAULT_UV_SCALE, () => app.setExport({ uvScaleMM: DEFAULT_UV_SCALE }), 'uv-scale');
  const meshDetail = segmented(
    [
      { value: 'standard', label: 'Standard', title: 'Jusqu’à 400 k sommets par copeau' },
      { value: 'fin', label: 'Fin', title: 'Micro-reliefs résolus, jusqu’à 1,2 M sommets par copeau' },
      { value: 'ultra', label: 'Ultra', title: 'Très dense, jusqu’à 3 M sommets par copeau (fichiers lourds)' },
    ],
    () => app.state.exp.meshDetail,
    (v) => app.setExport({ meshDetail: v }),
    'cf-seg-block',
  );
  const textures = toggleControl(
    'Textures de relief et de brillance',
    'Ajoute les détails trop fins pour le maillage : stries, micro-lamelles, grain des cassures. Environ 20 Mo de plus.',
    () => app.state.exp.textures,
    (v) => app.setExport({ textures: v }),
  );
  const texturesWrap = h('div', {}, [textures.el]);
  const objGrid = h('div', { class: 'cf-grid-2' }, [
    field('Résolution du maillage', meshDetail.el),
    field('Unité', unit.el),
    field('Coordonnées UV', uvMode.el),
    h('div', { class: 'cf-uv-scale' }, [uvScale.el]),
  ]);
  const objOpts = h('div', {}, [objGrid, texturesWrap]);

  // --- Options STEP
  const stepDetail = segmented(
    [
      { value: 'leger', label: 'Léger', title: 'Forme globale, fichiers compacts' },
      { value: 'standard', label: 'Standard', title: 'Forme + bords, bon compromis' },
      { value: 'fin', label: 'Fin', title: 'Micro-reliefs inclus dans les NURBS (fichiers lourds)' },
    ],
    () => app.state.exp.stepDetail,
    (v) => app.setExport({ stepDetail: v }),
    'cf-seg-block',
  );
  const stepOpts = h('div', {}, [
    field('Détail des surfaces', stepDetail.el),
    h('p', { class: 'cf-hint', text: 'Toujours en millimètres. Le niveau Fin intègre les micro-reliefs dans les NURBS : fichiers nettement plus lourds.' }),
  ]);

  // --- Commun
  const nameInput = h('input', { class: 'cf-text', attrs: { type: 'text', maxlength: '80', 'aria-label': 'Nom du fichier', spellcheck: 'false' } });
  nameInput.addEventListener('change', () => app.setExport({ baseName: nameInput.value.trim() }));
  const ext = h('span', { class: 'cf-input-suffix' });
  const exportBin = toggleControl('Inclure le bac', 'Ajoute le bac (objet « bac ») à l’export, à sa place sous le tas.', () => app.state.pile.exportBin, (v) => app.setPile({ exportBin: v }));
  const binWrap = h('div', {}, [exportBin.el]);

  const stale = h('div', { class: 'cf-callout cf-callout-warn' }, [
    icon('alert', 'w-4 h-4 shrink-0'),
    h('span', { text: 'Les réglages ont changé depuis la génération du tas : générez-le avant d’exporter.' }),
    button({ label: 'Générer le tas', icon: 'play', size: 'sm', onClick: () => app.generatePile() }),
  ]);

  // Détail perdu : prévision faite avec la résolution réelle de l'export.
  const lossText = h('span');
  const toGlb = button({ label: 'Passer en GLB', icon: 'layers', size: 'sm', onClick: () => choose('glb') });
  const lossNote = h('div', { class: 'cf-callout cf-callout-warn' }, [icon('alert', 'w-4 h-4 shrink-0'), lossText, toGlb]);

  const notes = h('ul', { class: 'cf-notes' });
  const summary = h('span', { class: 'cf-dialog-summary' });
  const cancel = button({ label: 'Annuler', variant: 'ghost', onClick: () => dlg.close() });
  const go = h('button', { class: 'cf-btn cf-btn-primary', attrs: { type: 'button' } }, [icon('download'), h('span')]);
  go.addEventListener('click', () => {
    if (document.activeElement === nameInput) app.setExport({ baseName: nameInput.value.trim() });
    dlg.close();
    void app.exportAs(format);
  });

  const dlg = dialog({
    icon: 'download',
    title: 'Exporter',
    subtitle: 'Tout est calculé dans votre navigateur : aucune donnée ne quitte votre poste.',
    body: [
      stale,
      h('div', { class: 'cf-dialog-label', text: 'Format' }),
      formats,
      h('div', { class: 'cf-dialog-label', text: 'Options' }),
      objOpts,
      stepOpts,
      lossNote,
      field('Nom du fichier', h('div', { class: 'cf-input-group' }, [nameInput, ext])),
      binWrap,
      h('details', { class: 'cf-disclosure' }, [h('summary', { text: 'Contenu du fichier' }), notes]),
    ],
    footer: [summary, cancel, go],
    onOpen: () => refresh(),
  });

  const refresh = () => {
    const step = format === 'step';
    for (const [f, el] of [['obj', objCard], ['glb', glbCard], ['step', stepCard]] as const) {
      el.classList.toggle('is-active', f === format);
      el.setAttribute('aria-checked', String(f === format));
    }
    objOpts.hidden = step;
    stepOpts.hidden = !step;
    for (const c of [unit, uvMode, uvScale, meshDetail, stepDetail, exportBin, textures]) c.refresh();
    (uvScale.el.parentElement as HTMLElement).hidden = app.state.exp.uvMode !== 'reel';
    texturesWrap.hidden = app.state.exp.uvMode !== 'reel';
    nameInput.placeholder = app.defaultBaseName();
    if (document.activeElement !== nameInput) nameInput.value = app.state.exp.baseName;
    ext.textContent = EXTENSION[format];
    const tas = app.state.mode === 'tas';
    binWrap.hidden = !(tas && app.state.pile.container === 'bac');
    stale.hidden = !(tas && app.stale);
    notes.replaceChildren(...NOTES[format].map((t) => h('li', { text: t })));
    const plan = app.exportPlan(format);
    const n = plan.chips;
    const repeated = n > plan.models ? `, ${formatCount(plan.models)} modèles` : '';
    const size = step ? '' : ` · ≈ ${formatBytes(estimateBytes(format, plan.vertices, app.state.exp.textures && app.state.exp.uvMode === 'reel'))}`;
    const lost = !step && plan.loss > 0.1;
    lossNote.hidden = !lost;
    if (lost) {
      const pct = Math.round(plan.loss * 100);
      const glbLoss = format === 'obj' && n > plan.models ? app.exportPlan('glb').loss : plan.loss;
      const better = glbLoss < 0.8 * plan.loss;
      toGlb.hidden = !better;
      lossText.textContent = better
        ? `En OBJ, chaque copeau du tas est recopié en entier : à ce nombre, environ ${pct} % des micro-reliefs sont lissés. En GLB, les modèles répétés gardent leurs détails.`
        : `Environ ${pct} % des micro-reliefs sont lissés à cette résolution. ${format === 'glb' && n > 1 ? 'Réduisez le nombre de modèles ou montez la résolution.' : 'Montez la résolution pour en garder plus.'}`;
    }
    summary.textContent = `${formatCount(n)} copeau${n > 1 ? 'x' : ''}${repeated}${tas && app.state.pile.exportBin && app.state.pile.container === 'bac' ? ' + bac' : ''}${size}`;
    (go.lastChild as HTMLElement).textContent = `Exporter ${format.toUpperCase()}`;
    go.disabled = app.exporting || (tas && app.stale);
  };
  app.on(() => {
    if (dlg.el.open) refresh();
  });
  return dlg;
}
