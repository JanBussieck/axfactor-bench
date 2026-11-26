import { readFile, writeFile } from 'node:fs/promises';
import { renderInvoice } from '../src/invoice.js';
import type { Invoice } from '../src/types.js';

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('Usage: pnpm render <invoice.json> <out.pdf>');
  process.exit(1);
}
const data = JSON.parse(await readFile(input, 'utf8')) as Invoice;
await writeFile(output, await renderInvoice(data));
console.log(`Wrote ${output}`);
