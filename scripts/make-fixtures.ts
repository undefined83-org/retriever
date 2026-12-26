import { PDFDocument, StandardFonts } from 'pdf-lib';
import { writeFile } from 'node:fs/promises';
const pdf = await PDFDocument.create(),
  font = await pdf.embedFont(StandardFonts.Helvetica);
for (const text of [
  'Fictional Aster relay manual. The amber handshake takes eleven seconds. Never transmit before the copper beacon is steady.',
  'Aster relay recovery. The quartz reset sequence uses three gentle pulses. Recovery port is 4721. Confirm a silver status light.',
]) {
  const page = pdf.addPage([612, 792]);
  page.drawText(text, { x: 40, y: 730, size: 12, font, maxWidth: 520, lineHeight: 20 });
}
const bytes = await pdf.save();
await writeFile('tests/fixtures/aster.pdf', bytes);
await writeFile('eval/corpus/aster.pdf', bytes);
