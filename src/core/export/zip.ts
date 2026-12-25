import { Deflate } from 'fflate';

/**
 * Archive ZIP assemblée à partir de blocs compressés séparément : plusieurs workers compressent
 * chacun leur part d'un même fichier, puis les blocs sont mis bout à bout. Chaque bloc finit sur un
 * octet entier (« sync flush »), ce qui rend la concaténation valide.
 */

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** CRC-32 de `data`, à la suite de `crc`. */
export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc;
  for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

/** Produit de deux polynômes modulo celui du CRC-32 (bit de poids fort = x⁰). */
function mulMod(a: number, b: number): number {
  let p = 0;
  for (let m = 0x80000000; m; m >>>= 1) {
    if (a & m) p ^= b;
    b = b & 1 ? (b >>> 1) ^ 0xedb88320 : b >>> 1;
  }
  return p >>> 0;
}

/** CRC-32 de deux données mises bout à bout, connaissant leurs CRC et la longueur de la seconde. */
export function crc32Combine(first: number, second: number, secondLength: number): number {
  let shift = 0x80000000; // x⁰
  let power = 0x00800000; // x⁸ : un octet
  for (let n = secondLength; n > 0; n = Math.floor(n / 2)) {
    if (n % 2 === 1) shift = mulMod(power, shift);
    power = mulMod(power, power);
  }
  return (mulMod(shift, first) ^ second) >>> 0;
}

export interface ZipBlock {
  data: Uint8Array[];
  crc: number;
  /** Taille avant compression. */
  size: number;
}

/** Compresse une part de fichier en flux. */
export class BlockDeflater {
  private readonly data: Uint8Array[] = [];
  private readonly deflate: Deflate;
  private crc = 0;
  private size = 0;

  /** Niveau 1 : sur ces fichiers, 4 fois plus rapide que le niveau 6 pour environ 9 % de poids en plus. */
  constructor(level: 1 | 6 = 1) {
    this.deflate = new Deflate({ level }, (chunk) => {
      if (chunk.length) this.data.push(chunk);
    });
  }

  push(chunk: Uint8Array): void {
    if (!chunk.length) return;
    this.crc = crc32(chunk, this.crc);
    this.size += chunk.length;
    this.deflate.push(chunk, false);
  }

  finish(): ZipBlock {
    if (this.size) {
      // Complète l'octet en cours par un bloc vide. fflate sait le faire (`flush(true)`), mais sa version
      // 0.8.3 (figée) écrit un marqueur faux dès que cet octet n'est pas nul : on lit donc son
      // reste (3 bits de longueur, puis la valeur) et on écrit le marqueur ici.
      this.deflate.flush();
      const rest = (this.deflate as unknown as { s: { r?: number } }).s.r;
      if (rest === undefined) throw new Error('Version de fflate non prise en charge');
      // En-tête du bloc vide : 3 bits nuls, qui débordent ou non sur un octet de plus.
      this.data.push(Uint8Array.of(rest >> 3, ...((rest & 7) > 5 ? [0] : []), 0, 0, 255, 255));
    }
    return { data: this.data, crc: this.crc, size: this.size };
  }
}

export function deflateBlock(data: Uint8Array): ZipBlock {
  const d = new BlockDeflater();
  d.push(data);
  return d.finish();
}

/** Donnée rangée telle quelle (image déjà compressée). */
export function storedBlock(data: Uint8Array): ZipBlock {
  return { data: [data], crc: crc32(data), size: data.length };
}

export interface ZipEntry {
  name: string;
  /** Vrai : blocs rangés sans compression. */
  stored?: boolean;
  blocks: ZipBlock[];
}

/** Bloc DEFLATE final vide : termine un flux fait de blocs concaténés. */
const DEFLATE_END = Uint8Array.of(3, 0);
const MAX32 = 0xffffffff;

/** Petit tampon d'écriture petit-boutiste. */
class Bytes {
  private readonly out: number[] = [];
  u16(v: number): this {
    this.out.push(v & 255, (v >>> 8) & 255);
    return this;
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16((v >>> 16) & 0xffff);
  }
  u64(v: number): this {
    return this.u32(v % 2 ** 32).u32(Math.floor(v / 2 ** 32));
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.out.push(b[i]);
    return this;
  }
  get length(): number {
    return this.out.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

/** Assemble l'archive (blocs non recopiés). Au-delà de 4 Go, les champs ZIP64 prennent le relais. */
export function zipParts(entries: ZipEntry[], date = new Date()): Uint8Array[] {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts: Uint8Array[] = [];
  const central = new Bytes();
  let offset = 0;
  const add = (p: Uint8Array) => {
    parts.push(p);
    offset += p.length;
  };
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    let crc = 0;
    let size = 0;
    let packed = e.stored ? 0 : DEFLATE_END.length;
    for (const b of e.blocks) {
      crc = crc32Combine(crc, b.crc, b.size);
      size += b.size;
      for (const d of b.data) packed += d.length;
    }
    const at = offset;
    const big = size >= MAX32 || packed >= MAX32;
    const far = at >= MAX32;
    const common = (b: Bytes, version: number, extra: number) =>
      b
        .u16(version)
        .u16(0x0800) // noms en UTF-8
        .u16(e.stored ? 0 : 8)
        .u16(time)
        .u16(day)
        .u32(crc)
        .u32(big ? MAX32 : packed)
        .u32(big ? MAX32 : size)
        .u16(name.length)
        .u16(extra);
    const local = common(new Bytes().u32(0x04034b50), big ? 45 : 20, big ? 20 : 0).raw(name);
    if (big) local.u16(1).u16(16).u64(size).u64(packed);
    add(local.done());
    for (const b of e.blocks) for (const d of b.data) add(d);
    if (!e.stored) add(DEFLATE_END);

    const extra = (big ? 16 : 0) + (far ? 8 : 0);
    common(central.u32(0x02014b50).u16(45), big || far ? 45 : 20, extra ? extra + 4 : 0);
    central.u16(0).u16(0).u16(0).u32(0).u32(far ? MAX32 : at).raw(name);
    if (extra) central.u16(1).u16(extra);
    if (big) central.u64(size).u64(packed);
    if (far) central.u64(at);
  }
  const start = offset;
  const n = entries.length;
  add(central.done());
  const end = new Bytes();
  if (start >= MAX32) {
    end.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(n).u64(n).u64(central.length).u64(start);
    end.u32(0x07064b50).u32(0).u64(offset).u32(1);
  }
  end.u32(0x06054b50).u16(0).u16(0).u16(n).u16(n).u32(central.length).u32(Math.min(start, MAX32)).u16(0);
  add(end.done());
  return parts;
}
