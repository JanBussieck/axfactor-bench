import fontkit from '@pdf-lib/fontkit';
import { readFile } from 'node:fs/promises';
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { Invoice } from './types.js';

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 50;
const ROW = 18;
const SIZE = 10;
const COLS = [MARGIN, 330, 400, 480]; // description, qty, unit price, line total (right edges below)
const RIGHT = A4[0] - MARGIN;

const cents = (n: number) => Math.round(n * 100);
const money = (c: number) =>
  'EUR ' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function right(page: PDFPage, font: PDFFont, text: string, x: number, y: number, size = SIZE) {
  page.drawText(text, { x: x - font.widthOfTextAtSize(text, size), y, size, font });
}

export async function renderInvoice(data: Invoice): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await readFile(new URL('../fonts/Inter-Regular.ttf', import.meta.url)), { subset: true });
  doc.setTitle(`Invoice ${data.number}`);

  const pages: PDFPage[] = [];
  const newPage = () => {
    const p = doc.addPage(A4);
    p.drawText(data.seller.name, { x: MARGIN, y: A4[1] - MARGIN, size: 12, font });
    right(p, font, `Invoice ${data.number}`, RIGHT, A4[1] - MARGIN, 12);
    const y = A4[1] - MARGIN - 40;
    p.drawText('Description', { x: COLS[0], y, size: SIZE, font });
    right(p, font, 'Qty', COLS[1] + 30, y);
    right(p, font, 'Unit price', COLS[2] + 60, y);
    right(p, font, 'Line total', RIGHT, y);
    p.drawLine({ start: { x: MARGIN, y: y - 4 }, end: { x: RIGHT, y: y - 4 }, thickness: 0.5, color: rgb(0.6, 0.6, 0.6) });
    pages.push(p);
    return { page: p, y: y - ROW };
  };

  let { page, y } = newPage();
  let subtotal = 0;
  for (const item of data.items) {
    if (y < MARGIN + 40) ({ page, y } = newPage());
    const line = cents(item.unit_price) * item.quantity;
    subtotal += line;
    page.drawText(item.description, { x: COLS[0], y, size: SIZE, font });
    right(page, font, String(item.quantity), COLS[1] + 30, y);
    right(page, font, money(cents(item.unit_price)), COLS[2] + 60, y);
    right(page, font, money(line), RIGHT, y);
    y -= ROW;
  }

  const vat = Math.round(subtotal * data.vat_rate);
  const summary: [string, number][] = [
    ['Subtotal', subtotal],
    [`VAT ${Math.round(data.vat_rate * 100)}%`, vat],
    ['Total', subtotal + vat],
  ];
  if (y - summary.length * ROW < MARGIN + 30) ({ page, y } = newPage());
  y -= 6;
  for (const [label, value] of summary) {
    page.drawText(label, { x: COLS[2], y, size: SIZE, font });
    right(page, font, money(value), RIGHT, y);
    y -= ROW;
  }

  pages.forEach((p, i) => right(p, font, `Page ${i + 1} of ${pages.length}`, RIGHT, MARGIN - 20, 9));
  return doc.save();
}
