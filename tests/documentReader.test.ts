import { describe, expect, it } from 'vitest';
import * as zlib from 'zlib';
import { readAttachment, readZip } from '../src/agent/attachments/DocumentReader';
import { prepareImagesForModel, toolImagesMessage } from '../src/agent/arzeno/ImageContext';
import { estimateTokens } from '../src/utils/TokenCounter';
import { guessVisionFromName, resolveModelVision } from '../src/types';

/** Builds a zip (deflated entries) the way Office writes its documents. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = zlib.deflateRawSync(Buffer.from(text, 'utf8'));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Smallest valid PDF with one line of text, xref offsets computed. */
function pdf(text: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${`BT /F1 18 Tf 20 80 Td (${text}) Tj ET`.length} >>\nstream\nBT /F1 18 Tf 20 80 Td (${text}) Tj ET\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((value) => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

describe('document attachments', () => {
  it('reads the text of a Word document, keeping paragraphs and table cells apart', async () => {
    const docx = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> world &amp; co</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>' });
    const attachment = await readAttachment('spec.docx', docx);
    expect(attachment.kind).toBe('file');
    expect(attachment.content).toContain('Hello world & co');
    expect(attachment.content).toMatch(/A1\s+B1/);
  });

  it('reads Excel sheets as tab-separated rows with shared strings', async () => {
    const xlsx = zip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Prices" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Coffee</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>3.5</v></c></row></sheetData></worksheet>'
    });
    const attachment = await readAttachment('prices.xlsx', xlsx);
    expect(attachment.content).toContain('--- Sheet Prices ---');
    expect(attachment.content).toContain('Item\tPrice');
    expect(attachment.content).toContain('Coffee\t\t3.5');
  });

  it('reads PowerPoint slides in order', async () => {
    const pptx = zip({
      'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>Last</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>'
    });
    const attachment = await readAttachment('deck.pptx', pptx);
    expect(attachment.content!.indexOf('Second')).toBeLessThan(attachment.content!.indexOf('Last'));
  });

  it('extracts the text of a PDF', async () => {
    const attachment = await readAttachment('invoice.pdf', pdf('Invoice 2041 total 99 EUR'));
    expect(attachment.content).toContain('--- Page 1 ---');
    expect(attachment.content).toContain('Invoice 2041 total 99 EUR');
  });

  it('attaches images as data URLs and describes other binary files instead of sending bytes', async () => {
    const image = await readAttachment('shot.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    expect(image.kind).toBe('image');
    expect(image.content).toMatch(/^data:image\/png;base64,/);
    const binary = await readAttachment('tool.exe', Buffer.from([0x4d, 0x5a, 0, 0, 1]));
    expect(binary.content).toMatch(/Binary file/);
    expect(readZip(zip({ 'a.xml': '<x/>' })).get('a.xml')?.toString()).toBe('<x/>');
  });
});

describe('images and the model', () => {
  const image = (url: string) => ({ type: 'image_url' as const, image_url: { url } });

  it('replaces every image with a note for a model without image input', () => {
    const messages = prepareImagesForModel([{ role: 'user', content: [{ type: 'text', text: 'look' }, image('data:image/png;base64,AAA')] }], false);
    expect(messages[0].content).toBe('look\n[An image was attached here, but the current model does not accept images. Ask the user to describe it if it matters.]');
  });

  it('keeps only the most recent images for a vision model', () => {
    const history = [1, 2, 3, 4].map((index) => toolImagesMessage([{ tool: 'browser', dataUrl: `data:image/png;base64,${index}` }])!);
    const prepared = prepareImagesForModel(history, true, 2);
    const urls = prepared.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image_url').map((part) => part.image_url!.url) : []);
    expect(urls).toEqual(['data:image/png;base64,3', 'data:image/png;base64,4']);
    expect(prepared[0].content).toContain('earlier image was removed');
  });

  it('counts an image at a fixed cost, not by the length of its base64', () => {
    const big = `data:image/png;base64,${'A'.repeat(400000)}`;
    expect(estimateTokens([{ role: 'user', content: [{ type: 'text', text: 'hi' }, image(big)] }])).toBeLessThan(1200);
  });

  it('uses the reported image support, then the model name', () => {
    const settings = (model: string, modelVision?: Record<string, boolean>) => ({ activeProviderId: 'p', providers: [{ id: 'p', name: 'p', type: 'OpenAICompatible' as const, baseUrl: '', model, apiKey: '', modelVision }] });
    expect(resolveModelVision(settings('model-turbo', { 'model-turbo': false }))).toBe(false);
    expect(resolveModelVision(settings('qwen2.5-vl-7b'))).toBe(true);
    expect(resolveModelVision(settings('gpt-4o-mini'))).toBe(true);
    expect(resolveModelVision(settings('llama3.1:8b'))).toBeUndefined();
    expect(guessVisionFromName('gemma-3-27b-it')).toBe(true);
  });
});
