import { extractText, getDocumentProxy } from 'unpdf';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { LIMITS, config } from './config';
import { ServiceError } from './errors';
import type { Page } from './chunker';
export type Parsed = {
  pages: Page[];
  format: 'text' | 'markdown' | 'pdf';
  title?: string;
  parser: string;
  parserVersion: string;
};
export function validateText(parsed: Parsed) {
  const text = parsed.pages.map((p) => p.text).join('\n');
  if (Buffer.byteLength(text) > LIMITS.text)
    throw new ServiceError('too_large', 'Extracted text exceeds 2 MB');
  if (!text.trim()) throw new ServiceError('parse_failed', 'Document has no extractable text');
  if (text.includes('\u0000'))
    throw new ServiceError('parse_failed', 'Document contains binary NUL characters');
  return parsed;
}
export async function parseDocumentInWorker(
  bytes: Buffer,
  mediaType: string,
  testBehavior?: 'spin' | 'internal-error',
): Promise<Parsed> {
  if (testBehavior) {
    if (config().NODE_ENV !== 'test')
      throw new Error('Parser test behavior is restricted to test mode');
    if (testBehavior === 'internal-error') throw new Error('Synthetic internal parser failure');
    const until = Date.now() + 3000;
    while (Date.now() < until) {
      /* Deliberate CPU work for worker isolation regression. */
    }
  }
  if (bytes.length > LIMITS.upload) throw new ServiceError('too_large', 'Upload exceeds 20 MiB');
  if (mediaType === 'application/pdf') {
    let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
    try {
      pdf = await getDocumentProxy(new Uint8Array(bytes));
      if (pdf.numPages > LIMITS.pdfPages)
        throw new ServiceError('too_large', `PDF exceeds ${LIMITS.pdfPages} pages`);
      const { text, totalPages } = await extractText(pdf, { mergePages: false });
      if (!text.some((t) => t.trim()))
        throw new ServiceError(
          'parse_failed',
          `PDF has no extractable text (scanned image?) on any of ${totalPages} pages`,
        );
      return validateText({
        pages: text.map((text, i) => ({ text, page: i + 1 })),
        format: 'pdf',
        parser: 'unpdf',
        parserVersion: '1',
      });
    } catch (e) {
      if (e instanceof ServiceError) throw e;
      throw new ServiceError(
        'parse_failed',
        'PDF could not be parsed (invalid or encrypted document)',
      );
    } finally {
      await (pdf as unknown as { destroy?: () => Promise<void> })?.destroy?.();
    }
  }
  if (['text/html', 'application/xhtml+xml'].includes(mediaType)) {
    try {
      const { document } = parseHTML(bytes.toString('utf8'));
      const article = new Readability(document as unknown as Document).parse();
      if (!article?.content) throw new Error('No main text');
      const main = parseHTML(article.content).document;
      for (const h of main.querySelectorAll('h1,h2,h3,h4,h5,h6'))
        h.textContent = `\n${'#'.repeat(Number(h.tagName[1]))} ${h.textContent}\n`;
      for (const p of main.querySelectorAll('p,li,pre,div')) p.textContent = `${p.textContent}\n`;
      return validateText({
        pages: [
          {
            text:
              (article.title ? `# ${article.title}\n\n` : '') +
              (main.textContent ?? main.documentElement.textContent ?? ''),
            page: null,
          },
        ],
        format: 'markdown',
        title: article.title ?? undefined,
        parser: 'readability',
        parserVersion: '0.6',
      });
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError('parse_failed', 'HTML has no readable main text');
    }
  }
  if (!['text/plain', 'text/markdown'].includes(mediaType))
    throw new ServiceError('unsupported_type', 'Supported files: PDF, Markdown and plain text');
  return validateText({
    pages: [{ text: bytes.toString('utf8'), page: null }],
    format: mediaType === 'text/markdown' ? 'markdown' : 'text',
    parser: 'utf8',
    parserVersion: '1',
  });
}
