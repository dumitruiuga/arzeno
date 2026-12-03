import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { PromptAttachment } from '../../types';
import { agentTempRoot } from '../AgentRuntime';

/**
 * Turns a file the user attaches into something a model can read: images stay images (data URLs), documents
 * (PDF, Word, Excel, PowerPoint, OpenDocument) become their text, other text files are read as they are, and
 * binary files are described instead of being sent as garbage.
 *
 * The full text of a document is also saved under ~/.arzeno/temp/attachments, and the attachment names that file:
 * the chat only carries the first part, and the agent reads the rest with read_file.
 */

export const MAX_ATTACHED_TEXT = 50000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp'
};
const DOCUMENT_TYPES = new Set(['.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm', '.odt', '.ods', '.odp', '.rtf']);

export function isImageFile(name: string): boolean {
  return Boolean(IMAGE_TYPES[path.extname(name).toLowerCase()]);
}

export function isDocumentFile(name: string): boolean {
  return DOCUMENT_TYPES.has(path.extname(name).toLowerCase());
}

/** Reads a file from disk; `displayPath` is the name shown in the chat (workspace-relative when possible). */
export async function readAttachmentFile(absolutePath: string, displayPath: string): Promise<PromptAttachment> {
  try {
    return await readAttachment(displayPath, fs.readFileSync(absolutePath));
  } catch (error: any) {
    return { path: displayPath, kind: 'file', content: `(Unable to read file: ${error?.message || error})` };
  }
}

/** Same for bytes that arrived without a path (a file dropped on the chat). */
export async function readAttachment(displayPath: string, data: Buffer): Promise<PromptAttachment> {
  const extension = path.extname(displayPath).toLowerCase();
  if (IMAGE_TYPES[extension]) {
    if (data.length > MAX_IMAGE_BYTES) return { path: displayPath, kind: 'file', content: `(Image of ${Math.round(data.length / 1048576)} MB is too large to attach.)` };
    return { path: displayPath, kind: 'image', content: `data:${IMAGE_TYPES[extension]};base64,${data.toString('base64')}` };
  }
  if (DOCUMENT_TYPES.has(extension)) {
    let text: string;
    try {
      text = await extractDocumentText(extension, data);
    } catch (error: any) {
      return { path: displayPath, kind: 'file', content: `(Could not read the text of this ${extension.slice(1).toUpperCase()} file: ${error?.message || error})` };
    }
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return { path: displayPath, kind: 'file', content: '(The document has no extractable text; it may be scanned images. Attach page screenshots instead if the model accepts images.)' };
    return { path: displayPath, kind: 'file', content: withFullTextNote(displayPath, text) };
  }
  if (looksBinary(data)) {
    return { path: displayPath, kind: 'file', content: `(Binary file, ${formatSize(data.length)}: it cannot be attached as text.)` };
  }
  return { path: displayPath, kind: 'file', content: data.toString('utf8').slice(0, MAX_ATTACHED_TEXT) };
}

/** Long documents: the chat gets the beginning plus the path of a text file with everything. */
function withFullTextNote(displayPath: string, text: string): string {
  if (text.length <= MAX_ATTACHED_TEXT) return text;
  const folder = path.join(agentTempRoot(), 'attachments');
  const file = path.join(folder, `${Date.now().toString(36)}-${path.basename(displayPath).replace(/[^\w.-]+/g, '_')}.txt`);
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return `${text.slice(0, MAX_ATTACHED_TEXT)}\n\n[The document continues: ${text.length} characters in all. Its full text is in ${file}; read it with read_file using offset/limit.]`;
  } catch {
    return `${text.slice(0, MAX_ATTACHED_TEXT)}\n\n[The document continues; only the first ${MAX_ATTACHED_TEXT} characters were attached.]`;
  }
}

export async function extractDocumentText(extension: string, data: Buffer): Promise<string> {
  switch (extension) {
    case '.pdf': return extractPdfText(data);
    case '.docx': case '.docm': return wordText(readZip(data));
    case '.xlsx': case '.xlsm': return excelText(readZip(data));
    case '.pptx': case '.pptm': return powerPointText(readZip(data));
    case '.odt': case '.ods': case '.odp': return openDocumentText(readZip(data));
    case '.rtf': return rtfText(data.toString('latin1'));
    default: return data.toString('utf8');
  }
}

async function extractPdfText(data: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(data));
  const { text } = await extractText(pdf, { mergePages: false });
  return (text as string[]).map((page, index) => `--- Page ${index + 1} ---\n${page}`).join('\n\n');
}

// ===== Office Open XML and OpenDocument (zip files of XML) =====

/** Minimal zip reader: the central directory gives each entry; stored and deflated entries are supported. */
export function readZip(data: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let end = -1;
  for (let index = data.length - 22; index >= Math.max(0, data.length - 65557); index--) {
    if (data.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw new Error('not a zip-based document');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  for (let entry = 0; entry < count && offset + 46 <= data.length; entry++) {
    if (data.readUInt32LE(offset) !== 0x02014b50) break;
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/') || !/\.xml$|\.rels$/i.test(name)) continue;
    const start = localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
    const raw = data.subarray(start, start + compressedSize);
    if (method === 0) entries.set(name, raw);
    else if (method === 8) entries.set(name, zlib.inflateRawSync(raw));
  }
  return entries;
}

const decodeXml = (text: string) => text
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
  .replace(/&amp;/g, '&');

const xmlText = (xml: string) => decodeXml(xml.replace(/<[^>]+>/g, ''));
const byNumber = (left: string, right: string) => Number(left.match(/(\d+)\.xml$/)?.[1] || 0) - Number(right.match(/(\d+)\.xml$/)?.[1] || 0);

function wordText(files: Map<string, Buffer>): string {
  const xml = files.get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('word/document.xml is missing');
  return xmlText(xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<\/w:p>/g, '\n'));
}

function powerPointText(files: Map<string, Buffer>): string {
  const slides = [...files.keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort(byNumber);
  if (slides.length === 0) throw new Error('no slides found');
  return slides.map((name, index) => {
    const notes = files.get(name.replace('slides/slide', 'notesSlides/notesSlide'))?.toString('utf8');
    const body = xmlText(files.get(name)!.toString('utf8').replace(/<a:br\/>/g, '\n').replace(/<\/a:p>/g, '\n')).trim();
    const notesText = notes ? xmlText(notes.replace(/<\/a:p>/g, '\n')).trim() : '';
    return `--- Slide ${index + 1} ---\n${body}${notesText ? `\n[Notes] ${notesText}` : ''}`;
  }).join('\n\n');
}

function excelText(files: Map<string, Buffer>): string {
  const shared = [...(files.get('xl/sharedStrings.xml')?.toString('utf8') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((match) => xmlText(match[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '')));
  const sheetNames = [...(files.get('xl/workbook.xml')?.toString('utf8') || '').matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((match) => decodeXml(match[1]));
  const sheets = [...files.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort(byNumber);
  const out: string[] = [];
  let rowsLeft = 5000;
  sheets.forEach((name, index) => {
    const xml = files.get(name)!.toString('utf8');
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rowsLeft-- <= 0) break;
      const cells: string[] = [];
      for (const cell of row[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attributes = cell[1];
        const column = columnIndex(attributes.match(/r="([A-Z]+)\d+"/)?.[1] || '');
        const type = attributes.match(/t="(\w+)"/)?.[1];
        const inner = cell[2] || '';
        const value = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const text = type === 's' ? shared[Number(value)] ?? ''
          : type === 'inlineStr' ? xmlText(inner.match(/<is>([\s\S]*?)<\/is>/)?.[1] || '')
          : decodeXml(value ?? '');
        if (column >= 0) cells[column] = text.replace(/[\t\n]+/g, ' ');
        else cells.push(text);
      }
      if (cells.some(Boolean)) rows.push(Array.from(cells, (value) => value ?? '').join('\t'));
    }
    out.push(`--- Sheet ${sheetNames[index] || index + 1} ---\n${rows.join('\n')}`);
  });
  if (out.length === 0) throw new Error('no worksheets found');
  return out.join('\n\n') + (rowsLeft < 0 ? '\n\n[More rows were left out.]' : '');
}

function columnIndex(letters: string): number {
  if (!letters) return -1;
  return [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function openDocumentText(files: Map<string, Buffer>): string {
  const xml = files.get('content.xml')?.toString('utf8');
  if (!xml) throw new Error('content.xml is missing');
  return xmlText(xml
    .replace(/<text:tab\/>/g, '\t')
    .replace(/<text:line-break\/>/g, '\n')
    .replace(/<\/table:table-cell>/g, '\t')
    .replace(/<\/(?:text:p|text:h|table:table-row)>/g, '\n'));
}

function rtfText(rtf: string): string {
  return rtf
    .replace(/\\par[d]?\b/g, '\n')
    .replace(/\\tab\b/g, '\t')
    .replace(/\\'([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, code) => String.fromCharCode(Number(code) < 0 ? Number(code) + 65536 : Number(code)))
    .replace(/\{\\\*[^{}]*\}/g, '')
    .replace(/\\[a-z]+-?\d* ?/gi, '')
    .replace(/[{}]/g, '');
}

function looksBinary(data: Buffer): boolean {
  const sample = data.subarray(0, 8000);
  return sample.includes(0);
}

function formatSize(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
