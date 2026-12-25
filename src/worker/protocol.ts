import type { ChipParams, QualitySettings } from '../core/params';
import type { ChipMesh } from '../core/geometry/mesh';
import type { RigidTransform } from '../core/export/transform';
import type { LengthUnit, ObjOffsets, ObjOptions, TemperMaterial, UvMode } from '../core/export/obj';
import type { GlbOptions, GlbPrimitive } from '../core/export/glb';
import type { TextureKind, TextureSpec } from '../core/export/textures';
import type { ZipBlock } from '../core/export/zip';
import type { BinGeometry } from '../core/bin';

export interface ChipSpec {
  name: string;
  params: ChipParams;
  seed: number;
}

/** Copeau d'une scène : une copie placée d'un modèle. */
export interface Placement {
  name: string;
  /** Indice du modèle dans la liste `chips`. */
  model: number;
  transform: RigidTransform;
}

/** Copie placée d'un modèle. */
export interface Copy {
  name: string;
  transform: RigidTransform;
}

export type ExportFormat = 'obj' | 'glb' | 'step';

export interface ExportOptions {
  unit: LengthUnit;
  uvMode: UvMode;
  uvScaleMM: number;
  baseName: string;
  /** Matière du preset : couleur et rugosité des matériaux de l'OBJ. */
  material: string;
  /** OBJ et GLB : joindre les textures de relief et de rugosité (UV à l'échelle réelle seulement). */
  textures: boolean;
  /** Bac à copeaux à exporter avec le tas, ou null. */
  bin: BinGeometry | null;
}

export interface ExportRequest {
  format: ExportFormat;
  /** Modèles différents. */
  chips: ChipSpec[];
  placements: Placement[];
  quality: QualitySettings;
  options: ExportOptions;
}

export interface ExportedFile {
  name: string;
  mime: string;
  /** Contenu en blocs (assemblés en Blob côté interface, sans copie géante). */
  parts: Uint8Array[];
  size: number;
}

export interface ExportStats {
  chips: number;
  models: number;
  quads: number;
  vertices: number;
}

/** Tâches confiées aux workers de calcul : ce que chacune reçoit et renvoie. */
export interface TaskMap {
  /** Maillage d'un copeau, pour l'aperçu. */
  mesh: { input: { spec: ChipSpec; quality: QualitySettings }; output: ChipMesh };
  /** Relief et rugosité d'un type de face, en EXR (OBJ) ou en PNG (GLB). */
  texture: { input: { kind: TextureKind; spec: TextureSpec; format: 'exr' | 'png' }; output: { relief: ZipBlock; roughness: ZipBlock } };
  /** Modèle encodé pour le GLB. */
  glb: {
    input: { spec: ChipSpec; quality: QualitySettings; options: Pick<GlbOptions, 'unit' | 'uvMode' | 'uvScaleMM'>; shift: number };
    output: { primitives: GlbPrimitive[]; quads: number; vertices: number };
  };
  /** Part d'OBJ compressée : des copies d'un modèle, à la suite des parts précédentes. */
  obj: {
    input: { spec: ChipSpec; quality: QualitySettings; options: ObjOptions; copies: Copy[]; from: ObjOffsets };
    output: { block: ZipBlock; temper: TemperMaterial[] };
  };
  /** Fichier STEP complet. */
  step: {
    input: { models: { spec: ChipSpec; copies: Copy[] }[]; quality: QualitySettings; bin: BinGeometry | null; fileName: string };
    output: { parts: Uint8Array[]; quads: number; vertices: number };
  };
}

export type TaskType = keyof TaskMap;
export type Task<K extends TaskType = TaskType> = { [T in K]: { type: T } & TaskMap[T]['input'] }[K];
export type TaskOutput<K extends TaskType> = TaskMap[K]['output'];

/** Réponse d'un worker de calcul (il traite une seule tâche à la fois). */
export type TaskReply = { ok: true; output: TaskOutput<TaskType> } | { ok: false; message: string };

/** Tampons contenus dans un résultat, à transférer sans copie entre threads. */
export function transferables(value: unknown, found = new Set<ArrayBuffer>()): ArrayBuffer[] {
  if (ArrayBuffer.isView(value)) found.add(value.buffer as ArrayBuffer);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) transferables(v, found);
  return [...found];
}
