import zlib from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRawStream } from 'pdf-lib';

interface ParsedPdfCMap {
  map: Map<string, string>;
  codeLen: number;
}

interface GraphicsTextState {
  ctmScale: number;
  tmScale: number;
  fontSize: number;
  fillOp: string;
  strokeOp: string;
  lineWidthOp: string;
  lineJoinOp: string;
  lineCapOp: string;
  textRenderModeOp: string;
}

export interface PdfEnhanceResult {
  buffer: Buffer;
  enhanced: boolean;
  boldedCount: number;
  fanBolded: boolean;
  finBolded: boolean;
  extractedFin: string | null;
  finSource: 'pdf_label' | 'pdf_text' | null;
  diagnostics?: {
    pageCount: number;
    imageStreams: number;
    pdfLibTextStreams: number;
    boldedTokens: string[];
    extraStreamTokenLists: string[][];
    unhandledFilters: string[];
  };
}

function defaultState(): GraphicsTextState {
  return {
    ctmScale: 1,
    tmScale: 1,
    fontSize: 10,
    fillOp: '0 g',
    strokeOp: '0 G',
    lineWidthOp: '1 w',
    lineJoinOp: '0 j',
    lineCapOp: '0 J',
    textRenderModeOp: '0 Tr',
  };
}

function cloneState(s: GraphicsTextState): GraphicsTextState {
  return { ...s };
}

function parsePdfCMap(cmapText: string): ParsedPdfCMap {
  const map = new Map<string, string>();
  let codeLen = 2;

  const hexToUnicode = (hex: string): string => {
    const clean = hex.replace(/\s+/g, '');
    let out = '';
    for (let i = 0; i + 4 <= clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (!Number.isNaN(code)) {
        out += String.fromCharCode(code);
      }
    }
    return out;
  };

  for (const bm of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const row of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const src = row[1].toUpperCase();
      codeLen = Math.max(1, src.length / 2);
      map.set(src, hexToUnicode(row[2]));
    }
  }

  for (const bm of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const row of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
      const startCode = parseInt(row[1], 16);
      const endCode = parseInt(row[2], 16);
      const hexLen = row[1].length;
      codeLen = Math.max(1, hexLen / 2);
      const targets = [...row[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map((m) => m[1]);
      for (let i = 0; i < targets.length && startCode + i <= endCode; i++) {
        map.set(
          (startCode + i).toString(16).toUpperCase().padStart(hexLen, '0'),
          hexToUnicode(targets[i])
        );
      }
    }
    for (const row of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const startCode = parseInt(row[1], 16);
      const endCode = parseInt(row[2], 16);
      let dstCode = parseInt(row[3], 16);
      const hexLen = row[1].length;
      codeLen = Math.max(1, hexLen / 2);
      const limit = Math.min(endCode, startCode + 4096);
      for (let c = startCode; c <= limit; c++, dstCode++) {
        map.set(c.toString(16).toUpperCase().padStart(hexLen, '0'), String.fromCharCode(dstCode));
      }
    }
  }

  return { map, codeLen };
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length < 2 || clean.length % 2 !== 0) return '';
  if (clean.toLowerCase().startsWith('feff') && clean.length % 4 === 0) {
    let out = '';
    for (let i = 4; i < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (code >= 32 && code <= 126) out += String.fromCharCode(code);
    }
    return out;
  }
  const buf = Buffer.from(clean, 'hex');
  return buf.toString('latin1').replace(/[^\x20-\x7E]/g, ' ');
}

function decodeHexWithCMap(hex: string, cmap: ParsedPdfCMap | null): string {
  const clean = hex.replace(/\s+/g, '').toUpperCase();
  if (clean.length < 2) return '';
  if (cmap && cmap.map.size > 0) {
    const step = Math.max(2, Math.round(cmap.codeLen * 2));
    let out = '';
    for (let i = 0; i + step <= clean.length; i += step) {
      const key = clean.slice(i, i + step);
      const mapped = cmap.map.get(key);
      if (mapped !== undefined) {
        out += mapped;
      } else {
        out += decodePdfHexString(key);
      }
    }
    return out;
  }
  return decodePdfHexString(clean);
}

function unescapePdfLiteral(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i += 1;
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}

function decodeAscii85(input: Uint8Array): Buffer {
  const out: number[] = [];
  let tuple: number[] = [];

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    // Skip PDF whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 0) {
      continue;
    }
    // End-of-data marker ~>
    if (ch === 126) {
      break;
    }
    // 'z' shorthand for 4 zero bytes (only valid between 5-char groups)
    if (ch === 122) {
      if (tuple.length !== 0) {
        throw new Error('Invalid ASCII85 z marker inside tuple.');
      }
      out.push(0, 0, 0, 0);
      continue;
    }
    if (ch < 33 || ch > 117) {
      throw new Error(`Invalid ASCII85 byte: ${ch}`);
    }
    tuple.push(ch - 33);
    if (tuple.length === 5) {
      const val =
        (((tuple[0] * 85 + tuple[1]) * 85 + tuple[2]) * 85 + tuple[3]) * 85 + tuple[4];
      if (val > 0xffffffff) {
        throw new Error('ASCII85 tuple overflow.');
      }
      out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
      tuple = [];
    }
  }

  if (tuple.length === 1) {
    throw new Error('Invalid trailing ASCII85 byte.');
  }
  if (tuple.length > 1) {
    const padCount = 5 - tuple.length;
    for (let p = 0; p < padCount; p++) tuple.push(84); // 'u' - '!'
    const val =
      (((tuple[0] * 85 + tuple[1]) * 85 + tuple[2]) * 85 + tuple[3]) * 85 + tuple[4];
    for (let b = 0; b < 4 - padCount; b++) {
      out.push((val >>> (24 - b * 8)) & 0xff);
    }
  }

  return Buffer.from(out);
}

type SupportedPdfFilter = 'ascii85' | 'flate';

function getStreamFilterInfo(dict: PDFDict): { supported: boolean; filters: SupportedPdfFilter[]; isFlate: boolean } {
  const decodeParms = dict.get(PDFName.of('DecodeParms'));
  if (decodeParms) {
    return { supported: false, filters: [], isFlate: false };
  }
  const mapName = (name: string): SupportedPdfFilter | null => {
    if (name === '/FlateDecode' || name === '/Fl') return 'flate';
    if (name === '/ASCII85Decode' || name === '/A85') return 'ascii85';
    return null;
  };
  const filter = dict.get(PDFName.of('Filter'));
  if (!filter) {
    return { supported: true, filters: [], isFlate: false };
  }
  if (filter instanceof PDFName) {
    const mapped = mapName(filter.asString());
    if (!mapped) return { supported: false, filters: [], isFlate: false };
    return { supported: true, filters: [mapped], isFlate: true };
  }
  if (filter instanceof PDFArray && filter.size() > 0) {
    const filters: SupportedPdfFilter[] = [];
    for (let i = 0; i < filter.size(); i++) {
      const item = filter.get(i);
      if (!(item instanceof PDFName)) return { supported: false, filters: [], isFlate: false };
      const mapped = mapName(item.asString());
      if (!mapped) return { supported: false, filters: [], isFlate: false };
      filters.push(mapped);
    }
    return { supported: true, filters, isFlate: true };
  }
  return { supported: false, filters: [], isFlate: false };
}

function isContentCandidateStream(stream: PDFRawStream): boolean {
  const dict = stream.dict;
  if (stream.contents.length === 0 || stream.contents.length > 2_500_000) return false;
  const subtype = dict.get(PDFName.of('Subtype'));
  if (subtype instanceof PDFName) {
    const s = subtype.asString();
    if (s === '/Image' || s === '/Type1C' || s === '/CIDFontType0C' || s === '/OpenType') {
      return false;
    }
  }
  const type = dict.get(PDFName.of('Type'));
  if (type instanceof PDFName) {
    const t = type.asString();
    if (t === '/Metadata' || t === '/ObjStm' || t === '/XRef') return false;
  }
  if (dict.get(PDFName.of('Length1'))) return false;
  return getStreamFilterInfo(dict).supported;
}

function inflateRawStream(stream: PDFRawStream): { text: string; isFlate: boolean } | null {
  const info = getStreamFilterInfo(stream.dict);
  if (!info.supported) return null;
  try {
    let data: Buffer = Buffer.from(stream.contents);
    for (const f of info.filters) {
      if (f === 'ascii85') {
        data = decodeAscii85(data);
      } else if (f === 'flate') {
        data = zlib.inflateSync(data);
      }
    }
    return { text: data.toString('latin1'), isFlate: info.isFlate };
  } catch {
    return null;
  }
}

function replaceRawStreamContents(stream: PDFRawStream, newLatinText: string, useFlate: boolean): void {
  const rawBuf = Buffer.from(newLatinText, 'latin1');
  const nextBytes = useFlate ? zlib.deflateSync(rawBuf) : rawBuf;
  (stream as unknown as { contents: Uint8Array }).contents = new Uint8Array(nextBytes);
  stream.dict.set(PDFName.of('Length'), PDFNumber.of(nextBytes.length));
  if (useFlate) {
    stream.dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
  } else {
    stream.dict.delete(PDFName.of('Filter'));
  }
}

function normalizeFinDigits(raw: string, cleanFan: string): string | null {
  const digits = raw.replace(/[\s-]+/g, '');
  if (!/^\d{12}$/.test(digits)) return null;
  if (cleanFan && (digits === cleanFan || cleanFan.includes(digits))) return null;
  if (/^251[79]\d{8}$/.test(digits)) return null;
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function extractFinFromDecodedStrings(
  streamsTokens: string[][],
  cleanFan: string
): { fin: string | null; source: 'pdf_label' | 'pdf_text' | null } {
  const isPartOfFan = (rawMatch: string): boolean => {
    const d = rawMatch.replace(/\D/g, '');
    return Boolean(cleanFan && (d === cleanFan || cleanFan.includes(d)));
  };

  for (const tokens of streamsTokens) {
    for (let i = 0; i < tokens.length; i++) {
      if (/\bFIN\b/i.test(tokens[i])) {
        const inlineMatch = tokens[i].match(/\bFIN\b[\s:|\-/]{0,12}(\d{4}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/i);
        if (inlineMatch?.[1] && !isPartOfFan(inlineMatch[1])) {
          const normalized = normalizeFinDigits(inlineMatch[1], cleanFan);
          if (normalized) return { fin: normalized, source: 'pdf_label' };
        }
        for (let j = i + 1; j <= Math.min(i + 5, tokens.length - 1); j++) {
          const candidate = tokens[j].match(/(?<!\d)(\d{4}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/);
          if (candidate?.[1] && !isPartOfFan(candidate[1])) {
            const normalized = normalizeFinDigits(candidate[1], cleanFan);
            if (normalized) return { fin: normalized, source: 'pdf_label' };
          }
        }
      }
    }
  }

  const joined = streamsTokens.flat().join(' ');
  const labeledMatch = joined.match(/\bFIN\b[\s:|\-/]{0,16}(\d{4}[\s-]?\d{4}[\s-]?\d{4})(?!\d)/i);
  if (labeledMatch?.[1] && !isPartOfFan(labeledMatch[1])) {
    const normalized = normalizeFinDigits(labeledMatch[1], cleanFan);
    if (normalized) return { fin: normalized, source: 'pdf_label' };
  }

  const scrubbed = joined.replace(/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g, ' ');
  for (const m of scrubbed.matchAll(/(?<!\d)(\d{4}[\s-]\d{4}[\s-]\d{4})(?!\d)/g)) {
    if (m[1] && !isPartOfFan(m[1])) {
      const normalized = normalizeFinDigits(m[1], cleanFan);
      if (normalized) return { fin: normalized, source: 'pdf_text' };
    }
  }

  return { fin: null, source: null };
}

function buildFontMapsFromDoc(doc: PDFDocument): {
  globalAliasToCMap: Map<string, ParsedPdfCMap>;
  streamAliasMaps: Map<PDFRawStream, Map<string, ParsedPdfCMap>>;
} {
  const fontDictCMaps = new Map<PDFDict, ParsedPdfCMap>();
  const globalAliasToCMap = new Map<string, ParsedPdfCMap>();

  // 1. Parse /ToUnicode CMap for every font dictionary in the document
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    const tuRef = obj.get(PDFName.of('ToUnicode'));
    if (!tuRef) continue;
    const tuObj = doc.context.lookup(tuRef);
    if (!(tuObj instanceof PDFRawStream)) continue;
    const inflated = inflateRawStream(tuObj);
    if (inflated && (inflated.text.includes('beginbfchar') || inflated.text.includes('beginbfrange'))) {
      fontDictCMaps.set(obj, parsePdfCMap(inflated.text));
    }
  }

  const readFontAliasMap = (resourcesObj: PDFObject | undefined): Map<string, ParsedPdfCMap> => {
    const result = new Map<string, ParsedPdfCMap>();
    const resDict = resourcesObj ? doc.context.lookup(resourcesObj) : undefined;
    if (!(resDict instanceof PDFDict)) return result;
    const fontEntry = resDict.get(PDFName.of('Font'));
    const fontDict = fontEntry ? doc.context.lookup(fontEntry) : undefined;
    if (!(fontDict instanceof PDFDict)) return result;
    for (const key of fontDict.keys()) {
      const alias = key.asString().replace(/^\//, '');
      const fObj = doc.context.lookup(fontDict.get(key));
      if (fObj instanceof PDFDict) {
        const cmap = fontDictCMaps.get(fObj);
        if (cmap) {
          result.set(alias, cmap);
          if (!globalAliasToCMap.has(alias)) {
            globalAliasToCMap.set(alias, cmap);
          }
        }
      }
    }
    return result;
  };

  // Populate global alias map from any Resources dict
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) {
      const res = obj.get(PDFName.of('Resources'));
      if (res) readFontAliasMap(res);
    } else if (obj instanceof PDFRawStream) {
      const res = obj.dict.get(PDFName.of('Resources'));
      if (res) readFontAliasMap(res);
    }
  }

  // 2. Attach inherited/local alias maps to every Page content stream and nested Form XObject
  const streamAliasMaps = new Map<PDFRawStream, Map<string, ParsedPdfCMap>>();
  const visitedXObjects = new Set<PDFRawStream>();

  const walkResourcesXObjects = (resourcesObj: PDFObject | undefined, inheritedMap: Map<string, ParsedPdfCMap>) => {
    const resDict = resourcesObj ? doc.context.lookup(resourcesObj) : undefined;
    if (!(resDict instanceof PDFDict)) return;
    const xObjEntry = resDict.get(PDFName.of('XObject'));
    const xObjDict = xObjEntry ? doc.context.lookup(xObjEntry) : undefined;
    if (!(xObjDict instanceof PDFDict)) return;
    for (const key of xObjDict.keys()) {
      const xo = doc.context.lookup(xObjDict.get(key));
      if (!(xo instanceof PDFRawStream)) continue;
      if (visitedXObjects.has(xo)) continue;
      const subtype = xo.dict.get(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName) || subtype.asString() !== '/Form') continue;
      visitedXObjects.add(xo);

      const localMap = new Map(inheritedMap);
      const xoRes = xo.dict.get(PDFName.of('Resources'));
      if (xoRes) {
        for (const [alias, cmap] of readFontAliasMap(xoRes)) {
          localMap.set(alias, cmap);
        }
      }
      streamAliasMaps.set(xo, localMap);
      if (xoRes) {
        walkResourcesXObjects(xoRes, localMap);
      }
    }
  };

  for (const page of doc.getPages()) {
    const pageRes = page.node.get(PDFName.of('Resources'));
    const pageMap = new Map(globalAliasToCMap);
    if (pageRes) {
      for (const [alias, cmap] of readFontAliasMap(pageRes)) {
        pageMap.set(alias, cmap);
      }
      walkResourcesXObjects(pageRes, pageMap);
    }

    const contents = page.node.get(PDFName.of('Contents'));
    if (!contents) continue;
    const resolved = doc.context.lookup(contents);
    if (resolved instanceof PDFRawStream) {
      streamAliasMaps.set(resolved, pageMap);
    } else if (resolved instanceof PDFArray) {
      for (let i = 0; i < resolved.size(); i++) {
        const item = doc.context.lookup(resolved.get(i));
        if (item instanceof PDFRawStream) {
          streamAliasMaps.set(item, pageMap);
        }
      }
    }
  }

  return { globalAliasToCMap, streamAliasMaps };
}

// Single tokenizer matching PDF operators, strings, hex strings, and arrays without altering untouched bytes
const PDF_OP_RE = new RegExp(
  [
    // 1. Hex string + Tj
    '(?<hexTj><[0-9A-Fa-f\\s]*>\\s*Tj)',
    // 2. Literal string + Tj
    '(?<litTj>\\((?:\\\\.|[^()\\\\])*\\)\\s*Tj)',
    // 3. Array + TJ
    '(?<arrTJ>\\[(?:<[0-9A-Fa-f\\s]*>|\\((?:\\\\.|[^()\\\\])*\\)|[^\\]<>()])*\\]\\s*TJ)',
    // 4. Font selection: /Alias size Tf
    '(?<tf>\\/(?<tfName>[A-Za-z0-9_+.-]+)\\s+(?<tfSize>-?\\d+(?:\\.\\d+)?)\\s+Tf)\\b',
    // 5. Text matrix: a b c d e f Tm
    '(?<![\\d.-])(?<tm>(?<tmA>-?\\d+(?:\\.\\d+)?)\\s+(?<tmB>-?\\d+(?:\\.\\d+)?)\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+Tm)\\b',
    // 6. CTM matrix: a b c d e f cm
    '(?<![\\d.-])(?<cm>(?<cmA>-?\\d+(?:\\.\\d+)?)\\s+(?<cmB>-?\\d+(?:\\.\\d+)?)\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+cm)\\b',
    // 7. Fill color (g, rg, k)
    '(?<![\\d.-])(?<fillOp>(?:-?\\d+(?:\\.\\d+)?\\s+g|-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+rg|-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+k))\\b',
    // 8. Stroke color (G, RG, K)
    '(?<![\\d.-])(?<strokeOp>(?:-?\\d+(?:\\.\\d+)?\\s+G|-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+RG|-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+-?\\d+(?:\\.\\d+)?\\s+K))\\b',
    // 9. Line width (w), join (j), cap (J), text rendering mode (Tr)
    '(?<![\\d.-])(?<lwOp>\\d+(?:\\.\\d+)?\\s+w)\\b',
    '(?<![\\d.-])(?<ljOp>\\d+\\s+j)\\b',
    '(?<![\\d.-])(?<lcOp>\\d+\\s+J)\\b',
    '(?<![\\d.-])(?<trOp>\\d+\\s+Tr)\\b',
    // 10. Save/restore/text block markers
    '\\b(?<blkOp>BT|ET|q|Q)\\b',
  ].join('|'),
  'g'
);

function decodeTextOp(
  groups: Record<string, string | undefined>,
  cmap: ParsedPdfCMap | null
): string {
  if (groups.hexTj) {
    const hm = groups.hexTj.match(/<([0-9A-Fa-f\s]*)>/);
    return hm?.[1] ? decodeHexWithCMap(hm[1], cmap) : '';
  }
  if (groups.litTj) {
    const lm = groups.litTj.match(/\(((?:\\.|[^()\\])*)\)/);
    return lm?.[1] ? unescapePdfLiteral(lm[1]) : '';
  }
  if (groups.arrTJ) {
    let combined = '';
    for (const p of groups.arrTJ.matchAll(/<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^()\\])*)\)/g)) {
      if (p[1] !== undefined) combined += decodeHexWithCMap(p[1], cmap);
      else if (p[2] !== undefined) combined += unescapePdfLiteral(p[2]);
    }
    return combined;
  }
  return '';
}

function buildFourDigitChunks(digits: string): Set<string> {
  const chunks = new Set<string>();
  if (digits.length % 4 !== 0 || digits.length < 8) return chunks;
  for (let i = 0; i + 4 <= digits.length; i += 4) {
    chunks.add(digits.slice(i, i + 4));
  }
  return chunks;
}

function classifyTextMatch(
  rawDecoded: string,
  cleanFan: string,
  cleanFin: string,
  fanChunks: Set<string>,
  finChunks: Set<string>,
  streamHasIdContext: boolean
): { bold: boolean; isFan: boolean; isFin: boolean } {
  const trimmed = rawDecoded.replace(/\u200B|\uFEFF/g, '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return { bold: false, isFan: false, isFin: false };

  const digitsOnly = trimmed.replace(/\D/g, '');
  const numericOnlyLike = /^[\d\s\-:|/.,#()]+$/.test(trimmed);

  // Label match (makes "FAN", "FCN", "FIN" labels crisp jet-black as well)
  if (/^(?:FAN|FCN|FIN)\s*[:\/|]?$/i.test(trimmed)) {
    return {
      bold: true,
      isFan: /FAN|FCN/i.test(trimmed),
      isFin: /FIN/i.test(trimmed),
    };
  }

  // Exact or substring match on full 16-digit FAN
  if (cleanFan && digitsOnly.includes(cleanFan)) {
    return { bold: true, isFan: true, isFin: false };
  }
  // Exact or substring match on full 12-digit FIN (ensuring it is not inside a 16-digit FAN)
  if (cleanFin && digitsOnly.includes(cleanFin) && !(cleanFan && digitsOnly.includes(cleanFan))) {
    return { bold: true, isFan: false, isFin: true };
  }

  // Combined label + value in one token (e.g., "FAN: 5681 6971 4892 3605" or "FIN 1234 5678 9012")
  if (/\b(?:FAN|FCN)\b/i.test(trimmed) && digitsOnly.length >= 8) {
    return { bold: true, isFan: true, isFin: false };
  }
  if (/\bFIN\b/i.test(trimmed) && digitsOnly.length >= 8) {
    return { bold: true, isFan: false, isFin: true };
  }

  // Multi-group / split-operator matches (only when token is strictly numeric/spaces/hyphens)
  if (numericOnlyLike && /^[\d\s-]+$/.test(trimmed)) {
    // 8-digit or 12-digit slice of FAN
    if (cleanFan && (digitsOnly.length === 8 || digitsOnly.length === 12) && cleanFan.includes(digitsOnly)) {
      return { bold: true, isFan: true, isFin: false };
    }
    // 8-digit slice of FIN
    if (cleanFin && digitsOnly.length === 8 && cleanFin.includes(digitsOnly)) {
      return { bold: true, isFan: false, isFin: true };
    }
    // Exact 4-digit chunk inside a stream that already contains FAN/FIN context
    if (streamHasIdContext && digitsOnly.length === 4) {
      if (fanChunks.has(digitsOnly)) {
        return { bold: true, isFan: true, isFin: false };
      }
      if (finChunks.has(digitsOnly)) {
        return { bold: true, isFan: false, isFin: true };
      }
    }
  }

  return { bold: false, isFan: false, isFin: false };
}

function extractTokensFromContentText(
  contentText: string,
  aliasToCMap: Map<string, ParsedPdfCMap>
): string[] {
  const tokens: string[] = [];
  let currentCMap: ParsedPdfCMap | null = null;
  PDF_OP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PDF_OP_RE.exec(contentText)) !== null) {
    const g = m.groups;
    if (!g) continue;
    if (g.tfName) {
      currentCMap = aliasToCMap.get(g.tfName) || null;
    } else if (g.hexTj || g.litTj || g.arrTJ) {
      const s = decodeTextOp(g, currentCMap).replace(/\s+/g, ' ').trim();
      if (s) tokens.push(s);
    }
  }
  return tokens;
}

export async function enhancePdfFanAndFinBold(
  inputBuffer: Buffer,
  fan: string,
  knownFin: string | null = null
): Promise<PdfEnhanceResult> {
  const cleanFan = fan.replace(/\D/g, '');
  let cleanFin = knownFin ? knownFin.replace(/\D/g, '') : '';
  let finSource: 'pdf_label' | 'pdf_text' | null = null;

  try {
    const doc = await PDFDocument.load(inputBuffer, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    const { globalAliasToCMap, streamAliasMaps } = buildFontMapsFromDoc(doc);

    // Gather all candidate text content streams across the document
    const decodedStreams: Array<{
      stream: PDFRawStream;
      text: string;
      isFlate: boolean;
      aliasMap: Map<string, ParsedPdfCMap>;
      tokens: string[];
    }> = [];

    let imageStreams = 0;
    const unhandledFilters = new Set<string>();
    const seen = new Set<PDFRawStream>();
    const considerStream = (stream: PDFRawStream) => {
      if (seen.has(stream)) return;
      seen.add(stream);
      const subtype = stream.dict.get(PDFName.of('Subtype'));
      if (subtype instanceof PDFName && subtype.asString() === '/Image') {
        imageStreams += 1;
        return;
      }
      if (!isContentCandidateStream(stream)) {
        const filterObj = stream.dict.get(PDFName.of('Filter'));
        const typeObj = stream.dict.get(PDFName.of('Type'));
        const typeStr = typeObj instanceof PDFName ? typeObj.asString() : '';
        if (filterObj && typeStr !== '/ObjStm' && typeStr !== '/XRef' && typeStr !== '/Metadata' && !stream.dict.get(PDFName.of('Length1'))) {
          unhandledFilters.add(filterObj.toString());
        }
        return;
      }
      const inflated = inflateRawStream(stream);
      if (!inflated) return;
      const { text, isFlate } = inflated;
      if ((!text.includes('Tj') && !text.includes('TJ')) || (!text.includes('BT') && !text.includes('Tf'))) {
        return;
      }
      const aliasMap = streamAliasMaps.get(stream) || globalAliasToCMap;
      const tokens = extractTokensFromContentText(text, aliasMap);
      if (tokens.length > 0) {
        decodedStreams.push({ stream, text, isFlate, aliasMap, tokens });
      }
    };

    for (const s of streamAliasMaps.keys()) {
      considerStream(s);
    }
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream) {
        considerStream(obj);
      }
    }

    // Discover 12-digit FIN from pdf-lib-unpacked streams (handles /ObjStm compressed eFayda PDFs too)
    let resolvedFin = cleanFin ? cleanFin.replace(/(\d{4})(?=\d)/g, '$1 ') : null;
    if (!resolvedFin) {
      const found = extractFinFromDecodedStrings(
        decodedStreams.map((s) => s.tokens),
        cleanFan
      );
      if (found.fin) {
        resolvedFin = found.fin;
        cleanFin = found.fin.replace(/\D/g, '');
        finSource = found.source;
      }
    }

    const fanChunks = buildFourDigitChunks(cleanFan);
    const finChunks = buildFourDigitChunks(cleanFin);

    let boldedCount = 0;
    let fanBolded = false;
    let finBolded = false;
    const boldedTokens: string[] = [];

    for (const entry of decodedStreams) {
      const joinedStream = entry.tokens.join(' ');
      const joinedDigits = joinedStream.replace(/\D/g, '');
      const streamHasIdContext =
        /\b(?:FAN|FCN|FIN)\b/i.test(joinedStream) ||
        Boolean(cleanFan && joinedDigits.includes(cleanFan)) ||
        Boolean(cleanFin && joinedDigits.includes(cleanFin));

      let state = defaultState();
      const stateStack: GraphicsTextState[] = [];
      let currentCMap: ParsedPdfCMap | null = null;
      let inTextBlock = false;
      let streamModified = false;

      const outParts: string[] = [];
      let lastIndex = 0;
      PDF_OP_RE.lastIndex = 0;
      let m: RegExpExecArray | null;

      while ((m = PDF_OP_RE.exec(entry.text)) !== null) {
        const g = m.groups;
        if (!g) continue;

        if (g.blkOp === 'q') {
          stateStack.push(cloneState(state));
          continue;
        }
        if (g.blkOp === 'Q') {
          if (stateStack.length > 0) state = stateStack.pop()!;
          continue;
        }
        if (g.blkOp === 'BT') {
          inTextBlock = true;
          state.tmScale = 1;
          continue;
        }
        if (g.blkOp === 'ET') {
          inTextBlock = false;
          continue;
        }
        if (g.cm) {
          const a = parseFloat(g.cmA || '1');
          const b = parseFloat(g.cmB || '0');
          const factor = Math.hypot(a, b);
          if (Number.isFinite(factor) && factor > 0.01) {
            state.ctmScale *= factor;
          }
          continue;
        }
        if (g.tm) {
          const a = parseFloat(g.tmA || '1');
          const b = parseFloat(g.tmB || '0');
          const factor = Math.hypot(a, b);
          if (Number.isFinite(factor) && factor > 0.01) {
            state.tmScale = factor;
          }
          continue;
        }
        if (g.tfName) {
          currentCMap = entry.aliasMap.get(g.tfName) || null;
          const sz = Math.abs(parseFloat(g.tfSize || '10'));
          if (Number.isFinite(sz) && sz > 0) {
            state.fontSize = sz;
          }
          continue;
        }
        if (g.fillOp) {
          state.fillOp = g.fillOp;
          continue;
        }
        if (g.strokeOp) {
          state.strokeOp = g.strokeOp;
          continue;
        }
        if (g.lwOp) {
          state.lineWidthOp = g.lwOp;
          continue;
        }
        if (g.ljOp) {
          state.lineJoinOp = g.ljOp;
          continue;
        }
        if (g.lcOp) {
          state.lineCapOp = g.lcOp;
          continue;
        }
        if (g.trOp) {
          state.textRenderModeOp = g.trOp;
          continue;
        }

        if (g.hexTj || g.litTj || g.arrTJ) {
          const decoded = decodeTextOp(g, currentCMap);
          const match = classifyTextMatch(
            decoded,
            cleanFan,
            cleanFin,
            fanChunks,
            finChunks,
            streamHasIdContext
          );
          if (!match.bold) continue;

          // Compute stroke width for ultra-bold, jet-black, crisp digits without clogging loops
          const effectiveUserSize = Math.max(4, state.fontSize * state.tmScale);
          const strokeWidth = Math.min(1.5, Math.max(0.28, effectiveUserSize * 0.062));
          const originalOp = m[0];
          const boldPrefix = `0 g 0 G ${strokeWidth.toFixed(3)} w 1 j 1 J 2 Tr`;
          const restoreSuffix = `${state.textRenderModeOp} ${state.fillOp} ${state.strokeOp} ${state.lineWidthOp} ${state.lineJoinOp} ${state.lineCapOp}`;

          // Valid both inside BT..ET and outside (never uses q/Q inside BT..ET!)
          const replacement = `\n${boldPrefix}\n${originalOp}\n${restoreSuffix}\n`;
          void inTextBlock;

          outParts.push(entry.text.slice(lastIndex, m.index), replacement);
          lastIndex = m.index + originalOp.length;
          streamModified = true;
          boldedCount += 1;
          if (match.isFan) fanBolded = true;
          if (match.isFin) finBolded = true;
          boldedTokens.push(decoded.replace(/\s+/g, ' ').trim());
        }
      }

      if (streamModified) {
        outParts.push(entry.text.slice(lastIndex));
        replaceRawStreamContents(entry.stream, outParts.join(''), entry.isFlate);
      }
    }

    const diagnostics = {
      pageCount: doc.getPageCount(),
      imageStreams,
      pdfLibTextStreams: decodedStreams.length,
      boldedTokens,
      extraStreamTokenLists: decodedStreams.map((s) => s.tokens),
      unhandledFilters: Array.from(unhandledFilters),
    };

    if (boldedCount === 0) {
      return {
        buffer: inputBuffer,
        enhanced: false,
        boldedCount: 0,
        fanBolded: false,
        finBolded: false,
        extractedFin: resolvedFin,
        finSource,
        diagnostics,
      };
    }

    const savedBytes = await doc.save({ useObjectStreams: false });
    return {
      buffer: Buffer.from(savedBytes),
      enhanced: true,
      boldedCount,
      fanBolded,
      finBolded,
      extractedFin: resolvedFin,
      finSource,
      diagnostics,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.log(`[fayda-pdf] Could not bold FAN/FIN in PDF (sending original): ${errMsg}`);
    return {
      buffer: inputBuffer,
      enhanced: false,
      boldedCount: 0,
      fanBolded: false,
      finBolded: false,
      extractedFin: knownFin,
      finSource: null,
    };
  }
}
